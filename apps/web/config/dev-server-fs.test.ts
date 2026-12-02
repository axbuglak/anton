// @vitest-environment node
import { describe, expect, it } from "vitest";
import { devServerFs } from "./dev-server-fs.ts";

const fs = devServerFs({
  webRoot: "/repo/apps/web",
  packagesRoot: "/repo/packages",
  nodeModulesRoot: "/repo/node_modules",
});

describe("devServerFs", () => {
  it("serves only the web app, the workspace packages and node_modules", () => {
    expect(fs.allow).toEqual(["/repo/apps/web", "/repo/packages", "/repo/node_modules"]);
  });

  it("does not allow the repository root, which holds storage/", () => {
    expect(fs.allow).not.toContain("/repo");
  });

  it("denies runtime data and databases", () => {
    expect(fs.deny).toEqual(expect.arrayContaining(["**/storage/**", "**/*.sqlite*"]));
  });

  it("keeps Vite's default denials for secrets and git data", () => {
    expect(fs.deny).toEqual(
      expect.arrayContaining([
        ".env",
        ".env.*",
        "*.{crt,pem,key,p12,pfx,cer,der}",
        ".npmrc",
        ".yarnrc.yml",
        "**/.git/**",
      ]),
    );
  });

  it("stays strict", () => {
    expect(fs.strict).toBe(true);
  });
});
