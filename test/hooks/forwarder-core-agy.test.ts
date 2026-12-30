import { describe, it, expect } from "vitest";
import { mapAgyEvent } from "./helpers/forwarder-mappers.js";

// agy's hook mapper (mapAgyEvent).
//
// Split out of forwarder-core.test.ts (#3704), which keeps the stdin parser,
// the message builder, the reply formatters and the adapters' emits-parity
// check; the mappers' inferred-type casts are in helpers/forwarder-mappers.ts.

describe("mapAgyEvent (issue #253)", () => {
  it.each(["SessionStart", "Stop"])(
    "puts agent_session from conversationId before %s's own messages (#4157)",
    (event) => {
      const own = [mapAgyEvent(event, {})].flat();
      expect(mapAgyEvent(event, { conversationId: "c1" })).toEqual([
        { kind: "agent_session", sessionId: "c1" },
        ...own,
      ]);
      expect(mapAgyEvent(event, { conversationId: 7 })).toEqual(mapAgyEvent(event, {}));
    },
  );

  // fullyIdle is verified live against the installed agy binary (agy
  // 1.1.15) — a real Stop payload on this host carried `"fullyIdle": true`
  // with exactly this key/casing, matching agy's own bundled
  // docs/hooks.md. See the Stop case's own doc comment in
  // forwarder-core.mjs for the full incident this fixes (Task Master trial
  // 220921 / PR #743).
  it("maps Stop with no fullyIdle field to progress:done with an EMPTY backgroundTasks (older agy build, unchanged finished-ness)", () => {
    expect(mapAgyEvent("Stop", {})).toEqual([
      { kind: "progress", phase: "done", backgroundTasks: [] },
    ]);
  });

  it("maps Stop with fullyIdle: true to progress:done with an EMPTY backgroundTasks", () => {
    expect(mapAgyEvent("Stop", { fullyIdle: true })).toEqual([
      { kind: "progress", phase: "done", backgroundTasks: [] },
    ]);
  });

  it("maps Stop with fullyIdle: false to progress:done with ONE synthesized outstanding entry — must not read as finished", () => {
    expect(mapAgyEvent("Stop", { fullyIdle: false })).toEqual([
      {
        kind: "progress",
        phase: "done",
        backgroundTasks: [
          {
            id: "agy-background",
            type: "background",
            status: "running",
            description: "agy reported outstanding background tasks",
          },
        ],
      },
    ]);
  });

  it("a fullyIdle: false Stop followed by a fullyIdle: true Stop clears back to an empty backgroundTasks", () => {
    // A Stop always maps to at least one event; `?? []` only covers the
    // mapper's inferred "or null" (the kind is a literal here).
    const busy = mapAgyEvent("Stop", { fullyIdle: false }) ?? [];
    const idleAgain = mapAgyEvent("Stop", { fullyIdle: true }) ?? [];

    expect(busy[0].backgroundTasks).toHaveLength(1);
    // Explicit [], not an omitted field — hook-handlers.ts's "absent ≠
    // cleared" rule means only an EXPLICIT empty array actually clears a
    // previously-latched outstanding set.
    expect(idleAgain[0].backgroundTasks).toEqual([]);
  });

  // Issue #1356 — agy has no `error_type` enum of its own the way Claude
  // Code does; mapAgyEvent's Stop case matches its own `error` string
  // against agy's real, observed quota wording to set `errorType:
  // "rate_limit"`, letting isRateLimitGraceActive (task-rate-limit-grace.ts)
  // recognize it exactly the way it already does for Claude Code's own
  // rate_limit error_type. This ONLY covers the case where agy's Stop
  // mapping fires at all (terminationReason === "error") — the actual
  // incident that motivated #1356 was agy blocking on a NEEDS INPUT
  // prompt with NO Stop hook firing, tracked separately in #1363.
  describe("Stop with terminationReason: error (issue #1356)", () => {
    it("classifies agy's real RESOURCE_EXHAUSTED quota wording as errorType: rate_limit", () => {
      const result = mapAgyEvent("Stop", {
        terminationReason: "error",
        error:
          "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54m44s.",
        fullyIdle: true,
      });
      expect(result).toEqual([
        { kind: "progress", phase: "done", backgroundTasks: [], terminatedByError: true },
        {
          kind: "stop_failure",
          error:
            "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54m44s.",
          terminationReason: "error",
          fullyIdle: true,
          errorType: "rate_limit",
        },
      ]);
    });

    // Self-review finding — a looser "quota"/"limit" wording match risked
    // misclassifying an unrelated agy error (a disk/storage quota, some
    // other resource-exhaustion condition) as recoverable. Only the exact,
    // confirmed gRPC status token is matched.
    it("does NOT classify a generic quota-sounding message that lacks the exact RESOURCE_EXHAUSTED token", () => {
      const result =
        mapAgyEvent("Stop", {
          terminationReason: "error",
          error: "quota reached for this project",
        }) ?? [];
      expect(result[1]).not.toHaveProperty("errorType");
    });

    it("does NOT set errorType on an unrelated error — must not misclassify a normal failure as recoverable", () => {
      const result = mapAgyEvent("Stop", { terminationReason: "error", error: "boom" }) ?? [];
      expect(result).toEqual([
        { kind: "progress", phase: "done", backgroundTasks: [], terminatedByError: true },
        { kind: "stop_failure", error: "boom", terminationReason: "error", fullyIdle: false },
      ]);
      expect(result[1]).not.toHaveProperty("errorType");
    });

    // The real NEEDS INPUT incident (#1363) never reaches this code at
    // all — agy never calls Stop with any payload in that case. This just
    // confirms the existing "clean stop, no stop_failure" behavior for a
    // non-"error" terminationReason is unaffected by this change; it does
    // NOT model that incident.
    it("still emits no stop_failure at all when terminationReason isn't 'error'", () => {
      expect(mapAgyEvent("Stop", { fullyIdle: true })).toEqual([
        { kind: "progress", phase: "done", backgroundTasks: [] },
      ]);
    });

    it("feeds isRateLimitGraceActive end-to-end: the resulting errorType makes it return true", async () => {
      const { isRateLimitGraceActive } =
        await import("../../src/services/task-rate-limit-grace.js");
      const [, stopFailure] =
        mapAgyEvent("Stop", {
          terminationReason: "error",
          error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
        }) ?? [];
      // Mirrors hook-handlers.ts's own stop_failure handler exactly:
      // `ctx.errorDetail = sf.errorType ?? sf.errorDetails ?? null` — the
      // one real derivation this fix has to land on, not a hand-rolled
      // approximation of it.
      const errorDetail = stopFailure.errorType ?? stopFailure.errorDetails ?? null;
      expect(
        isRateLimitGraceActive(
          { errorState: "api_error", errorDetail },
          { lastRateLimitAt: new Date() },
          { graceMinutes: 5, hasCommitsPastBase: false },
        ),
      ).toBe(true);
    });
  });

  it("returns null for PostToolUse when payload lacks toolCall info", () => {
    expect(mapAgyEvent("PostToolUse", {})).toBeNull();
  });

  // Issue #264 rescope — agy has no PermissionRequest-equivalent hook, so
  // its PreToolUse/run_command is purely observational now: worktree/branch
  // detection only, never a review_gate.
  it("maps PreToolUse with run_command and git worktree add to git_branch + cwd_changed", () => {
    const result = mapAgyEvent("PreToolUse", {
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "git worktree add -b feat/wt-1 /tmp/wt-1 main",
          Cwd: "/workspace/project",
        },
      },
    });
    expect(result).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
      { kind: "git_branch", branch: "feat/wt-1", worktree: "/tmp/wt-1" },
    ]);
  });

  it("maps PreToolUse with a plain git checkout run_command to git_branch (no worktree) + cwd_changed", () => {
    const result = mapAgyEvent("PreToolUse", {
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "git checkout feat/bar",
          Cwd: "/workspace/project",
        },
      },
    });
    expect(result).toEqual([
      { kind: "cwd_changed", cwd: "/workspace/project" },
      { kind: "git_branch", branch: "feat/bar" },
    ]);
  });

  it("maps PreToolUse with non-worktree run_command to just cwd_changed", () => {
    const result = mapAgyEvent("PreToolUse", {
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "npm test",
          Cwd: "/workspace/project/src",
        },
      },
    });
    expect(result).toEqual([{ kind: "cwd_changed", cwd: "/workspace/project/src" }]);
  });

  it("returns null for PreToolUse when the tool is not run_command", () => {
    expect(
      mapAgyEvent("PreToolUse", {
        toolCall: { name: "view_file", args: { AbsolutePath: "/repo/a.ts" } },
      }),
    ).toBeNull();
  });

  it("returns null for an unrecognized kind", () => {
    expect(mapAgyEvent("PreInvocation", {})).toBeNull();
  });

  describe("SessionStart (issue #321)", () => {
    it("maps SessionStart to a session_start message", () => {
      expect(mapAgyEvent("SessionStart", {})).toEqual({ kind: "session_start" });
    });

    it("carries source through when present", () => {
      expect(mapAgyEvent("SessionStart", { source: "startup" })).toEqual({
        kind: "session_start",
        source: "startup",
      });
    });
  });

  it("returns null for SessionEnd — a registered SessionEnd hook never fires (issue #461)", () => {
    expect(mapAgyEvent("SessionEnd", { reason: "clear" })).toBeNull();
  });
});
