import { fileURLToPath } from "node:url";

// This file sits at apps/server/{src,dist}/config/, four levels below the repository root.
// Relative paths in the config resolve against the root, so `pnpm dev` (which runs in
// apps/server) and `pnpm start` from the root agree on where runtime data lives.
const REPO_ROOT_URL = new URL("../../../../", import.meta.url);

export const REPO_ROOT = fileURLToPath(REPO_ROOT_URL);
