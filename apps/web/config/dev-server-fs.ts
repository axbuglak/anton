export interface DevServerFsRoots {
  readonly webRoot: string;
  readonly packagesRoot: string;
  readonly nodeModulesRoot: string;
}

// Vite's own defaults. A user-supplied `deny` replaces them instead of extending them, so they
// are repeated here. The test pins the list to the Vite version we run.
const VITE_DEFAULT_DENY: readonly string[] = [
  ".env",
  ".env.*",
  "*.{crt,pem,key,p12,pfx,cer,der}",
  ".npmrc",
  ".yarnrc.yml",
  "**/.git/**",
];

// Operational data never belongs in a dev bundle (CLAUDE.md: no personal data served).
const RUNTIME_DATA_DENY: readonly string[] = ["**/storage/**", "**/*.sqlite*"];

/**
 * File access for the Vite dev server. By default `/@fs/` serves the whole workspace, which
 * includes the gitignored `storage/` directory with the SQLite database. Only the web app, the
 * workspace packages (source alias) and node_modules are served instead.
 */
export function devServerFs(roots: DevServerFsRoots): {
  strict: true;
  allow: string[];
  deny: string[];
} {
  return {
    strict: true,
    allow: [roots.webRoot, roots.packagesRoot, roots.nodeModulesRoot],
    deny: [...VITE_DEFAULT_DENY, ...RUNTIME_DATA_DENY],
  };
}
