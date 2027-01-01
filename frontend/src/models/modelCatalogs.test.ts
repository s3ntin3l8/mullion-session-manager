import { describe, it, expect } from "vitest";
import { commandHasModelFlag, commandModelCli, toModelOptions } from "./modelCatalogs.js";
import { modelList } from "../test/jsonResponse.js";

describe("commandModelCli", () => {
  it.each([
    ["claude", "claude-code"],
    ["claude --dangerously-skip-permissions", "claude-code"],
    ["/usr/bin/codex -m x", "codex"],
    ["agy", "agy"],
    ["opencode run", "opencode"],
    ["/usr/bin/mcode -m minimax/MiniMax-M3", "mcode"],
    ["grok", "grok"],
    ["bash", null],
    ["npm run build", null],
    ["pi", null],
  ])("resolves %j to %s", (command, cli) => {
    expect(commandModelCli(command)).toBe(cli);
  });
});

describe("commandHasModelFlag", () => {
  it.each([
    ["claude --model opus", "claude-code", true],
    ["claude --model=opus", "claude-code", true],
    ["claude", "claude-code", false],
    // No short flag, so `-m` is not a model there.
    ["claude -m", "claude-code", false],
    ["agy --model gemini-3", "agy", true],
    ["codex -m gpt-6-sol", "codex", true],
    ["codex --model gpt-6-sol", "codex", true],
    ["codex", "codex", false],
    ["mcode -m minimax/MiniMax-M3", "mcode", true],
    ["mcode --model minimax/MiniMax-M3", "mcode", true],
    ["mcode", "mcode", false],
    ["grok -m grok-4.6", "grok", true],
    ["grok -- 'fix it'", "grok", true],
    ["grok --trust", "grok", false],
  ] as const)("%j for %s: %s", (command, cli, expected) => {
    expect(commandHasModelFlag(command, cli)).toBe(expected);
  });

  it("is always false for opencode, which never reads --model out of the command line", () => {
    expect(commandHasModelFlag("opencode --model anthropic/claude-sonnet-4-5", "opencode")).toBe(
      false,
    );
  });
});

describe("toModelOptions", () => {
  it("labels grok's default entry \"Auto\", and no other CLI's", () => {
    expect(toModelOptions("grok", modelList(["default", "grok-4.7"]))).toEqual([
      { value: "default", label: "Auto" },
      { value: "grok-4.7" },
    ]);
    expect(toModelOptions("codex", modelList(["default"]))).toEqual([{ value: "default" }]);
  });
});
