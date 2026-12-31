import { describe, it, expect, vi } from "vitest";
import {
  explicitModelError,
  validateCliModel,
  validateModel,
} from "../../src/services/task-model-resolve.js";
import {
  isClaudeModelAlias,
  validateClaudeSmallModel,
} from "../../src/services/hook-adapters/shared.js";
import {
  DEFAULT_MODEL_SETTINGS,
  modelLabel,
  modelLineChoice,
  resolveStepModel,
  sanitizeModelSettings,
  withWholeModelTiers,
  type ModelSettings,
  type ModelTarget,
} from "../../src/shared/model-tiers.js";
import type { AgentCliId } from "../../src/shared/agent-clis.js";

const FULL = { max: "m-max", high: "m-high", medium: "m-medium", low: "m-low" };

const settings = (
  claude: ModelSettings["tiers"][string],
  steps: Partial<ModelSettings["steps"]> = {},
): ModelSettings => ({
  tiers: { claude, opencode: { medium: "a/medium", low: "a/low" } },
  steps: { ...DEFAULT_MODEL_SETTINGS.steps, ...steps },
});

describe("resolveStepModel", () => {
  it.each<[string, ModelTarget, ModelSettings, string | null]>([
    ["tasks", "task", settings(FULL), "m-medium"],
    ["orchestrator", "orchestrator", settings(FULL), "m-high"],
    ["reviews", "review", settings(FULL), "m-medium"],
    ["repair as task", "repair", settings(FULL, { task: "max" }), "m-max"],
    ["repair on its own tier", "repair", settings(FULL, { repair: "low" }), "m-low"],
    ["subagent off", "subagent", settings(FULL), null],
    ["subagent on", "subagent", settings(FULL, { subagent: "low" }), "m-low"],
    ["session", "medium", settings(FULL, { task: "max" }), "m-medium"],
    ["background", "background", settings({ low: "claude-haiku-5-5" }), "claude-haiku-5-5"],
    ["empty Max uses High", "task", settings({ high: "h", medium: "m" }, { task: "max" }), "h"],
    ["then Medium", "task", settings({ medium: "m" }, { task: "max" }), "m"],
    ["empty Low uses Medium", "task", settings({ medium: "m" }, { task: "low" }), "m"],
    ["never past Medium", "task", settings({ max: "x", low: "y" }), null],
    ["background is the Low cell only", "background", settings({ medium: "claude-x-1" }), null],
    ["an alias is no small model", "background", settings({ low: "haiku" }), null],
    ["an invalid cell is skipped", "orchestrator", settings({ high: "$(x)", medium: "m" }), "m"],
  ])("%s", (_name, target, models, expected) => {
    expect(resolveStepModel(models, "claude-code", target)).toBe(expected);
  });

  const line = (value: string) => modelLineChoice(`Model: ${value}`)[1] ?? null;

  it.each<[string, AgentCliId, ModelTarget, string | null, string | null, string | null]>([
    ["the task's choice wins", "claude-code", "task", "own-1", line("opus"), "own-1"],
    ["then the Model: line", "claude-code", "task", null, line("opus"), "opus"],
    ["a tier line beats the step", "claude-code", "task", null, line("HIGH"), "m-high"],
    ["on every CLI", "codex", "task", null, line("high"), "x-high"],
    ["a tier choice beats an exact line", "claude-code", "task", "low", line("opus"), "m-low"],
    ["and the orchestrator step", "claude-code", "orchestrator", "Max", null, "m-max"],
    ["opencode takes a tier", "opencode", "task", "low", null, "a/low"],
    ["an empty tier cell uses the next", "opencode", "task", "max", null, "a/medium"],
    ["an invalid choice", "claude-code", "task", "a b", null, "m-medium"],
    ["opencode wants provider/model", "opencode", "task", "x", null, "a/medium"],
    ["opencode background", "opencode", "background", null, null, "a/low"],
    ["a CLI with no cells", "grok", "task", "high", null, null],
  ])("%s", (_name, cli, target, own, body, expected) => {
    const onInvalid = vi.fn();
    const models = settings(FULL);
    models.tiers.codex = { high: "x-high" };
    const choices = [["own", own] as const, ["line", body] as const];
    expect(resolveStepModel(models, cli, target, choices, onInvalid)).toBe(expected);
    const rejected = own === "a b" || own === "x";
    expect(onInvalid.mock.calls).toEqual(rejected ? [["own", own]] : []);
  });

  it.each<[string, string | null, string | undefined, string | null]>([
    ["the step's tier", null, undefined, "Medium · m-medium"],
    ["a chosen tier", "high", undefined, "High · m-high"],
    ["an exact name alone", "m-medium", undefined, "m-medium"],
    ["an invalid name falls to the step", "a b", undefined, "Medium · m-medium"],
    ["a session on the tier's model", "high", "m-high", "High · m-high"],
    ["a session on another model", null, "m-low", "m-low"],
  ])("labels %s", (_name, own, ran, expected) => {
    expect(modelLabel(settings(FULL), "claude-code", "task", [["own", own]], ran)).toBe(expected);
  });
});

describe("stored model settings", () => {
  it("keeps known CLIs, tiers and choices, and defaults the rest", () => {
    expect(
      sanitizeModelSettings({
        tiers: { claude: { max: " x ", huge: "y", low: "" }, other: { low: "z" }, codex: 5 },
        steps: { task: "off", repair: "task", subagent: "low", review: "max" },
      }),
    ).toEqual({
      tiers: { claude: { max: "x" } },
      steps: { ...DEFAULT_MODEL_SETTINGS.steps, subagent: "low", review: "max" },
    });
  });

  it("replaces the whole tier map with a patch's, which is how a cell is emptied", () => {
    const current = { models: settings(FULL) };
    const patch = { models: { tiers: { claude: { low: "y" } } } };
    expect(withWholeModelTiers(current, patch).models.tiers).toEqual({ claude: { low: "y" } });
    expect(withWholeModelTiers(current, { models: {} })).toBe(current);
  });
});

// Issue #1423 (CodeQL, PR #1448) — validateModel used to be a single regex
// (`/^\S+\/\S+$/`) vulnerable to catastrophic backtracking, since `\S` also
// matches "/" and gives the engine no unique split point between its two
// halves. Rewritten as a plain substring search; this both re-asserts the
// original semantics and guards against a regex regression, since a
// backtracking reintroduction wouldn't show up as a wrong boolean on a short
// input — only as this test hanging/timing out on a pathological one.
describe("validateModel", () => {
  it("requires a slash strictly between the first and last character, and no whitespace", () => {
    expect(validateModel("anthropic/claude-sonnet-4-5")).toBe(true);
    expect(validateModel("openrouter/anthropic/claude-sonnet-4-5")).toBe(true);
    expect(validateModel("a/b")).toBe(true);
    // A slash only at a boundary doesn't count on its own...
    expect(validateModel("/foo")).toBe(false);
    expect(validateModel("foo/")).toBe(false);
    // ...even combined with another slash at the other boundary, as long as
    // there's still an interior one somewhere.
    expect(validateModel("/foo/bar")).toBe(true);
    expect(validateModel("no-slash-at-all")).toBe(false);
    expect(validateModel("has a/space")).toBe(false);
    expect(validateModel("a/b\tc")).toBe(false);
    expect(validateModel("a")).toBe(false);
    expect(validateModel("")).toBe(false);
  });

  it("stays fast on the pathological input CodeQL flagged for the old backtracking regex", () => {
    // GitHub's own alert named "!/" repeated many times as the trigger for
    // the old `/^\S+\/\S+$/`. A match on that shape alone actually succeeds
    // fast (the engine's first, greedy split attempt already works) — the
    // worst case is a near-miss that FAILS only after every one of the
    // ~50,000 candidate split points has been tried and discarded, which a
    // trailing space (breaking \S+'s final segment) forces here. Verified
    // empirically: the old regex hung (>10s) on this exact input.
    const pathological = "!/".repeat(50_000) + " ";
    const start = performance.now();
    expect(validateModel(pathological)).toBe(false); // whitespace present — rejected outright
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe("validateCliModel", () => {
  it("accepts bare names and rejects shell-hostile or flag-like values", () => {
    expect(validateCliModel("claude-opus-4-5[1m]")).toBe(true);
    expect(validateCliModel("gpt-5")).toBe(true);
    expect(validateCliModel("--foo")).toBe(false);
    expect(validateCliModel("a b")).toBe(false);
    expect(validateCliModel("$(x)")).toBe(false);
    expect(validateCliModel("a'b")).toBe(false);
  });
});

// Issue #1423 — explicitModelError gates a caller-supplied model/smallModel
// on POST /api/sessions and /internal/sessions, where an invalid value has
// no "next precedence tier" to fall through to (unlike a resolved default).
describe("explicitModelError", () => {
  it("validates a claude-code command's model against CLI_MODEL_RE", () => {
    expect(explicitModelError("claude", "model", "opusplan")).toBeNull();
    expect(explicitModelError("claude", "model", "claude-opus-4-5[1m]")).toBeNull();
    expect(explicitModelError("claude", "model", "--dangerously-skip-permissions")).not.toBeNull();
    expect(explicitModelError("claude", "model", "a b")).not.toBeNull();
    expect(explicitModelError("claude", "model", "$(x)")).not.toBeNull();
  });

  it("validates codex and agy commands the same way", () => {
    expect(explicitModelError("codex", "model", "gpt-6-sol")).toBeNull();
    expect(explicitModelError("codex", "model", "-m")).not.toBeNull();
    expect(explicitModelError("agy", "model", "gemini-3")).toBeNull();
    expect(explicitModelError("agy", "model", "'; rm -rf /'")).not.toBeNull();
  });

  it("never errors on smallModel for a codex/agy command — it's meaningless there", () => {
    expect(explicitModelError("codex", "smallModel", "$(x)")).toBeNull();
    expect(explicitModelError("agy", "smallModel", "--anything at all")).toBeNull();
  });

  it("validates a claude-code command's smallModel like its model, but requires a full id (#2032)", () => {
    expect(explicitModelError("claude", "smallModel", "claude-haiku-5-5")).toBeNull();
    expect(explicitModelError("claude", "smallModel", "--anything at all")).toContain(
      "smallModel must match",
    );
    // An alias is a valid --model but would point ANTHROPIC_DEFAULT_HAIKU_MODEL at itself.
    for (const alias of ["haiku", "sonnet", "opus", "fable", "opusplan", "sonnet[1m]"]) {
      expect(explicitModelError("claude", "smallModel", alias)).toContain("full model id");
    }
    // …while the same alias stays fine as the main model.
    expect(explicitModelError("claude", "model", "haiku")).toBeNull();
  });

  it("requires an opencode model/smallModel to be both provider/model-shaped and charset-safe", () => {
    expect(explicitModelError("opencode", "model", "anthropic/claude-sonnet-4-5")).toBeNull();
    expect(
      explicitModelError("opencode", "model", "openrouter/anthropic/claude-sonnet-4-5"),
    ).toBeNull();
    expect(explicitModelError("opencode", "smallModel", "opencode-go/cheap")).toBeNull();
    // No "/" at all — fails validateModel.
    expect(explicitModelError("opencode", "model", "sonnet")).not.toBeNull();
    // Has a "/", but a leading "-" and a "$()" are still a shell/argv hazard
    // once this lands in OPENCODE_CONFIG_CONTENT — validateModel alone
    // wouldn't catch it, so validateCliModel must run too.
    expect(explicitModelError("opencode", "model", "-x/$(y)")).not.toBeNull();
  });

  it("returns null for any value on a command with no model concept — the route drops it instead of erroring", () => {
    expect(explicitModelError("bash", "model", "anything, even garbage")).toBeNull();
    expect(explicitModelError("npm run build", "smallModel", "$(x)")).toBeNull();
  });
});

// Issue #2032.
describe("isClaudeModelAlias / validateClaudeSmallModel (#2032)", () => {
  it("treats a bare word (letters, optional [1m]) as an alias — including aliases that don't exist yet", () => {
    for (const a of [
      "haiku",
      "sonnet",
      "opus",
      "fable",
      "opusplan",
      "best",
      "default",
      "opus[1m]",
      "Haiku",
      "newalias",
      "newalias[1m]",
    ]) {
      expect(isClaudeModelAlias(a)).toBe(true);
    }
  });

  it("never treats a real model id as an alias — ids carry a digit or a separator", () => {
    for (const full of [
      "claude-haiku-5-5",
      "claude-opus-4-5[1m]",
      "haiku-default",
      "gpt-6",
      "anthropic.claude-haiku-5-5-v1:0",
      "claude-haiku@20260101",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/haiku",
    ]) {
      expect(isClaudeModelAlias(full)).toBe(false);
    }
  });

  it("accepts only a safe, full model id as a small model", () => {
    expect(validateClaudeSmallModel("claude-haiku-5-5")).toBe(true);
    expect(validateClaudeSmallModel("anthropic.claude-haiku-5-5-v1:0")).toBe(true);
    expect(validateClaudeSmallModel("haiku")).toBe(false);
    expect(validateClaudeSmallModel("newalias[1m]")).toBe(false);
    expect(validateClaudeSmallModel("$(x); y")).toBe(false);
  });
});
