// Restore entry point (P10-02, ADR-0061). Restores into a clean data directory and verifies it.
//   pnpm restore --from <backup-dir> --to <data-dir> [--vault-to <dir>] [--allow-non-empty]
import { runRestoreCli } from "../backup/run-backup-cli.js";

const result = runRestoreCli(process.argv.slice(2), process.env);
for (const line of result.lines) {
  (result.exitCode === 0 ? console.log : console.error)(line);
}
process.exitCode = result.exitCode;
