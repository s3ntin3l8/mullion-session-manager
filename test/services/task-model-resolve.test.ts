import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";

const mockGetStoredSettings = vi.hoisted(() => vi.fn());

vi.mock("../../src/services/settings.js", () => ({
  getStoredSettings: mockGetStoredSettings,
}));

import {
  explicitModelError,
  resolveCliModel,
  resolveClaudeSmallModel,
  validateCliModel,
  validateModel,
  resolveOpenCodeModel,
  resolveOpenCodeSmallModel,
  resolveWorkerSpawnModels,
} from "../../src/services/task-model-resolve.js";
import {
  isClaudeModelAlias,
  validateClaudeSmallModel,
} from "../../src/services/hook-adapters/shared.js";

function mockApp(): FastifyInstance {
  return {
    log: { warn: vi.fn() },
    db: {},
  } as unknown as FastifyInstance;
}

const OPENCODE_SETTINGS = {
  opencode: {
    implementerModel: "openrouter/minimax-m3",
    reviewerModel: "anthropic/claude-haiku",
    defaultSmallModel: "opencode-go/cheap",
  },
};

describe("resolveOpenCodeModel", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue(OPENCODE_SETTINGS);
  });

  it("returns the task's own model when set and well-formed", () => {
    const result = resolveOpenCodeModel(mockApp(), {
      taskModel: "anthropic/claude-sonnet-4-5",
      issueBody: "Model: opencode-go/ignored",
    });
    expect(result).toBe("anthropic/claude-sonnet-4-5");
  });

  it("falls through to the issue-body Model: line when the task column is unset", () => {
    const result = resolveOpenCodeModel(mockApp(), {
      taskModel: null,
      issueBody: "Some prose.\nModel: opencode-go/deepseek-v4-pro\nMore prose.",
    });
    expect(result).toBe("opencode-go/deepseek-v4-pro");
  });

  it("matches the Model: line case-insensitively", () => {
    const result = resolveOpenCodeModel(mockApp(), {
      taskModel: null,
      issueBody: "model: opencode-go/foo",
    });
    expect(result).toBe("opencode-go/foo");
  });

  it("does NOT match a Model: mention that is not on its own line", () => {
    const result = resolveOpenCodeModel(mockApp(), {
      taskModel: null,
      issueBody: "Use the Model: anthropic/claude-sonnet-4-5 model for this task.",
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.implementerModel);
  });

  it("falls through to the install-wide default when neither task nor issue sets a model", () => {
    const result = resolveOpenCodeModel(mockApp(), {
      taskModel: null,
      issueBody: "No directive here.",
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.implementerModel);
  });

  it("returns null when nothing configures a model", () => {
    mockGetStoredSettings.mockReturnValue({
      opencode: { implementerModel: null, reviewerModel: null },
    });
    const result = resolveOpenCodeModel(mockApp(), { taskModel: null, issueBody: null });
    expect(result).toBeNull();
  });

  it("logs a warning and falls through when the task column is malformed", () => {
    const app = mockApp();
    const result = resolveOpenCodeModel(app, {
      taskModel: "no-slash",
      issueBody: null,
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.implementerModel);
    expect(app.log.warn).toHaveBeenCalledOnce();
  });

  it("logs a warning and falls through when the issue-body line is malformed", () => {
    const app = mockApp();
    const result = resolveOpenCodeModel(app, {
      taskModel: null,
      issueBody: "Model: also-no-slash",
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.implementerModel);
    expect(app.log.warn).toHaveBeenCalledOnce();
  });

  it("rejects a model string with embedded whitespace", () => {
    const app = mockApp();
    expect(resolveOpenCodeModel(app, { taskModel: "openrouter/foo bar", issueBody: null })).toBe(
      OPENCODE_SETTINGS.opencode.implementerModel,
    );
  });

  // Regression: MODEL_FORMAT_RE used to require EXACTLY one slash, rejecting
  // this shape and falling through to the install-wide default. Real
  // GET /api/opencode/models catalog entries (openrouter's own routing
  // prefix in front of the underlying provider/model pair) commonly have two
  // — e.g. "openrouter/anthropic/claude-sonnet-4-5" — so the old regex
  // rejected the majority of one real provider's catalog. Caught live
  // (curl against a running install's real catalog) once the settings-tier
  // deepMerge fix made this call site reachable for the first time.
  it("accepts a model string with more than one slash (e.g. a routing-prefixed openrouter id)", () => {
    const app = mockApp();
    expect(resolveOpenCodeModel(app, { taskModel: "openrouter/foo/bar", issueBody: null })).toBe(
      "openrouter/foo/bar",
    );
    expect(app.log.warn).not.toHaveBeenCalled();
  });

  describe("role-based resolution", () => {
    it("uses implementerModel setting when role is implementer", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: null,
        role: "implementer",
      });
      expect(result).toBe("openrouter/minimax-m3");
    });

    it("uses reviewerModel setting when role is reviewer", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: null,
        role: "reviewer",
      });
      expect(result).toBe("anthropic/claude-haiku");
    });

    it("defaults to implementer when role is omitted", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: null,
      });
      expect(result).toBe("openrouter/minimax-m3");
    });

    it("prefers Reviewer-Model: over Model: when role is reviewer", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: "Model: opencode-go/generic\nReviewer-Model: opencode-go/review-specific",
        role: "reviewer",
      });
      expect(result).toBe("opencode-go/review-specific");
    });

    it("falls back to Model: when Reviewer-Model: is absent and role is reviewer", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: "Model: opencode-go/fallback",
        role: "reviewer",
      });
      expect(result).toBe("opencode-go/fallback");
    });

    it("ignores Reviewer-Model: when role is implementer", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: null,
        issueBody: "Reviewer-Model: opencode-go/ignored",
        role: "implementer",
      });
      expect(result).toBe(OPENCODE_SETTINGS.opencode.implementerModel);
    });

    it("taskModel overrides both roles regardless of directive", () => {
      const result = resolveOpenCodeModel(mockApp(), {
        taskModel: "anthropic/claude-opus",
        issueBody: "Model: opencode-go/impl\nReviewer-Model: opencode-go/review",
        role: "reviewer",
      });
      expect(result).toBe("anthropic/claude-opus");
    });
  });
});

describe("resolveOpenCodeSmallModel", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue(OPENCODE_SETTINGS);
  });

  it("returns the task's small_model when set and well-formed", () => {
    const result = resolveOpenCodeSmallModel(mockApp(), {
      taskSmallModel: "opencode-go/cheap",
      issueBody: "SmallModel: opencode-go/ignored",
    });
    expect(result).toBe("opencode-go/cheap");
  });

  it("falls through to the issue-body SmallModel: line when the task column is unset", () => {
    const result = resolveOpenCodeSmallModel(mockApp(), {
      taskSmallModel: null,
      issueBody: "SmallModel: opencode-go/dirt-cheap",
    });
    expect(result).toBe("opencode-go/dirt-cheap");
  });

  it("falls through to the install-wide default when neither task nor issue sets a value", () => {
    const result = resolveOpenCodeSmallModel(mockApp(), {
      taskSmallModel: null,
      issueBody: "No directive here.",
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.defaultSmallModel);
  });

  it("returns null when nothing configures a small_model", () => {
    mockGetStoredSettings.mockReturnValue({
      opencode: { ...OPENCODE_SETTINGS.opencode, defaultSmallModel: null },
    });
    const result = resolveOpenCodeSmallModel(mockApp(), {
      taskSmallModel: null,
      issueBody: null,
    });
    expect(result).toBeNull();
  });

  it("logs a warning and falls through when the task column is malformed", () => {
    const app = mockApp();
    const result = resolveOpenCodeSmallModel(app, {
      taskSmallModel: "no-slash",
      issueBody: null,
    });
    expect(result).toBe(OPENCODE_SETTINGS.opencode.defaultSmallModel);
    expect(app.log.warn).toHaveBeenCalledOnce();
  });
});

describe("resolveClaudeSmallModel", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: null, reviewerModel: null, smallModel: "haiku-default" },
    });
  });

  it("prefers the task row, then the SmallModel: directive, then the install default", () => {
    const app = mockApp();
    expect(
      resolveClaudeSmallModel(app, {
        taskSmallModel: "claude-task-1",
        issueBody: "SmallModel: claude-issue-1",
      }),
    ).toBe("claude-task-1");
    expect(resolveClaudeSmallModel(app, { issueBody: "SmallModel: claude-issue-1" })).toBe(
      "claude-issue-1",
    );
    expect(resolveClaudeSmallModel(app, { issueBody: null })).toBe("haiku-default");
  });

  it("ignores a model ALIAS (it would point ANTHROPIC_DEFAULT_HAIKU_MODEL at itself, #2032)", () => {
    const app = mockApp();
    // A stored alias — what the Settings picker used to offer — is treated as unset.
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: null, reviewerModel: null, smallModel: "haiku" },
    });
    expect(resolveClaudeSmallModel(app, { issueBody: null })).toBeNull();
    expect(app.log.warn).toHaveBeenCalledWith(
      { model: "haiku" },
      expect.stringContaining("model alias"),
    );
    // A task/issue-level alias falls through to the next tier, which here is a full id.
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: null, reviewerModel: null, smallModel: "claude-haiku-5-5" },
    });
    expect(resolveClaudeSmallModel(mockApp(), { taskSmallModel: "Haiku", issueBody: null })).toBe(
      "claude-haiku-5-5",
    );
  });

  it("ignores an alias on the issue-body SmallModel: line and falls through to the install default (#2032)", () => {
    const app = mockApp();
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: null, reviewerModel: null, smallModel: "claude-haiku-5-5" },
    });
    expect(resolveClaudeSmallModel(app, { issueBody: "SmallModel: haiku" })).toBe(
      "claude-haiku-5-5",
    );
    expect(app.log.warn).toHaveBeenCalledWith(
      { model: "haiku" },
      expect.stringContaining("issue body's SmallModel: line is a model alias"),
    );
    // A bare `default`/`best` is an alias too — never reaches the env var.
    for (const alias of ["best", "default"]) {
      expect(resolveClaudeSmallModel(mockApp(), { taskSmallModel: alias, issueBody: null })).toBe(
        "claude-haiku-5-5",
      );
    }
  });

  it("falls through an invalid value and logs it; null when nothing is set", () => {
    const app = mockApp();
    expect(resolveClaudeSmallModel(app, { taskSmallModel: "bad value;", issueBody: null })).toBe(
      "haiku-default",
    );
    expect(app.log.warn).toHaveBeenCalled();
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: null, reviewerModel: null, smallModel: null },
    });
    expect(resolveClaudeSmallModel(mockApp(), { issueBody: null })).toBeNull();
  });
});

describe("resolveCliModel", () => {
  const settings = {
    claudeCode: { defaultModel: "sonnet", reviewerModel: "opus", smallModel: "haiku-default" },
    codex: { defaultModel: null, reviewerModel: null },
    agy: { defaultModel: "gemini-3", reviewerModel: null },
  };
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue(settings);
  });

  it("prefers the task model, then the issue directive, then the install default", () => {
    const app = mockApp();
    expect(
      resolveCliModel(app, "claude-code", { taskModel: "opus", issueBody: "Model: haiku" }),
    ).toBe("opus");
    expect(resolveCliModel(app, "claude-code", { issueBody: "Model: haiku" })).toBe("haiku");
    expect(resolveCliModel(app, "claude-code", { issueBody: null })).toBe("sonnet");
    expect(resolveCliModel(app, "agy", { issueBody: null })).toBe("gemini-3");
  });

  it("returns null when nothing is configured", () => {
    expect(resolveCliModel(mockApp(), "codex", { issueBody: null })).toBeNull();
  });

  it("resolves the reviewer role: Reviewer-Model, Model, reviewerModel, then default", () => {
    const app = mockApp();
    const body = "Model: haiku\nReviewer-Model: fast";
    expect(resolveCliModel(app, "claude-code", { issueBody: body, role: "reviewer" })).toBe("fast");
    expect(
      resolveCliModel(app, "claude-code", { issueBody: "Model: haiku", role: "reviewer" }),
    ).toBe("haiku");
    expect(resolveCliModel(app, "claude-code", { issueBody: null, role: "reviewer" })).toBe("opus");
    // No reviewerModel set: reviewers share the implementer default.
    expect(resolveCliModel(app, "agy", { issueBody: null, role: "reviewer" })).toBe("gemini-3");
    // The implementer role ignores reviewer-only tiers.
    expect(resolveCliModel(app, "claude-code", { issueBody: body })).toBe("haiku");
    expect(resolveCliModel(app, "claude-code", { issueBody: null })).toBe("sonnet");
  });

  it("falls through an invalid value and logs it", () => {
    const app = mockApp();
    const result = resolveCliModel(app, "claude-code", {
      taskModel: "bad model; rm -rf /",
      issueBody: null,
    });
    expect(result).toBe("sonnet");
    expect(app.log.warn).toHaveBeenCalled();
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
// no "next precedence tier" to fall through to (unlike the resolvers above).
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

// Issue #2032. The SAME case set is pinned client-side in
// frontend/src/cliModel.test.ts (the mirror) — change both together.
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

const NO_OVERRIDES = { modelOverride: null, smallModelOverride: null, body: null };

describe("resolveWorkerSpawnModels", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: "sonnet", reviewerModel: null, smallModel: null },
      codex: { defaultModel: null, reviewerModel: null },
      agy: { defaultModel: "gemini-4-hydrogen-medium", reviewerModel: null },
      opencode: { implementerModel: null, reviewerModel: null, defaultSmallModel: null },
    });
  });

  it("gives an agy worker the install default when the task has no override", () => {
    expect(resolveWorkerSpawnModels(mockApp(), "agy", NO_OVERRIDES)).toEqual({
      model: "gemini-4-hydrogen-medium",
      smallModel: undefined,
    });
  });

  it("prefers the task override", () => {
    expect(
      resolveWorkerSpawnModels(mockApp(), "agy", {
        ...NO_OVERRIDES,
        modelOverride: "gemini-4-argon",
      }).model,
    ).toBe("gemini-4-argon");
  });

  it("returns nothing for a command with no model concept", () => {
    expect(resolveWorkerSpawnModels(mockApp(), "bash", NO_OVERRIDES)).toEqual({
      model: undefined,
      smallModel: undefined,
    });
  });
});

describe("resolveWorkerSpawnModels round models (#4165)", () => {
  beforeEach(() => {
    mockGetStoredSettings.mockReset();
    mockGetStoredSettings.mockReturnValue({
      claudeCode: { defaultModel: "opus", reviewerModel: null, smallModel: null },
      opencode: { implementerModel: "a/default", reviewerModel: null, defaultSmallModel: null },
      taskMaster: {
        roundModels: {
          suggestions: { claude: "sonnet", opencode: "a/round" },
          ci: { claude: "$(bad)", opencode: "no-slash" },
        },
      },
    });
  });

  const model = (
    command: string,
    reason?: Parameters<typeof resolveWorkerSpawnModels>[3],
    task: Partial<typeof NO_OVERRIDES> | { modelOverride?: string; body?: string } = {},
  ) => resolveWorkerSpawnModels(mockApp(), command, { ...NO_OVERRIDES, ...task }, reason).model;

  it("uses the round's model for that agent, above the install default", () => {
    expect(model("claude", "suggestions")).toBe("sonnet");
    expect(model("opencode", "suggestions")).toBe("a/round");
  });

  it("keeps the default for a claim, a review round and an unconfigured reason", () => {
    expect(model("claude")).toBe("opus");
    expect(model("claude", "review")).toBe("opus");
    expect(model("claude", "rebase")).toBe("opus");
  });

  it("lets the task's override and the issue's Model: line win", () => {
    expect(model("claude", "suggestions", { modelOverride: "haiku" })).toBe("haiku");
    expect(model("claude", "suggestions", { body: "Model: fable" })).toBe("fable");
    expect(model("opencode", "suggestions", { body: "Model: a/issue" })).toBe("a/issue");
  });

  it("falls through a malformed entry to the default", () => {
    expect(model("claude", "ci")).toBe("opus");
    expect(model("opencode", "ci")).toBe("a/default");
  });

  it("gives a feature build's orchestrator the `feature` entry on every round", () => {
    mockGetStoredSettings().taskMaster.roundModels.feature = { claude: "fable" };
    const feature = { featureMode: true } as { body?: string };
    expect(model("claude", undefined, feature)).toBe("fable");
    expect(model("claude", "suggestions", feature)).toBe("fable");
    expect(model("claude", "suggestions")).toBe("sonnet");
    expect(model("opencode", "suggestions", feature)).toBe("a/round");
  });
});
