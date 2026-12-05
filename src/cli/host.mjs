#!/usr/bin/env node
// Issue #2194 — `mullion-host`, the machine-level CLI the desktop tray drives
// (status, pair, update). A thin entry point: the implementation is compiled
// TypeScript under dist/host-cli/, which this file sits next to in a release.
// See deploy/README.md, "Machine-level commands (mullion-host)".
const { main } = await import("../host-cli/main.js");
const code = await main(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
}).catch((err) => {
  process.stderr.write(`mullion-host: ${err instanceof Error ? err.message : String(err)}\n`);
  return 1;
});
// Explicit exit: a GitHub lookup that lost its race against the status budget
// must not keep the process alive. It waits for both streams to drain first: a
// pipe write is asynchronous, and the tray reads the output from one.
process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
