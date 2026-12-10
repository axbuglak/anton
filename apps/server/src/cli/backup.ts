// Backup entry point for cron or a person (P10-02, ADR-0061). Exit code 1 and one closed error
// code line on failure; nothing else is printed, so no path or secret reaches a mail or a log.
//   pnpm backup [--out <dir>] [--include-vault] [--encrypt] [--keep-daily N] [--keep-weekly M]
import { runBackupCli } from "../backup/run-backup-cli.js";

const result = runBackupCli(process.argv.slice(2), process.env);
for (const line of result.lines) {
  (result.exitCode === 0 ? console.log : console.error)(line);
}
process.exitCode = result.exitCode;
