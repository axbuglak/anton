import { builtinModules } from "node:module";
import js from "@eslint/js";
import boundaries from "eslint-plugin-boundaries";
import importX from "eslint-plugin-import-x";
import reactHooks from "eslint-plugin-react-hooks";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import tseslint from "typescript-eslint";

// Dependency table from docs/prds/00-target-architecture.md.
// Element types are declared up front for every planned package. Config is not a directory,
// so this does not create packages before the PRD that needs them.
const ELEMENT_TYPES = [
  { type: "domain", pattern: "packages/domain" },
  { type: "shared", pattern: "packages/shared" },
  { type: "database", pattern: "packages/database" },
  { type: "model-providers", pattern: "packages/model-providers" },
  { type: "tool-registry", pattern: "packages/tool-registry" },
  { type: "policy", pattern: "packages/policy" },
  { type: "memory", pattern: "packages/memory" },
  { type: "jobs", pattern: "packages/jobs" },
  { type: "agent-runtime", pattern: "packages/agent-runtime" },
  { type: "voice", pattern: "packages/voice" },
  { type: "api-client", pattern: "packages/api-client" },
  { type: "integration", pattern: "integrations/*" },
  { type: "server", pattern: "apps/server" },
  { type: "web", pattern: "apps/web" },
  { type: "mobile", pattern: "apps/mobile" },
  { type: "desktop", pattern: "apps/desktop" },
];

const TYPESCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

// Vendor SDKs may only appear inside a concrete adapter, never in the core or the contracts.
const VENDOR_SDK_PATTERNS = [
  "openai",
  "openai/*",
  "@anthropic-ai/*",
  "@ibm-cloud/*",
  "ibm-*",
  "@google/*",
  "@google-cloud/*",
  "@aws-sdk/*",
  "@azure/*",
  "@langchain/*",
  "langchain",
  "ai",
  "@ai-sdk/*",
];

const NODE_BUILTIN_MESSAGE =
  "tool-registry must not import Node built-ins. Tools get capabilities through ToolContext.";

// Bare names go in `paths` (exact match). As `patterns` they would match by last path segment, and
// "domain" is a deprecated Node built-in, so it would also ban "@anton/domain".
const NODE_BUILTIN_PATHS = [
  ...new Set(builtinModules.map((name) => name.replace(/^node:/, ""))),
].map((name) => ({ name, message: NODE_BUILTIN_MESSAGE }));

// Ambient capabilities that skip the import ban. Timers are not listed because nothing needs them yet.
const NODE_AMBIENT_GLOBALS = ["process", "Buffer", "fetch", "require"];

const VENDOR_SDK_FREE_FILES = [
  "packages/domain/**/*.ts",
  "packages/agent-runtime/**/*.ts",
  "packages/model-providers/src/contracts/**/*.ts",
  "packages/tool-registry/**/*.ts",
];

const UNTRUSTED_HTML_MESSAGE =
  "Model and tool output is untrusted. Render it as text, never as HTML (CLAUDE.md security rules).";

// Every way to turn a string into live DOM or code. This is a best-effort guard against honest
// mistakes and lazy bypasses, not a security boundary: a name built at runtime ("inner" + "HTML")
// cannot be seen by a lint rule. The real defence is that the renderer builds React elements from
// a typed AST and the tests run assertSafeDom over its output.
const HTML_SINK_NAMES = [
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "createContextualFragment",
  "setHTMLUnsafe",
  "parseHTMLUnsafe",
  "srcdoc",
  "dangerouslySetInnerHTML",
].join("|");
const DOCUMENT_WRITE_NAMES = "write|writeln";
// `document`, `window.document`, `globalThis.document` and `anything.document`.
const DOCUMENT_OBJECT_MATCHES = ["[object.name='document']", "[object.property.name='document']"];

// A sink name as a plain identifier, a string literal, or a template literal without holes.
// The "i" flag also catches React's camelCase `srcDoc`.
const sinkNameBans = (names) => [
  `MemberExpression[property.name=/^(${names})$/i]`,
  `MemberExpression[computed=true][property.value=/^(${names})$/i]`,
  `MemberExpression[computed=true][property.type='TemplateLiteral'][property.quasis.0.value.cooked=/^(${names})$/i]`,
  `Property[key.name=/^(${names})$/i]`,
  `Property[key.value=/^(${names})$/i]`,
  `Property[key.type='TemplateLiteral'][key.quasis.0.value.cooked=/^(${names})$/i]`,
  // Reflect.set(el, "innerHTML", ...), el.setAttribute("srcdoc", ...), and any other call that
  // takes the property name as a string argument.
  `CallExpression > Literal[value=/^(${names})$/i]`,
  `CallExpression > TemplateLiteral[quasis.0.value.cooked=/^(${names})$/i]`,
];

const documentWriteBans = DOCUMENT_OBJECT_MATCHES.flatMap((objectMatch) => [
  `MemberExpression${objectMatch}[property.name=/^(${DOCUMENT_WRITE_NAMES})$/]`,
  `MemberExpression${objectMatch}[computed=true][property.value=/^(${DOCUMENT_WRITE_NAMES})$/]`,
]);

const UNTRUSTED_HTML_BANS = [
  "JSXAttribute[name.name=/^(dangerouslySetInnerHTML|srcDoc)$/i]",
  ...sinkNameBans(HTML_SINK_NAMES),
  ...documentWriteBans,
  // Inline event handlers set through the DOM: el.setAttribute("onclick", ...).
  "CallExpression[callee.property.name=/^setAttribute(NS|Node)?$/] > Literal[value=/^on[a-z]+$/i]",
  // DOMParser turns a string into a document. Nothing here needs it.
  "Identifier[name='DOMParser']",
].map((selector) => ({ selector, message: UNTRUSTED_HTML_MESSAGE }));

const CLIENT_APPS = ["web", "mobile", "desktop"];

// An element may always import itself, so each entry lists only its outward dependencies.
const ALLOWED_DEPENDENCIES = {
  domain: [],
  shared: ["domain"],
  database: ["domain"],
  "model-providers": ["domain"],
  "tool-registry": ["domain", "policy"],
  policy: ["domain"],
  memory: ["domain", "database"],
  jobs: ["domain", "database"],
  "agent-runtime": ["domain", "model-providers", "tool-registry", "policy"],
  voice: ["shared", "domain"],
  "api-client": ["shared", "domain"],
  integration: ["domain", "tool-registry", "shared"],
  server: [
    "domain",
    "shared",
    "database",
    "model-providers",
    "tool-registry",
    "policy",
    "memory",
    "jobs",
    "agent-runtime",
    "voice",
    "api-client",
    "integration",
  ],
  ...Object.fromEntries(CLIENT_APPS.map((app) => [app, ["api-client", "shared", "voice"]])),
};

const dependencyPolicies = Object.entries(ALLOWED_DEPENDENCIES).map(([from, allowed]) => ({
  from: { element: { type: from } },
  allow: { to: { element: { types: [from, ...allowed] } } },
}));

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/.cache/**",
      "**/node_modules/**",
      "coverage/**",
      "storage/**",
      "knowledge/**",
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          // vitest.config.ts is not listed: apps/web/tsconfig.node.json already includes it.
          allowDefaultProject: ["vitest.live.config.ts", "eslint.config.js"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },

  {
    files: ["**/*.{js,mjs}"],
    ...tseslint.configs.disableTypeChecked,
  },

  {
    // Plain Node scripts under infrastructure/. Only the globals they use are declared, which
    // avoids a dependency on the `globals` package until the scripts need more.
    files: ["infrastructure/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
        setTimeout: "readonly",
      },
    },
  },

  {
    files: VENDOR_SDK_FREE_FILES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: VENDOR_SDK_PATTERNS,
              message:
                "Vendor SDKs belong in a provider adapter. Use the canonical types and ModelProvider contract.",
            },
          ],
        },
      ],
    },
  },

  {
    // Tools receive a ToolContext and nothing else, so the registry stays free of Node built-ins
    // (filesystem, network, process). This block repeats the vendor patterns because a later
    // no-restricted-imports entry replaces the earlier one instead of merging with it.
    files: ["packages/tool-registry/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: NODE_BUILTIN_PATHS,
          patterns: [
            {
              group: VENDOR_SDK_PATTERNS,
              message:
                "Vendor SDKs belong in a provider adapter. Use the canonical types and ModelProvider contract.",
            },
            { group: ["node:*"], message: NODE_BUILTIN_MESSAGE },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...NODE_AMBIENT_GLOBALS.map((name) => ({
          name,
          message: "tool-registry must not reach ambient Node or network capabilities.",
        })),
      ],
    },
  },

  {
    files: ["{apps,packages,integrations}/**/*.{ts,tsx}"],
    plugins: { boundaries, "import-x": importX },
    settings: {
      "boundaries/elements": ELEMENT_TYPES,
      // Without these, import-x only parses .js files and no-cycle silently skips TypeScript.
      "import-x/extensions": TYPESCRIPT_EXTENSIONS,
      "import-x/parsers": { "@typescript-eslint/parser": TYPESCRIPT_EXTENSIONS },
      "import-x/resolver-next": [createTypeScriptImportResolver()],
      // eslint-plugin-boundaries resolves imports through the legacy "import/resolver" setting
      // and does not read the import-x one above, so both are needed to map "./x.js" onto "./x.ts".
      "import/resolver": { typescript: { alwaysTryTypes: true } },
    },
    rules: {
      "import-x/no-cycle": "error",
      "boundaries/dependencies": ["error", { default: "disallow", policies: dependencyPolicies }],
    },
  },

  {
    files: ["apps/web/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      "no-restricted-syntax": ["error", ...UNTRUSTED_HTML_BANS],
      // Model output must never reach code. typescript-eslint's no-implied-eval is already on
      // through strictTypeChecked: it is listed so the intent survives a preset change.
      "no-eval": "error",
      "no-new-func": "error",
      "@typescript-eslint/no-implied-eval": "error",
    },
  },

  {
    // The client is framework- and platform-agnostic (mobile and desktop reuse it), so it may
    // not touch browser globals. Everything environmental is injected through ClientOptions.
    files: ["packages/api-client/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["window", "document", "localStorage", "sessionStorage", "navigator", "location"].map(
          (name) => ({ name, message: "api-client must not use browser globals. Inject them." }),
        ),
      ],
    },
  },
);
