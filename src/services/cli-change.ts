// Installs or updates an agent CLI on the host that owns it (#4994): the
// command comes from this host's own table (src/shared/agent-clis.ts), never
// from a request. No database: an agent host runs this too.

import type { AgentCli } from "../shared/agent-clis.js";
import type { CliAction, CliChange, DetectedAgent } from "../shared/types.js";
import { getCachedAgents } from "./agent-detect.js";
import { runCliCommand } from "./cli-command.js";

const changing = new Map<string, Promise<CliChange>>();

/** Joins a change of the same CLI that is already running on this host. */
export function changeCli(cli: AgentCli, action: CliAction): Promise<CliChange> {
  let change = changing.get(cli.bin);
  if (!change) {
    change = run(cli, action).finally(() => changing.delete(cli.bin));
    changing.set(cli.bin, change);
  }
  return change;
}

async function run(cli: AgentCli, action: CliAction): Promise<CliChange> {
  const version = (clis: DetectedAgent[]) =>
    clis.find((c) => c.kind === "agent" && c.command === cli.bin && c.available)?.version ?? null;
  // Not read anew: the primary has just checked for a turn, and seconds of
  // probing here would let one begin. An old list can only make an update that
  // changed nothing read as done; the list read afterwards still shows its version.
  const before = version(await getCachedAgents());
  const failure = await runCliCommand(
    action === "update"
      ? cli.update
      : cli.install[process.platform === "win32" ? "win32" : "posix"],
  );
  const clis = await getCachedAgents(true);
  return { before, after: version(clis), failure, clis };
}
