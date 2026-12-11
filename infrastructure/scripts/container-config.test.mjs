// Static checks of the production container files (P10-01). They cannot prove the image builds
// (that needs a container runtime, see docs/14_DEPLOYMENT_AND_OPERATIONS.md) but they pin the
// properties that must never regress.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const containerfile = read("infrastructure/docker/Containerfile.production");
const compose = read("infrastructure/docker/compose.production.yaml");
const vaultCompose = read("infrastructure/docker/compose.vault.yaml");
const dockerignore = read(".dockerignore");

describe("production Containerfile", () => {
  it("runs as the non-root node user and ships the system prompt", () => {
    expect(containerfile).toMatch(/^USER node$/m);
    expect(containerfile).toContain("/app/apps/server/prompts ./apps/server/prompts");
    expect(containerfile).toContain("packages/database/migrations");
  });

  it("copies only index.html and assets from the web build, with no source maps", () => {
    expect(containerfile).toContain("apps/web/dist/index.html");
    expect(containerfile).toContain("apps/web/dist/assets");
    for (const file of ["sw.js", "sw-policy.js", "manifest.webmanifest", "icons"]) {
      expect(containerfile).toContain(`apps/web/dist/${file}`);
    }
    expect(containerfile).not.toMatch(/COPY --from=build \/app\/apps\/web\/dist\s/);
    expect(containerfile).toContain('-name "*.map" -delete');
  });

  it("bakes in no secret and defaults to loopback", () => {
    expect(containerfile).not.toMatch(/API_KEY|SETUP_TOKEN|COPY .*\.env/);
    expect(containerfile).toContain("ANTON_HOST=127.0.0.1");
    expect(containerfile).toContain("HEALTHCHECK");
    // Readiness, so docker ps flips when the database is unavailable (P10-03, ADR-0064).
    expect(containerfile).toMatch(/HEALTHCHECK[\s\S]*\/api\/v1\/ready/);
  });
});

describe("production compose", () => {
  it("is read-only, unprivileged and publishes on host loopback only", () => {
    expect(compose).toMatch(/read_only: true/);
    expect(compose).toContain("cap_drop: [ALL]");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain('"127.0.0.1:3000:3000"');
    expect(compose).not.toMatch(/docker\.sock|privileged|network_mode: host|0\.0\.0\.0:/);
    expect(compose).toMatch(/healthcheck:[\s\S]*\/api\/v1\/ready/);
    expect(compose).toMatch(/mem_limit:/);
  });

  it("only binds beyond loopback together with required auth in the env file", () => {
    expect(compose).toContain("ANTON_HOST: 0.0.0.0");
    expect(compose).toContain(".env.production");
    expect(read("infrastructure/docker/env.production.example")).toMatch(
      /^ANTON_AUTH_MODE=required$/m,
    );
    expect(compose).not.toMatch(/ANTON_AUTH_MODE: *localhost-dev/);
  });

  it("holds no secret value", () => {
    expect(compose).not.toMatch(/API_KEY:/);
  });
});

describe("vault override", () => {
  it("mounts the vault read-only and only Anton/ writable", () => {
    expect(vaultCompose).toMatch(/target: \/vault\n\s+read_only: true/);
    expect(vaultCompose).toMatch(/\/Anton\n\s+target: \/vault\/Anton\n(?!\s+read_only)/);
  });
});

describe(".dockerignore", () => {
  it("keeps secrets and build state out, with the ** form for nested paths", () => {
    expect(dockerignore).toMatch(/^\.env$/m);
    expect(dockerignore).toMatch(/^\.env\.\*$/m);
    expect(dockerignore).toMatch(/^\*\*\/\*\.tsbuildinfo$/m);
    expect(dockerignore).toMatch(/^\*\*\/dist\/$/m);
    expect(dockerignore).toMatch(/^\*\*\/node_modules\/$/m);
  });
});

describe("recovery CLI in the image (P10-04)", () => {
  const COMPILED_CLI = "apps/server/dist/cli/auth-revoke-all.js";
  it("is compiled from src/cli and shipped with dist, and the docs name that path", () => {
    expect(read("apps/server/src/cli/auth-revoke-all.ts")).toContain("loadConfig");
    expect(containerfile).toContain("COPY --from=build /app/apps/server/dist ./apps/server/dist");
    for (const doc of ["docs/remote-access.md", "docs/remote-access-threat-model.md"]) {
      expect(read(doc)).toContain(`exec anton node ${COMPILED_CLI}`);
    }
  });
  it("the container env, not .env, supplies the database path", () => {
    expect(compose).toContain("ANTON_DATABASE_PATH: /data/anton.sqlite");
  });
});
