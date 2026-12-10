import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const desktopRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tauriRoot = join(desktopRoot, "src-tauri");
const repoRoot = resolve(desktopRoot, "../..");

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

const config = readJson(join(desktopRoot, "desktop.config.json")) as {
  serverOrigin: string;
  quickInputShortcut: string;
};
const tauriConf = readJson(join(tauriRoot, "tauri.conf.json")) as {
  build: Record<string, string>;
  app: { withGlobalTauri?: boolean; windows: unknown[]; security: { csp?: string } };
};
const capabilityDir = join(tauriRoot, "capabilities");
const capabilities = readdirSync(capabilityDir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => ({ name, json: readJson(join(capabilityDir, name)) }));

const FORBIDDEN_PERMISSION =
  /(^|[:-])(fs|shell|http|opener|process|dialog|os|updater|core)([:-]|$)/;
const SECRET_KEY = /(token|secret|password|api[-_]?key|bearer|credential|cookie)/i;
const ALLOWED_PERMISSIONS = ["allow-open-or-focus", "allow-notify", "allow-set-badge"];

function allStrings(value: unknown, keys: string[] = []): { key: string; text: string }[] {
  if (typeof value === "string") return [{ key: keys.join("."), text: value }];
  if (Array.isArray(value)) return value.flatMap((item) => allStrings(item, keys));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => allStrings(item, [...keys, key]));
  }
  return [];
}

function allKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allKeys);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => [key, ...allKeys(item)]);
  }
  return [];
}

describe("desktop shell configuration", () => {
  it("uses an http(s) origin without credentials, path or query", () => {
    const url = new URL(config.serverOrigin);
    expect(["http:", "https:"]).toContain(url.protocol);
    expect(url.username + url.password).toBe("");
    expect(url.pathname).toBe("/");
    expect(url.search + url.hash).toBe("");
    // Plain http is only for loopback: a remote origin must be https (ADR-0042, remote-access.md).
    if (url.protocol === "http:") {
      expect(["127.0.0.1", "localhost", "[::1]"]).toContain(url.hostname);
    }
  });

  it("scopes every capability to exactly the configured origin", () => {
    const expected = `${new URL(config.serverOrigin).origin}/*`;
    expect(capabilities.length).toBeGreaterThan(0);
    for (const { json } of capabilities) {
      expect((json["remote"] as { urls: string[] }).urls).toEqual([expected]);
    }
  });

  it("grants only the three bridge commands and no shell, fs or http permission", () => {
    for (const { json } of capabilities) {
      const permissions = json["permissions"] as string[];
      expect(permissions.every((permission) => typeof permission === "string")).toBe(true);
      expect([...permissions].sort()).toEqual([...ALLOWED_PERMISSIONS].sort());
      for (const permission of permissions) expect(permission).not.toMatch(FORBIDDEN_PERMISSION);
    }
  });

  it("scopes capabilities to the main window only, with no local or webview keys", () => {
    for (const { json } of capabilities) {
      expect(json["windows"]).toEqual(["main"]);
      expect(json).not.toHaveProperty("local");
      expect(json).not.toHaveProperty("webviews");
    }
  });

  it("lists the same three commands in lib.rs, build.rs and the capability", () => {
    const rust = readFileSync(join(tauriRoot, "src/lib.rs"), "utf8");
    const build = readFileSync(join(tauriRoot, "build.rs"), "utf8");
    const handlers = /generate_handler!\[([^\]]*)\]/.exec(rust)?.[1] ?? "";
    const fromHandlers = handlers
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const fromBuild = [
      ...(/commands\(&\[([^\]]*)\]\)/.exec(build)?.[1] ?? "").matchAll(/"([^"]+)"/g),
    ].map((m) => m[1]);
    const fromCapability = (capabilities[0]?.json["permissions"] as string[]).map((p) =>
      p.replace(/^allow-/, "").replaceAll("-", "_"),
    );
    const expected = ["notify", "open_or_focus", "set_badge"];
    expect([...fromHandlers].sort()).toEqual(expected);
    expect([...fromBuild].sort()).toEqual(expected);
    expect([...fromCapability].sort()).toEqual(expected);
    expect(rust.match(/#\[tauri::command\]/g)).toHaveLength(3);
  });

  it("enforces limits in Rust and pins minimum versions", () => {
    const rust = readFileSync(join(tauriRoot, "src/lib.rs"), "utf8");
    expect(rust).toContain("guard::sanitize_text");
    expect(rust).toContain("on_new_window");
    const cargo = readFileSync(join(tauriRoot, "Cargo.toml"), "utf8");
    expect(cargo).toMatch(/^tauri = \{ version = "2\.\d+\.\d+"/m);
  });

  it("keeps the global tauri object off and the CSP set", () => {
    expect(tauriConf.app.withGlobalTauri).toBe(false);
    const csp = tauriConf.app.security.csp ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("*");
  });

  it("declares no window in config: the window is built in Rust with navigation limits", () => {
    expect(tauriConf.app.windows).toEqual([]);
  });

  it("has a bundled placeholder only, with no credentials in build paths", () => {
    expect(tauriConf.build["frontendDist"]).toBe("../dist-placeholder");
    expect(tauriConf.build["devUrl"]).toBeUndefined();
    for (const { text } of allStrings(tauriConf)) expect(text).not.toMatch(/\/\/[^/\s]*@/);
  });

  it("has no secret-looking keys or values", () => {
    for (const source of [config, tauriConf, ...capabilities.map((c) => c.json)]) {
      for (const key of allKeys(source)) expect(key).not.toMatch(SECRET_KEY);
      for (const { text } of allStrings(source)) {
        expect(text).not.toMatch(/(sk-|ghp_|Bearer\s|-----BEGIN)/);
      }
    }
  });

  it("depends on no filesystem, shell or http plugin in Cargo.toml", () => {
    const cargo = readFileSync(join(tauriRoot, "Cargo.toml"), "utf8");
    for (const plugin of [
      "plugin-fs",
      "plugin-shell",
      "plugin-http",
      "plugin-opener",
      "plugin-process",
    ]) {
      expect(cargo).not.toContain(plugin);
    }
  });

  it("does not let the page choose the origin: the Rust source reads only the compiled config", () => {
    const rust = readFileSync(join(tauriRoot, "src/lib.rs"), "utf8");
    expect(rust).toContain('include_str!("../../desktop.config.json")');
    expect(rust).not.toMatch(/std::env/);
    expect(rust).toContain("on_navigation");
  });
});

describe("web app stays free of Tauri", () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }

  it("never imports @tauri-apps/* and declares no such dependency", () => {
    for (const file of sourceFiles(join(repoRoot, "apps/web/src"))) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/@tauri-apps|__TAURI__/);
    }
    const manifest = readFileSync(join(repoRoot, "apps/web/package.json"), "utf8");
    expect(manifest).not.toContain("@tauri-apps");
    expect(readFileSync(join(desktopRoot, "package.json"), "utf8")).not.toContain("@tauri-apps");
  });
});
