import { describe, it, expect } from "vitest";
import {
  commandAgentBin,
  commandIsMcode,
  commandIsOpencode,
  commandModelCli,
  commandModelShortFlag,
  commandRequiredBin,
} from "../../../src/services/hook-adapters/index.js";

// What each launch command resolves to. The expected values are written out
// rather than read from AGENT_CLIS, so a wrong entry there fails here.
//
// - bin (#2240): the KNOWN_AGENTS binary placement must find on a host.
// - modelCli: the CLIs whose adapter adds `--model`; opencode reads its model
//   from its config instead, which is what `commandIsOpencode` (#957) gates.
describe("command lookups", () => {
  it.each([
    ["claude", "claude", "claude-code", undefined],
    ["claude --model opus", "claude", "claude-code", undefined],
    ["/usr/local/bin/codex", "codex", "codex", "-m"],
    ["opencode", "opencode", null, undefined],
    ["opencode --foo", "opencode", null, undefined],
    ["/usr/local/bin/opencode", "opencode", null, undefined],
    ["agy", "agy", "agy", undefined],
    ["mcode", "mcode", "mcode", "-m"],
    ["grok", "grok", "grok", "-m"],
    ["bash", null, null, undefined],
    ["npm run dev", null, null, undefined],
    ["ssh user@host", null, null, undefined],
    ["pi", null, null, undefined],
    ["", null, null, undefined],
  ])("resolves %j", (command, bin, modelCli, shortFlag) => {
    expect(commandAgentBin(command)).toBe(bin);
    expect(commandModelCli(command)).toBe(modelCli);
    expect(commandModelShortFlag(command)).toBe(shortFlag);
    expect(commandIsOpencode(command)).toBe(bin === "opencode");
    expect(commandIsMcode(command)).toBe(bin === "mcode");
  });

  // A host's CLI list is what its PATH has.
  it.each([
    ["claude --add-dir /srv/x", "claude"],
    ["/opt/x/claude", null],
    [" ./bin/mcode -m a", null],
    ["bash", null],
  ])("requires on PATH for %j", (command, bin) => {
    expect(commandRequiredBin(command)).toBe(bin);
  });
});
