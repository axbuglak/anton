// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const publicFile = (name: string): string => resolve(import.meta.dirname, "../../public", name);
const manifest = JSON.parse(readFileSync(publicFile("manifest.webmanifest"), "utf8")) as {
  name: string;
  start_url: string;
  scope: string;
  display: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
};
const indexHtml = readFileSync(resolve(import.meta.dirname, "../../index.html"), "utf8");

describe("web app manifest", () => {
  it("is installable", () => {
    expect(manifest.name).toBe("Anton");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "any")).toBe(true);
    expect(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "any")).toBe(true);
    expect(manifest.icons.some((i) => i.purpose === "maskable")).toBe(true);
  });

  it("points to icon files that exist, have PNG magic bytes and the declared size", () => {
    for (const icon of manifest.icons) {
      const file = publicFile(icon.src.replace(/^\//, ""));
      expect(existsSync(file), icon.src).toBe(true);
      const bytes = readFileSync(file);
      expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
      const [width] = icon.sizes.split("x").map(Number);
      expect(bytes.readUInt32BE(16)).toBe(width);
      expect(bytes.length).toBeLessThan(10_000);
    }
  });

  it("is linked from the page together with the apple touch icon and the safe-area viewport", () => {
    expect(indexHtml).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(indexHtml).toContain('rel="apple-touch-icon"');
    expect(indexHtml).toContain("viewport-fit=cover");
    expect(existsSync(publicFile("icons/apple-touch-icon.png"))).toBe(true);
  });

  it("holds no secret-looking fields", () => {
    expect(JSON.stringify(manifest)).not.toMatch(/token|key|secret|password/i);
  });
});
