import { describe, it, expect } from "vitest";
import {
  deriveSessionStatus,
  type DeriveSessionStatusInput,
  defaultDeriveStatusInfo,
  turnEndedOnApiError,
} from "../../src/services/session-status.js";
import type { BackgroundTask } from "../../src/services/hook-protocol.js";

// Issue #428 — a single outstanding (non-terminal-status) background task,
// for tests that just need "one thing still running", not its specific
// fields.
const ONE_OUTSTANDING_TASK: BackgroundTask[] = [
  { id: "t1", type: "subagent", status: "running", description: "Explore agent" },
];

// A fully-idle baseline — every branch in deriveSessionStatus starts from
// this and overrides only what the test cares about, so each test reads as
// "given this ONE signal, what wins" rather than restating the whole shape
// every time.
const BASE: DeriveSessionStatusInput["info"] = {
  activity: "idle",
  attention: false,
  attentionKind: null,
  permissionState: "idle",
  planState: "idle",
  gateState: "idle",
  gatePrompt: null,
  promoteState: "idle",
  promoteSummary: null,
  questionState: "idle",
  questionHeader: null,
  elicitationState: "idle",
  elicitationServer: null,
  errorState: "idle",
  errorDetail: null,
  endedReason: null,
  exitCode: null,
  toolInFlight: null,
  compactState: "idle",
  subagentCount: 0,
  lastTurnEndedAt: null,
  outstandingBackgroundTasks: [],
};

function derive(
  overrides: Partial<DeriveSessionStatusInput["info"]> = {},
  dbStatus: "active" | "killed" | "exited" = "active",
) {
  return deriveSessionStatus({ dbStatus, info: { ...BASE, ...overrides } });
}

describe("deriveSessionStatus", () => {
  describe("a tool call in flight (#4197)", () => {
    const running = { tool: "Bash", summary: "make test", startedAt: 1_000 };
    const at = (seconds: number, overrides: Partial<DeriveSessionStatusInput["info"]> = {}) =>
      deriveSessionStatus({
        dbStatus: "active",
        now: 1_000 + seconds * 1000,
        info: { ...BASE, toolInFlight: running, ...overrides },
      });
    const silence = { attention: true, attentionKind: "silence" as const };

    it("outranks a confirmed silence, with the elapsed time as detail", () => {
      expect(at(493, silence)).toMatchObject({ status: "working", detail: "running Bash, 8m" });
      expect(at(42)).toMatchObject({ status: "working", detail: "running Bash, 42s" });
    });

    it("keeps the elapsed time when the tool name is long", () => {
      const tool = "mcp__some_very_long_server_name__and_an_even_longer_tool_name";
      const result = at(120, { toolInFlight: { ...running, tool } });
      expect(result.detail).toMatch(/, 2m$/);
    });

    it("loses to the hook-confirmed states and to other attention signals", () => {
      expect(at(60, { permissionState: "pending" }).status).toBe("awaiting_permission");
      expect(at(60, { errorState: "api_error" }).status).toBe("api_error");
      expect(at(60, { errorState: "tool_failure" }).status).toBe("tool_failure");
      expect(at(60, { attention: true, attentionKind: "hookNotification" }).status).toBe(
        "needs_input",
      );
    });
  });

  it("returns idle/dormant for a freshly-created, fully-quiet session", () => {
    expect(derive()).toEqual({
      status: "idle",
      severity: "dormant",
      detail: null,
      attentionRequired: false,
    });
  });

  it("returns working/busy when activity is working and nothing else applies", () => {
    expect(derive({ activity: "working" })).toEqual({
      status: "working",
      severity: "busy",
      detail: null,
      attentionRequired: false,
    });
  });

  // Issue #1727 / roadmap 8.13 — the SUSPENDED status: the host did not
  // answer. It exists so that "the host is asleep" never renders as "the
  // work is gone", and so it never renders as "idle" either (which is what
  // the idle/no-signal defaults would say).
  describe("the host did not answer (issue #1727)", () => {
    it("reports suspended/dormant for a session whose host is unreachable", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        info: BASE,
      });
      expect(derived).toEqual({
        status: "suspended",
        severity: "dormant",
        detail: "host unreachable — may still be running",
        attentionRequired: false,
      });
    });

    it("says the host rejected the request, not that it is unreachable, when it answered with an error (issue #2010)", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        hostRefusedStatus: 429,
        info: BASE,
      });
      // Same status and severity — nothing about the session was observed —
      // but a host that is up and refusing must not be called unreachable.
      expect(derived).toEqual({
        status: "suspended",
        severity: "dormant",
        detail: "host rejected the request (HTTP 429)",
        attentionRequired: false,
      });
    });

    it("says the host is busy, not that it is unreachable, when the channel cap was reached", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        hostBusy: true,
        info: BASE,
      });
      expect(derived).toEqual({
        status: "suspended",
        severity: "dormant",
        detail: "host busy — may still be running",
        attentionRequired: false,
      });
    });

    it("ignores a refused status on a reachable host", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostRefusedStatus: 429,
        info: BASE,
      });
      expect(derived.status).not.toBe("suspended");
    });

    it("is NOT 'exited' — the work may still be running on that machine", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        info: BASE,
      });
      expect(derived.status).not.toBe("exited");
      // "dormant", not "gone" — "gone" is what the board's exited column
      // means, and the session is emphatically not gone.
      expect(derived.severity).not.toBe("gone");
    });

    it("is not an attention state — a sleeping laptop is not an event", () => {
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        info: BASE,
      });
      expect(derived.attentionRequired).toBe(false);
    });

    it("does not outrank the agent-activity axis' own 'blocked' states", () => {
      // With an unreachable host NOTHING was observed, so the derivation
      // reports suspended rather than guessing at an activity state. What it
      // must NOT do is report 'exited' — that is the collapse this status
      // exists to prevent.
      const derived = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: false,
        info: { ...BASE, permissionState: "pending" },
      });
      expect(derived.status).toBe("suspended");
    });

    it("does not override a session that was killed or exited BEFORE the host went quiet", () => {
      // The liveness axis wins: a session that is already over is over,
      // whatever happened to its host afterwards.
      for (const dbStatus of ["killed", "exited"] as const) {
        const derived = deriveSessionStatus({
          dbStatus,
          hostReachable: false,
          info: BASE,
        });
        expect(derived.status).toBe("exited");
        expect(derived.severity).toBe("gone");
      }
    });

    it("changes nothing when the field is absent — the reconciler's call sites keep today's behaviour", () => {
      const withField = deriveSessionStatus({
        dbStatus: "active",
        hostReachable: true,
        info: BASE,
      });
      const withoutField = deriveSessionStatus({ dbStatus: "active", info: BASE });
      expect(withoutField).toEqual(withField);
      expect(withoutField.status).toBe("idle");
    });
  });

  describe("liveness axis", () => {
    it("reports exited/gone for a DB-killed session regardless of live activity", () => {
      expect(derive({ activity: "working", permissionState: "pending" }, "killed")).toEqual({
        status: "exited",
        severity: "gone",
        detail: null,
        attentionRequired: false,
      });
    });

    it("reports exited/gone for a DB-exited session, with endedReason as detail", () => {
      expect(derive({ endedReason: "process crashed" }, "exited")).toMatchObject({
        status: "exited",
        severity: "gone",
        detail: "process crashed",
      });
    });

    it("falls back to an exit-code detail string when endedReason is absent", () => {
      expect(derive({ exitCode: 1 }, "exited")).toMatchObject({
        status: "exited",
        detail: "exit code 1",
      });
    });

    it("combines endedReason and exitCode when both are present, rather than dropping one (Hermes review, PR #316)", () => {
      expect(derive({ endedReason: "process crashed", exitCode: 1 }, "exited")).toMatchObject({
        status: "exited",
        detail: "process crashed (exit code 1)",
      });
    });

    it("unifies killed and exited into the same status (fixes the prior Sidebar/kanban inconsistency)", () => {
      expect(derive({}, "killed").status).toBe("exited");
      expect(derive({}, "exited").status).toBe("exited");
    });

    it("does NOT treat a merely-not-yet-reattached session (dbStatus active, no live signal) as exited", () => {
      // This is the ordinary post-restart/pre-reattach case — see the
      // function's own doc comment for why collapsing it into "exited"
      // would flash every session on the board as gone on every restart.
      expect(derive({}, "active").status).toBe("idle");
    });
  });

  describe("agent-activity axis precedence — each case's signal wins over every case below it", () => {
    // Reordered (fix: transient status clearing): every awaiting_* now
    // outranks both error states, since none of the awaiting_* states have
    // an automatic release path the way tool_failure does (see its own
    // gating test below) — a live blocking prompt must never be hidden
    // behind a possibly-stale error.
    it("a pending permission request outranks api_error", () => {
      expect(
        derive({ errorState: "api_error", errorDetail: "rate_limit", permissionState: "pending" }),
      ).toMatchObject({
        status: "awaiting_permission",
        severity: "blocked",
      });
    });

    it("a pending plan outranks tool_failure", () => {
      expect(
        derive({ errorState: "tool_failure", errorDetail: "Bash", planState: "pending" }),
      ).toMatchObject({
        status: "awaiting_plan",
        severity: "blocked",
      });
    });

    it("api_error outranks tool_failure", () => {
      expect(
        derive({ errorState: "api_error", errorDetail: "overloaded" }, "active"),
      ).toMatchObject({
        status: "api_error",
        severity: "failed",
        detail: "overloaded",
      });
    });

    it("api_error outranks a finished latch", () => {
      expect(
        derive({ errorState: "api_error", errorDetail: "overloaded", lastTurnEndedAt: 123 }),
      ).toMatchObject({
        status: "api_error",
        severity: "failed",
      });
    });

    it("tool_failure surfaces once the agent has stalled (activity idle)", () => {
      expect(
        derive({ errorState: "tool_failure", errorDetail: "Bash", activity: "idle" }),
      ).toMatchObject({
        status: "tool_failure",
        severity: "failed",
        detail: "Bash",
      });
    });

    it("tool_failure stays hidden behind `working` while the agent is still going", () => {
      expect(
        derive({ errorState: "tool_failure", errorDetail: "Bash", activity: "working" }),
      ).toMatchObject({
        status: "working",
        severity: "busy",
      });
    });

    it("tool_failure outranks finished/needs_input once the agent has stalled", () => {
      expect(
        derive({ errorState: "tool_failure", errorDetail: "Bash", lastTurnEndedAt: 123 }),
      ).toMatchObject({
        status: "tool_failure",
      });
    });

    it("truncates a long detail string rather than letting it overflow the UI", () => {
      const longDetail = `Bash: ${"x".repeat(100)}`;
      const result = derive({ errorState: "api_error", errorDetail: longDetail });
      expect(result.detail).toHaveLength(49); // 48 chars + ellipsis
      expect(result.detail?.endsWith("…")).toBe(true);
    });

    it("leaves a short detail string untouched", () => {
      expect(derive({ errorState: "api_error", errorDetail: "rate_limit" }).detail).toBe(
        "rate_limit",
      );
    });

    // Issue #1227 — awaiting_review_gate/awaiting_promote get a longer cap
    // (200 chars, matching forwarder-core.mjs's own GATE_PROMPT_MAX_CHARS)
    // than every other status's 48, since gatePrompt/promoteSummary are
    // meant to be read in full by a surface with room (Sidebar.tsx,
    // TaskDetail.tsx) rather than stumped to the glanceable-badge length.
    it("awaiting_review_gate keeps a gatePrompt beyond the default 48-char cap", () => {
      const longPrompt = "x".repeat(150);
      expect(derive({ gateState: "waiting", gatePrompt: longPrompt }).detail).toBe(longPrompt);
    });

    it("awaiting_promote keeps a promoteSummary beyond the default 48-char cap", () => {
      const longSummary = "x".repeat(150);
      expect(derive({ promoteState: "pending", promoteSummary: longSummary }).detail).toBe(
        longSummary,
      );
    });

    it("still truncates a gatePrompt beyond even the 200-char long cap", () => {
      const longPrompt = "x".repeat(250);
      const result = derive({ gateState: "waiting", gatePrompt: longPrompt });
      expect(result.detail).toHaveLength(201); // 200 chars + ellipsis
      expect(result.detail?.endsWith("…")).toBe(true);
    });

    it("awaiting_question stays on the default 48-char cap, not the long one", () => {
      const longHeader = `Which env? ${"x".repeat(60)}`;
      const result = derive({ questionState: "pending", questionHeader: longHeader });
      expect(result.detail).toHaveLength(49); // 48 chars + ellipsis
    });

    // Hermes review, PR #1285 — a free-form gatePrompt/promoteSummary can be
    // multi-line; collapse embedded whitespace before surfacing so it reads
    // as one glanceable line regardless of the consuming surface's own
    // white-space CSS (TaskDetail.tsx's attention banner is white-space:
    // normal and would otherwise render a real line break per \n).
    it("collapses embedded newlines/whitespace in a gatePrompt to single spaces", () => {
      const result = derive({
        gateState: "waiting",
        gatePrompt: "Approve this?\n\n  Run `rm -rf build/`  \nY/n",
      });
      expect(result.detail).toBe("Approve this? Run `rm -rf build/` Y/n");
    });

    it("trims leading/trailing whitespace from a gatePrompt", () => {
      const result = derive({ gateState: "waiting", gatePrompt: "  padded  " });
      expect(result.detail).toBe("padded");
    });

    // Hermes review, PR #1285 — a plain `.slice(0, max)` on UTF-16 code
    // units can land mid-surrogate-pair for an emoji/non-BMP character,
    // rendering U+FFFD; truncating by code point avoids that.
    it("truncates a gatePrompt at a code point boundary, not mid-surrogate-pair", () => {
      // 199 ASCII chars + one 2-code-unit emoji lands the emoji exactly on
      // the 200-char boundary if truncation counted UTF-16 units.
      const longPrompt = `${"x".repeat(199)}😀${"y".repeat(50)}`;
      const result = derive({ gateState: "waiting", gatePrompt: longPrompt });
      expect(result.detail).toBe(`${"x".repeat(199)}😀…`);
      expect(result.detail).not.toContain("�");
    });

    it("awaiting_permission outranks a pending plan", () => {
      expect(derive({ permissionState: "pending", planState: "pending" }).status).toBe(
        "awaiting_permission",
      );
    });

    it("awaiting_plan outranks a waiting review gate", () => {
      expect(derive({ planState: "pending", gateState: "waiting" }).status).toBe("awaiting_plan");
    });

    it("awaiting_review_gate outranks a pending promote request", () => {
      expect(derive({ gateState: "waiting", promoteState: "pending" }).status).toBe(
        "awaiting_review_gate",
      );
    });

    it("awaiting_promote outranks a pending question", () => {
      expect(derive({ promoteState: "pending", questionState: "pending" }).status).toBe(
        "awaiting_promote",
      );
    });

    it("awaiting_question outranks a pending elicitation", () => {
      expect(derive({ questionState: "pending", elicitationState: "pending" }).status).toBe(
        "awaiting_question",
      );
    });

    it("awaiting_question maps questionState:pending to status", () => {
      expect(derive({ questionState: "pending" }).status).toBe("awaiting_question");
    });

    it("awaiting_elicitation outranks a finished latch", () => {
      expect(derive({ elicitationState: "pending", lastTurnEndedAt: 123 }).status).toBe(
        "awaiting_elicitation",
      );
    });

    it("finished outranks byte-heuristic attention", () => {
      expect(derive({ lastTurnEndedAt: 123, attention: true, attentionKind: "bell" }).status).toBe(
        "finished",
      );
    });

    it("needs_input outranks compacting", () => {
      expect(
        derive({ attention: true, attentionKind: "silence", compactState: "compacting" }).status,
      ).toBe("needs_input");
    });

    it("needs_input carries the raw attentionKind as detail", () => {
      expect(derive({ attention: true, attentionKind: "titleIdle" })).toMatchObject({
        status: "needs_input",
        severity: "waiting",
        detail: "titleIdle",
      });
    });

    it("compacting outranks a running subagent", () => {
      expect(derive({ compactState: "compacting", subagentCount: 2 }).status).toBe("compacting");
    });

    it("subagent outranks plain working, with the count as detail", () => {
      expect(derive({ subagentCount: 3, activity: "working" })).toMatchObject({
        status: "subagent",
        severity: "busy",
        detail: "3 running",
      });
    });

    // Issue #428 — a Stop hook fired (lastTurnEndedAt latched) but backend-
    // reported backgroundTasks are still outstanding: `background`, not
    // `finished` — this is the core bug the fix addresses.
    it("background outranks finished and a silence, but no other attention signal", () => {
      const waiting = { lastTurnEndedAt: 123, outstandingBackgroundTasks: ONE_OUTSTANDING_TASK };
      const background = { status: "background", severity: "busy", detail: "1 task" };
      expect(derive(waiting)).toMatchObject(background);
      expect(derive({ ...waiting, attention: true, attentionKind: "silence" })).toMatchObject(
        background,
      );
      expect(derive({ ...waiting, attention: true, attentionKind: "bell" }).status).toBe(
        "needs_input",
      );
    });

    it("finished wins once outstandingBackgroundTasks drains to empty", () => {
      expect(derive({ lastTurnEndedAt: 123, outstandingBackgroundTasks: [] }).status).toBe(
        "finished",
      );
    });

    it("subagent outranks background", () => {
      expect(
        derive({ subagentCount: 1, outstandingBackgroundTasks: ONE_OUTSTANDING_TASK }).status,
      ).toBe("subagent");
    });

    it("background pluralizes the detail count", () => {
      const twoTasks: BackgroundTask[] = [
        { id: "t1", type: "shell", status: "running", description: "tail logs" },
        { id: "t2", type: "subagent", status: "running", description: "Explore agent" },
      ];
      expect(derive({ outstandingBackgroundTasks: twoTasks })).toMatchObject({
        status: "background",
        detail: "2 tasks",
      });
    });
  });

  describe("severity -> attentionRequired mapping", () => {
    it.each([
      ["exited", "gone", false],
      ["api_error", "failed", true],
      ["tool_failure", "failed", true],
      ["awaiting_permission", "blocked", true],
      ["awaiting_plan", "blocked", true],
      ["awaiting_review_gate", "blocked", true],
      ["awaiting_promote", "blocked", true],
      ["awaiting_question", "blocked", true],
      ["awaiting_elicitation", "blocked", true],
      ["finished", "done", true],
      ["needs_input", "waiting", true],
      ["compacting", "busy", false],
      ["subagent", "busy", false],
      ["background", "busy", false],
      ["working", "busy", false],
      ["idle", "dormant", false],
    ] as const)("%s (%s severity) has attentionRequired=%s", (_status, _severity, expected) => {
      // Cross-check every status reachable from BASE with a single
      // targeted override, rather than re-deriving the table by hand —
      // this is the same "exercise every declared member" posture
      // attention-detect.test.ts uses for its own signal-kind tables.
      // Issue #1227 — the four awaiting_* entries with a real detail source
      // (gatePrompt/promoteSummary/questionHeader/elicitationServer) set it
      // here too, so this sweep exercises the detail path rather than
      // silently deriving from BASE's all-null defaults.
      const overridesByStatus: Record<string, Partial<DeriveSessionStatusInput["info"]>> = {
        exited: {},
        api_error: { errorState: "api_error" },
        tool_failure: { errorState: "tool_failure" },
        awaiting_permission: { permissionState: "pending" },
        awaiting_plan: { planState: "pending" },
        awaiting_review_gate: { gateState: "waiting", gatePrompt: "Approve this?" },
        awaiting_promote: { promoteState: "pending", promoteSummary: "Ready to promote" },
        awaiting_question: { questionState: "pending", questionHeader: "Which env?" },
        awaiting_elicitation: { elicitationState: "pending", elicitationServer: "some-mcp" },
        finished: { lastTurnEndedAt: 123 },
        needs_input: { attention: true, attentionKind: "bell" },
        compacting: { compactState: "compacting" },
        subagent: { subagentCount: 1 },
        background: { outstandingBackgroundTasks: ONE_OUTSTANDING_TASK },
        working: { activity: "working" },
        idle: {},
      };
      const detailByStatus: Partial<Record<string, string>> = {
        awaiting_review_gate: "Approve this?",
        awaiting_promote: "Ready to promote",
        awaiting_question: "Which env?",
        awaiting_elicitation: "some-mcp",
      };
      const dbStatus = _status === "exited" ? "exited" : "active";
      const result = derive(overridesByStatus[_status], dbStatus);
      expect(result.status).toBe(_status);
      expect(result.attentionRequired).toBe(expected);
      if (_status in detailByStatus) {
        expect(result.detail).toBe(detailByStatus[_status]);
      }
    });
  });
});

describe("deriveSessionStatus — rate_limited (#4198)", () => {
  const derive = (patch: Record<string, unknown>) =>
    deriveSessionStatus({
      dbStatus: "active",
      info: { ...defaultDeriveStatusInfo(null), errorState: "api_error", ...patch },
    });

  it("reports a usage limit as rate_limited / waiting, not a failure", () => {
    expect(derive({ errorDetail: "rate_limit" })).toMatchObject({
      status: "rate_limited",
      severity: "waiting",
      detail: "rate_limit",
      attentionRequired: true,
    });
  });

  it("keeps every other API error as api_error / failed", () => {
    expect(derive({ errorDetail: "overloaded" })).toMatchObject({
      status: "api_error",
      severity: "failed",
    });
  });

  it("is still outranked by a pending permission request", () => {
    expect(derive({ errorDetail: "rate_limit", permissionState: "pending" }).status).toBe(
      "awaiting_permission",
    );
  });

  it("counts as a turn that ended on an API error", () => {
    expect(turnEndedOnApiError("rate_limited")).toBe(true);
    expect(turnEndedOnApiError("api_error")).toBe(true);
    expect(turnEndedOnApiError("finished")).toBe(false);
  });
});
