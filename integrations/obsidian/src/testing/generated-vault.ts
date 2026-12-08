import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface GeneratedVault {
  /** The vault directory. A sibling `outside` directory holds a file the vault must never reveal. */
  readonly root: string;
  readonly outsideDir: string;
  readonly outsideSecret: string;
  write(relativePath: string, content: string): Promise<void>;
  link(relativePath: string, target: string): Promise<void>;
  cleanup(): Promise<void>;
}

export const OUTSIDE_SECRET_TEXT = "SECRET-OUTSIDE-THE-VAULT";

/** A throwaway vault in the OS temp directory. Never the user's real vault. */
export async function createGeneratedVault(): Promise<GeneratedVault> {
  const base = await mkdtemp(join(tmpdir(), "anton-vault-test-"));
  const root = join(base, "vault");
  const outsideDir = join(base, "outside");
  const outsideSecret = join(outsideDir, "secret.md");
  await mkdir(root, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outsideSecret, OUTSIDE_SECRET_TEXT);

  return {
    root,
    outsideDir,
    outsideSecret,
    async write(relativePath, content) {
      const path = join(root, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    async link(relativePath, target) {
      const path = join(root, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await symlink(target, path);
    },
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}
