import { describe, it, expect } from "vitest";
import { claudeCodeAdapter } from "../../../src/services/hook-adapters/claude-code.js";
import { codexAdapter } from "../../../src/services/hook-adapters/codex.js";
import { agyAdapter } from "../../../src/services/hook-adapters/agy.js";
import { buildModelFlag, extractModelFlag } from "../../../src/services/hook-adapters/shared.js";
import { commandModelCli } from "../../../src/services/hook-adapters/index.js";
import type { HookAdapterContext } from "../../../src/services/hook-adapters/types.js";

function ctx(model?: string): HookAdapterContext {
  return {
    sessionId: "7",
    sessionsDir: "/tmp/mullion-sessions",
    hookSocketPath: "/tmp/mullion-sessions/hooks.sock",
    hookToken: "tok",
    controlSocketPath: "/tmp/mullion-sessions/mullion.sock",
    forwarderPath: "/abs/install/hooks/forwarder.mjs",
    injectAgentGuide: false,
    // The interface's other two spawn-time snapshots (issue #884's
    // per-project overrides) — the double was missing them, which
    // is exactly what the typecheck now catches.
    injectProjectBriefing: false,
    injectMullionBundle: false,
    model,
  };
}

describe("buildModelFlag", () => {
  it("returns empty without a model", () => {
    expect(buildModelFlag("claude", undefined)).toBe("");
  });
  it("single-quotes the model", () => {
    expect(buildModelFlag("claude", "sonnet")).toBe(" --model 'sonnet'");
    expect(buildModelFlag("claude", "a'b")).toBe(` --model 'a'\\''b'`);
  });
  it("defers to an explicit --model / --model= on the command", () => {
    expect(buildModelFlag("claude --model opus", "sonnet")).toBe("");
    expect(buildModelFlag("claude --model=opus", "sonnet")).toBe("");
  });
  it("defers to -m only when a short flag is declared", () => {
    expect(buildModelFlag("codex -m o3", "gpt-5", "-m")).toBe("");
    expect(buildModelFlag("codex -m o3", "gpt-5")).toBe(" --model 'gpt-5'");
  });
});

describe("extractModelFlag", () => {
  it("reads the model a command already names, bare, quoted or with =", () => {
    expect(extractModelFlag("agy --model gemini-4-argon-medium")).toBe("gemini-4-argon-medium");
    expect(extractModelFlag("agy --model=gemini-4-argon-medium")).toBe("gemini-4-argon-medium");
    expect(extractModelFlag("claude --model 'opusplan'")).toBe("opusplan");
    expect(extractModelFlag('claude --model "opusplan" --resume')).toBe("opusplan");
  });
  it("takes the last occurrence, as a CLI's own argv parser does", () => {
    expect(extractModelFlag("claude --model A --model B")).toBe("B");
    expect(extractModelFlag("codex -m a --model b", "-m")).toBe("b");
  });
  it("is undefined when the command carries no model flag", () => {
    expect(extractModelFlag("agy")).toBeUndefined();
    expect(extractModelFlag("agy --modelx foo")).toBeUndefined();
    expect(extractModelFlag("agy -m foo")).toBeUndefined();
  });
  it("reads -m only when a short flag is declared, mirroring buildModelFlag", () => {
    expect(extractModelFlag("codex -m o3", "-m")).toBe("o3");
    expect(extractModelFlag("codex -m o3")).toBeUndefined();
  });
  it("ignores a value that is not a valid model name", () => {
    expect(extractModelFlag("agy --model --dangerously-skip-permissions")).toBeUndefined();
    expect(extractModelFlag("agy --model '$(x)'")).toBeUndefined();
  });
});

describe("model injection per adapter", () => {
  it("claude-code appends --model", () => {
    const out = claudeCodeAdapter.prepareLaunch(ctx("opus")).commandTransform?.("claude");
    expect(out).toMatch(/ --model 'opus'$/);
  });
  it("claude-code adds no --model without a model", () => {
    const out = claudeCodeAdapter.prepareLaunch(ctx()).commandTransform?.("claude");
    expect(out).not.toContain("--model");
  });
  it("codex appends --model", () => {
    const out = codexAdapter.prepareLaunch(ctx("gpt-5")).commandTransform?.("codex");
    expect(out).toMatch(/ --model 'gpt-5'$/);
  });
  it("codex respects an existing -m", () => {
    const out = codexAdapter.prepareLaunch(ctx("gpt-5")).commandTransform?.("codex -m o3");
    expect(out).not.toContain("--model");
  });
  it("agy appends --model when a model resolved", () => {
    const out = agyAdapter.prepareLaunch(ctx("gemini-3")).commandTransform?.("agy");
    expect(out).toBe("agy --model 'gemini-3'");
  });
  it("agy has no commandTransform without a model", () => {
    expect(agyAdapter.prepareLaunch(ctx()).commandTransform).toBeUndefined();
  });
  it("agy leaves a chained command untouched", () => {
    expect(agyAdapter.prepareLaunch(ctx("m")).commandTransform?.("agy && ls")).toBe("agy && ls");
  });
});

describe("commandModelCli", () => {
  it("classifies each CLI and rejects others", () => {
    expect(commandModelCli("claude")).toBe("claude-code");
    expect(commandModelCli("codex")).toBe("codex");
    expect(commandModelCli("agy")).toBe("agy");
    expect(commandModelCli("grok")).toBe("grok");
    expect(commandModelCli("opencode")).toBeNull();
    expect(commandModelCli("bash")).toBeNull();
  });
});
