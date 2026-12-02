// Entry point only: wires the process to `runProviderAsk`. All behavior is tested there; this file
// has no test because it only reads process globals and sets the exit code.
import { EXIT_CANCELLED, runProviderAsk } from "./run-provider-ask.js";

const abortController = new AbortController();

// First Ctrl-C cancels the request cleanly. A second one means "stop waiting": exit now.
// This is the only hard exit: it must not wait for the event loop.
process.on("SIGINT", () => {
  if (abortController.signal.aborted) {
    process.exit(EXIT_CANCELLED);
  }
  abortController.abort();
});

// No process.exit here: it would cut piped output that is still being flushed.
process.exitCode = await runProviderAsk({
  argv: process.argv.slice(2),
  env: process.env,
  io: {
    stdout: process.stdout,
    stderr: process.stderr,
    stdoutIsTty: process.stdout.isTTY,
  },
  signal: abortController.signal,
});
