// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  commandHasModelFlag,
  commandModelCli,
  MODEL_CATALOG_FETCHERS,
  toModelOptions,
} from "./modelCatalogs.js";
import { jsonResponse } from "../test/jsonResponse.js";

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

// The fetcher map replaced a chain of ternaries (Hermes review, PR #1828):
// a CLI added to `ModelCli` without a fetcher is now a COMPILE error rather
// than a silent fall-through to opencode's catalog.
describe("MODEL_CATALOG_FETCHERS", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const stubFetch = (calls: string[]) => {
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Promise.resolve(jsonResponse(200, []));
    });
  };

  it("sends each CLI to its own endpoint", async () => {
    const calls: string[] = [];
    stubFetch(calls);

    await MODEL_CATALOG_FETCHERS.mcode();
    await MODEL_CATALOG_FETCHERS.codex();
    await MODEL_CATALOG_FETCHERS.agy();
    await MODEL_CATALOG_FETCHERS.opencode();
    await MODEL_CATALOG_FETCHERS.grok();

    expect(calls).toEqual([
      "/api/mcode/models",
      "/api/codex/models",
      "/api/agy/models",
      "/api/opencode/models",
      "/api/grok/models",
    ]);
  });
});

describe("toModelOptions", () => {
  it("labels grok's default entry \"Auto\", and no other CLI's", () => {
    expect(toModelOptions("grok", ["default", "grok-4.7"])).toEqual([
      { value: "default", label: "Auto" },
      { value: "grok-4.7" },
    ]);
    expect(toModelOptions("codex", ["default"])).toEqual([{ value: "default" }]);
  });
});
