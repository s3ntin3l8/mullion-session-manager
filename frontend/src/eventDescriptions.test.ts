import { describe, it, expect } from "vitest";
import {
  KIND_LABELS,
  describeEvent,
  latestFileContext,
  latestTitleContext,
  notifyKind,
  notifyLabel,
  notifySeverity,
  sessionContextMap,
  sessionNeedsYou,
  sessionUnreadCount,
} from "./eventDescriptions.js";
import type { NotificationEvent } from "./api/index.js";

function makeEvent(overrides: Partial<NotificationEvent>): NotificationEvent {
  return {
    seq: 1,
    sessionId: 1,
    kind: "attention",
    ts: Date.now(),
    payload: {},
    ...overrides,
  };
}

describe("eventDescriptions (Phase 2, issue #176)", () => {
  describe("describeEvent — hookNotification signal", () => {
    it("shows title and body when both present", () => {
      const event = makeEvent({
        kind: "attention",
        payload: {
          attention: true,
          signal: "hookNotification",
          title: "Build done",
          body: "0 errors",
        },
      });
      expect(describeEvent(event)).toEqual({ text: "Build done — 0 errors", attention: true });
    });

    it("falls back to title alone when body is missing", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification", title: "Build done" },
      });
      expect(describeEvent(event)).toEqual({ text: "Build done", attention: true });
    });

    it("falls back to a generic message when neither is present", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Sent a notification",
        attention: true,
        generic: true,
      });
    });

    it("falls back to a generic message for an empty-string title, not blank text", () => {
      // Regression test: `title ?? fallback` would NOT fall back here since
      // "" is non-null/non-undefined — only `title || fallback` catches it.
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification", title: "" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Sent a notification",
        attention: true,
        generic: true,
      });
    });

    it("shows the body when title is an empty string but body is present (code review, issue #903)", () => {
      // hook-protocol.ts's validateNotification accepts an empty-string
      // title alongside a real body — a body-only message is real content,
      // same as title-only, and must NOT be marked `generic: true` (which
      // would let sessionContextMap substitute unrelated session context
      // over the top of it).
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification", title: "", body: "Deploy failed" },
      });
      expect(describeEvent(event)).toEqual({ text: "Deploy failed", attention: true });
    });
  });

  // Fix: sticky needs_input — stop_failure/tool_failure now raise apiError/
  // toolFailure instead of hookNotification (src/services/hook-handlers.ts),
  // so these need their own cases or the feed silently regresses to a bare
  // "Needs input" via the default branch. Same formatting/fallback rules as
  // hookNotification above.
  describe.each(["toolFailure", "apiError"] as const)("describeEvent — %s signal", (signal) => {
    it("shows title and body when both present", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal, title: "Tool failed: Bash", body: "Exit code 2" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Tool failed: Bash — Exit code 2",
        attention: true,
      });
    });

    it("falls back to title alone when body is missing", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal, title: "API Error" },
      });
      expect(describeEvent(event)).toEqual({ text: "API Error", attention: true });
    });

    it("falls back to a generic 'Needs input' message when neither is present", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal },
      });
      expect(describeEvent(event)).toEqual({ text: "Needs input", attention: true });
    });
  });

  describe("describeEvent — reviewGate signal (the attention-flip half)", () => {
    it("shows the prompt when present", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "reviewGate", prompt: "Run rm -rf?" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Waiting for review: Run rm -rf?",
        attention: true,
      });
    });

    it("falls back to a generic message with no prompt", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "reviewGate" },
      });
      expect(describeEvent(event)).toEqual({ text: "Waiting for review", attention: true });
    });
  });

  describe("describeEvent — agentIdle/promoteRequest/permissionRequest/planReady/elicitation signals (issue: extend surfaced session statuses)", () => {
    // These four attention signal kinds existed since PR #300/#301 but had
    // no dedicated case in this switch, so they all fell through to the
    // generic "Needs input" default — this locks in the specific text each
    // one now gets instead.
    it("describes agentIdle as Finished", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "agentIdle" },
      });
      expect(describeEvent(event)).toEqual({ text: "Finished", attention: true, generic: true });
    });

    it("describes promoteRequest with its summary", () => {
      const event = makeEvent({
        kind: "attention",
        payload: {
          attention: true,
          signal: "promoteRequest",
          summary: "start work on the bug fix",
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Requested worktree promotion: start work on the bug fix",
        attention: true,
      });
    });

    it("describes promoteRequest with no summary generically", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "promoteRequest" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Requested worktree promotion",
        attention: true,
      });
    });

    it("describes permissionRequest with its summary", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "permissionRequest", summary: "Bash: npm install" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Needs permission: Bash: npm install",
        attention: true,
      });
    });

    it("describes planReady with its summary", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "planReady", summary: "Refactor the auth module" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Plan ready: Refactor the auth module",
        attention: true,
      });
    });

    it("describes planReady with no summary generically", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "planReady" },
      });
      expect(describeEvent(event)).toEqual({ text: "Plan ready for review", attention: true });
    });

    it("describes elicitation with its server", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "elicitation", server: "my-mcp-server" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Needs input (MCP: my-mcp-server)",
        attention: true,
      });
    });

    it("describes elicitation with no server generically", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "elicitation" },
      });
      expect(describeEvent(event)).toEqual({ text: "Needs input (MCP)", attention: true });
    });

    // Making notifications relevant/scannable — this case was simply
    // missing from the `attention` signal switch (only the `question` KIND
    // had one); an opencode question.asked hook raises this signal, and it
    // fell through to the generic "Needs input" default before this fix.
    it("describes an attention/question signal with its header", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "question", header: "Which approach?" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Needs answer: Which approach?",
        attention: true,
      });
    });

    it("describes an attention/question signal with no header generically", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "question" },
      });
      expect(describeEvent(event)).toEqual({ text: "Needs answer", attention: true });
    });
  });

  describe("describeEvent — promote_request kind (issue: extend surfaced session statuses)", () => {
    it("was missing entirely before — now describes with its summary", () => {
      const event = makeEvent({
        kind: "promote_request",
        payload: { summary: "start work on the bug fix", suggestedBaseRef: "main" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Requested worktree promotion: start work on the bug fix",
        attention: true,
      });
    });
  });

  describe("describeEvent — elicitation kind (issue: extend surfaced session statuses)", () => {
    it("describes state started as attention-worthy", () => {
      const event = makeEvent({
        kind: "elicitation",
        payload: { state: "started", server: "my-mcp-server" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Needs input (MCP: my-mcp-server)",
        attention: true,
      });
    });

    it("describes state finished as resolved, not attention-worthy", () => {
      const event = makeEvent({ kind: "elicitation", payload: { state: "finished" } });
      expect(describeEvent(event)).toEqual({ text: "MCP input resolved", attention: false });
    });
  });

  describe("describeEvent — status_change progress phase", () => {
    it("quotes the startup prompt in the worker activity note", () => {
      const note = "Worker has not started a turn.\nTrust these hooks?";
      expect(
        describeEvent(
          makeEvent({ kind: "status_change", payload: { reason: "worker-not-started", note } }),
        ),
      ).toEqual({ text: note, attention: true });
    });
    it("names the setting an agent changed", () => {
      const payload = { reason: "settings_changed", key: "theme" };
      expect(describeEvent(makeEvent({ kind: "status_change", payload }))).toEqual({
        text: "Setting changed: theme",
        attention: false,
      });
    });
    it("describes a hook progress phase", () => {
      const event = makeEvent({ kind: "status_change", payload: { phase: "thinking" } });
      expect(describeEvent(event)).toEqual({ text: "Agent: thinking", attention: false });
    });

    // Issue #1735 — a machine-injected turn is named on the timeline. It is
    // not a human's turn, and it is exactly the thing that used to trip the
    // worker's turn-end latch mid-loop.
    it("names a machine-injected turn by its source", () => {
      const loop = makeEvent({
        kind: "status_change",
        payload: { phase: "generating", promptSource: "loop_wakeup" },
      });
      expect(describeEvent(loop)).toEqual({ text: "Turn started: loop wakeup", attention: false });

      const scheduled = makeEvent({
        kind: "status_change",
        payload: { phase: "generating", promptSource: "schedule_wakeup" },
      });
      expect(describeEvent(scheduled)).toEqual({
        text: "Turn started: scheduled",
        attention: false,
      });

      const sdk = makeEvent({
        kind: "status_change",
        payload: { phase: "generating", promptSource: "sdk" },
      });
      expect(describeEvent(sdk)).toEqual({
        text: "Turn started: non-interactive",
        attention: false,
      });
    });

    it("leaves a human's turn to the ordinary phase wording", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { phase: "generating", promptSource: "user" },
      });
      expect(describeEvent(event)).toEqual({ text: "Agent: generating", attention: false });
    });

    it("appends detail when present (issue #321 — opencode retry backoff)", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { phase: "generating", detail: "retry attempt 2: rate limited" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: generating: retry attempt 2: rate limited",
        attention: false,
      });
    });

    // Issue #428 — backgroundTasks suffix.
    it("appends an outstanding backgroundTasks count when detail is absent", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          backgroundTasks: [
            { id: "t1", type: "subagent", status: "running", description: "Explore agent" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: 1 background task",
        attention: false,
      });
    });

    it("pluralizes the count correctly", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          backgroundTasks: [
            { id: "t1", type: "shell", status: "running", description: "tail logs" },
            { id: "t2", type: "subagent", status: "running", description: "Explore agent" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: 2 background tasks",
        attention: false,
      });
    });

    it("counts only outstanding (non-terminal) entries, matching what Sidebar Row 6 shows", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          backgroundTasks: [
            { id: "t1", type: "shell", status: "running", description: "tail logs" },
            { id: "t2", type: "subagent", status: "completed", description: "Explore agent" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: 1 background task",
        attention: false,
      });
    });

    it("shows the bare phase when every backgroundTasks entry is terminal", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          backgroundTasks: [
            { id: "t1", type: "shell", status: "completed", description: "tail logs" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({ text: "Agent: done", attention: false });
    });

    // Hermes review, PR #453 — an explicit empty-string `detail` must not
    // suppress a real backgroundTasks count via `??`'s null/undefined-only
    // short-circuit.
    it("falls back to the backgroundTasks count when detail is an empty string", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          detail: "",
          backgroundTasks: [
            { id: "t1", type: "subagent", status: "running", description: "Explore agent" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: 1 background task",
        attention: false,
      });
    });

    // Issue #1230 — lastAssistantMessage is the lowest-priority fallback:
    // detail and the backgroundTasks count are both more specific,
    // deliberately-set context for a particular phase.
    it("appends lastAssistantMessage when neither detail nor an outstanding backgroundTasks count is present", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { phase: "done", lastAssistantMessage: "All done here." },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: All done here.",
        attention: false,
      });
    });

    it("prefers detail over lastAssistantMessage when both are present", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "generating",
          detail: "retry attempt 1: rate limited",
          lastAssistantMessage: "ignored",
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: generating: retry attempt 1: rate limited",
        attention: false,
      });
    });

    it("prefers an outstanding backgroundTasks count over lastAssistantMessage", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: {
          phase: "done",
          lastAssistantMessage: "ignored",
          backgroundTasks: [
            { id: "t1", type: "subagent", status: "running", description: "Explore agent" },
          ],
        },
      });
      expect(describeEvent(event)).toEqual({
        text: "Agent: done: 1 background task",
        attention: false,
      });
    });

    it("ignores an empty-string lastAssistantMessage, same as an empty detail", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { phase: "done", lastAssistantMessage: "" },
      });
      expect(describeEvent(event)).toEqual({ text: "Agent: done", attention: false });
    });
  });

  describe("describeEvent — status_change subagent (Phase 5, Track A)", () => {
    it("describes a subagent start with agentType", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { subagentCount: 1, subagentState: "started", agentType: "Explore" },
      });
      expect(describeEvent(event)).toEqual({ text: "Subagent started: Explore", attention: false });
    });

    it("describes a subagent finish with agentType", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { subagentCount: 0, subagentState: "finished", agentType: "Explore" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Subagent finished: Explore",
        attention: false,
      });
    });

    it("falls back to a generic label when agentType is absent (e.g. OpenCode)", () => {
      const event = makeEvent({
        kind: "status_change",
        payload: { subagentCount: 1, subagentState: "started" },
      });
      expect(describeEvent(event)).toEqual({ text: "Subagent started", attention: false });
    });
  });

  describe("describeEvent — file_change", () => {
    it.each([
      ["modify", "Changed"],
      ["create", "Created"],
      ["delete", "Deleted"],
    ] as const)("describes action %s as %s", (action, verb) => {
      const event = makeEvent({
        kind: "file_change",
        payload: { path: "src/index.ts", action },
      });
      expect(describeEvent(event)).toEqual({
        text: `${verb} src/index.ts`,
        attention: false,
      });
    });

    it("returns null when path is missing (future/malformed payload)", () => {
      const event = makeEvent({ kind: "file_change", payload: { action: "modify" } });
      expect(describeEvent(event)).toBeNull();
    });

    it.each(["toString", "constructor", "hasOwnProperty", "__proto__"])(
      "treats a prototype-chain action name (%s) as unknown, not a crash or Object.prototype leak (Graphify review)",
      (action) => {
        // A plain object literal keyed by `action` would resolve these to
        // the INHERITED Object.prototype member (truthy) instead of
        // falling through to the default verb — see fileChangeVerb's own
        // doc comment. hook-protocol.ts's validateFileChange constrains
        // `action` to modify|create|delete on the wire, but this asserts
        // the frontend degrades safely even if that guarantee doesn't hold
        // (a persisted older event, a version-skewed remote host).
        const event = makeEvent({ kind: "file_change", payload: { path: "src/x.ts", action } });
        expect(describeEvent(event)).toEqual({ text: "Changed src/x.ts", attention: false });
      },
    );
  });

  describe("describeEvent — review_gate", () => {
    it("describes state waiting as attention-worthy, with the prompt", () => {
      const event = makeEvent({
        kind: "review_gate",
        payload: { state: "waiting", prompt: "Deploy to prod?" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Waiting for review: Deploy to prod?",
        attention: true,
      });
    });

    it("describes state approved as resolved, not attention-worthy", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "approved", prompt: "x" } });
      expect(describeEvent(event)).toEqual({ text: "Review approved", attention: false });
    });

    it("describes state denied as resolved, not attention-worthy", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "denied", prompt: "x" } });
      expect(describeEvent(event)).toEqual({ text: "Review denied", attention: false });
    });

    // Issue #840/#844 — distinct label from "denied": nobody ever answered
    // (a timeout, a dropped connection, a duplicate concurrent gate, or a
    // restart while the gate was pending), so the agent fell through to its
    // own native prompt rather than being denied by a human.
    it("describes state lapsed as resolved, not attention-worthy, and not mislabeled as denied", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "lapsed", prompt: "x" } });
      expect(describeEvent(event)).toEqual({
        text: "No answer — agent decided at its own prompt",
        attention: false,
      });
    });
  });

  describe("describeEvent — session_diff (Graphify review, issue #903)", () => {
    it("describes a single-file diff by name", () => {
      const event = makeEvent({ kind: "session_diff", payload: { files: [{ file: "a.ts" }] } });
      expect(describeEvent(event)).toEqual({ text: "Changed: a.ts", attention: false });
    });

    it("describes a multi-file diff by count", () => {
      const event = makeEvent({
        kind: "session_diff",
        payload: { files: [{ file: "a.ts" }, { file: "b.ts" }] },
      });
      expect(describeEvent(event)).toEqual({ text: "Changed: 2 files", attention: false });
    });

    it("falls back to a plain count rather than throwing on a malformed single-file entry", () => {
      // hook-protocol.ts's validateSessionDiff guarantees this can't happen
      // on the wire today, but the frontend can't enforce that guarantee
      // stays true across a version-skewed remote host or a persisted event
      // from an older backend — must degrade gracefully, not throw.
      const event = makeEvent({ kind: "session_diff", payload: { files: [null] } });
      expect(describeEvent(event)).toEqual({ text: "Changed: 1 file", attention: false });
    });
  });

  describe("describeEvent — dev_server_detected (issue #404)", () => {
    it("describes the initial pending detection as attention-worthy, with the port", () => {
      const event = makeEvent({
        kind: "dev_server_detected",
        payload: { port: "5173", projectId: 1 },
      });
      expect(describeEvent(event)).toEqual({
        text: "Detected dev server on port 5173",
        attention: true,
      });
    });

    it("describes state accepted as resolved, not attention-worthy", () => {
      const event = makeEvent({
        kind: "dev_server_detected",
        payload: { port: "5173", projectId: 1, state: "accepted" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Dev server on port 5173 wired to preview",
        attention: false,
      });
    });

    it("describes state dismissed as resolved, not attention-worthy", () => {
      const event = makeEvent({
        kind: "dev_server_detected",
        payload: { port: "5173", projectId: 1, state: "dismissed" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Dismissed dev server on port 5173",
        attention: false,
      });
    });
  });

  describe("describeEvent — generic flag (issue #903)", () => {
    it.each([
      ["bell", { attention: true, signal: "bell" }],
      ["titleIdle", { attention: true, signal: "titleIdle" }],
      ["altScreenExit", { attention: true, signal: "altScreenExit" }],
      ["silence", { attention: true, signal: "silence" }],
      ["notification", { attention: true, signal: "notification" }],
      ["agentIdle", { attention: true, signal: "agentIdle" }],
    ])("marks %s content-free", (_label, payload) => {
      const event = makeEvent({ kind: "attention", payload });
      expect(describeEvent(event)?.generic).toBe(true);
    });

    it("marks a hookNotification with neither title nor body content-free", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Sent a notification",
        attention: true,
        generic: true,
      });
    });

    it("does NOT mark a hookNotification with a title content-free", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification", title: "Build done" },
      });
      expect(describeEvent(event)).toEqual({ text: "Build done", attention: true });
    });

    it("issue #1228 — a silence event with a scrollback-derived context is NOT content-free", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "silence", context: "build succeeded" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Gone quiet — build succeeded",
        attention: true,
      });
    });

    it("issue #1228 — a silence event without context keeps the bare fallback text and stays content-free", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "silence" },
      });
      expect(describeEvent(event)).toEqual({
        text: "Gone quiet — needs input",
        attention: true,
        generic: true,
      });
    });

    it("does NOT mark a row whose own text already carries content", () => {
      const permission = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "permissionRequest", summary: "Bash(npm test)" },
      });
      const question = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "question", header: "Stack menu" },
      });
      expect(describeEvent(permission)?.generic).toBeUndefined();
      expect(describeEvent(question)?.generic).toBeUndefined();
    });
  });

  describe("sessionContextMap (issue #903)", () => {
    it("returns an empty map for a session with no matching event kinds", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).size).toBe(0);
    });

    it("prefers the in-progress todo over an older file change", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "file_change", payload: { path: "a.ts", action: "modify" } }),
        makeEvent({
          seq: 2,
          kind: "todo",
          payload: { content: "Wire the adapter", status: "in_progress" },
        }),
        makeEvent({ seq: 3, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(3)).toBe("▸ Wire the adapter");
    });

    it("falls back to file_change, then session_diff, then title_change, in that order", () => {
      const withOnlyFileChange = sessionContextMap([
        makeEvent({ seq: 1, kind: "file_change", payload: { path: "a.ts", action: "create" } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ]);
      expect(withOnlyFileChange.get(2)).toBe("created a.ts");

      const withOnlySessionDiff = sessionContextMap([
        makeEvent({ seq: 1, kind: "session_diff", payload: { files: [{ file: "b.ts" }] } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ]);
      expect(withOnlySessionDiff.get(2)).toBe("changed b.ts");

      const withOnlyTitle = sessionContextMap([
        makeEvent({ seq: 1, kind: "title_change", payload: { title: "npm run dev" } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ]);
      expect(withOnlyTitle.get(2)).toBe("npm run dev");

      const fileChangeBeatsSessionDiff = sessionContextMap([
        makeEvent({ seq: 1, kind: "session_diff", payload: { files: [{ file: "b.ts" }] } }),
        makeEvent({ seq: 2, kind: "file_change", payload: { path: "a.ts", action: "modify" } }),
        makeEvent({ seq: 3, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ]);
      expect(fileChangeBeatsSessionDiff.get(3)).toBe("edited a.ts");
    });

    it("falls back to a plain count rather than throwing on a malformed single-file entry (Graphify review)", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "session_diff", payload: { files: [null] } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(2)).toBe("changed 1 file");
    });

    it("skips a title_change that merely repeats the session's own label", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "title_change", payload: { title: "make dev" } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events, "make dev").get(2)).toBeUndefined();
    });

    it("clears the todo context entirely once it completes, rather than keeping it displayed (Hermes review)", () => {
      // Regression test: `anyTodo = content` unconditionally (the old
      // behavior) kept showing a DONE task as "current work" until some
      // unrelated later event overrode it — a terminal status is a
      // completion signal, not new context.
      const events: NotificationEvent[] = [
        makeEvent({
          seq: 1,
          kind: "todo",
          payload: { content: "Wire the adapter", status: "in_progress" },
        }),
        makeEvent({
          seq: 2,
          kind: "todo",
          payload: { content: "Wire the adapter", status: "completed" },
        }),
        makeEvent({ seq: 3, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(3)).toBeUndefined();
    });

    it("a terminal update clears the tracked todo even when it names a DIFFERENT item (Graphify review)", () => {
      // Regression test: the backend's own completion fallback
      // (forwarder-core.mjs's TodoWrite mapper, when a call ends with every
      // item terminal) falls back to the LAST entry in the list — which is
      // not necessarily the SAME item sessionContextMap is currently
      // tracking as in-progress. A content-matched clear would silently
      // miss this and leave "Wire the adapter" stuck forever; the clear
      // must be unconditional on any terminal status, not content-matched.
      const events: NotificationEvent[] = [
        makeEvent({
          seq: 1,
          kind: "todo",
          payload: { content: "Wire the adapter", status: "in_progress" },
        }),
        // A DIFFERENT item's completion — same TodoWrite call, but the
        // forwarder's fallback happened to name this one, not "Wire the
        // adapter".
        makeEvent({
          seq: 2,
          kind: "todo",
          payload: { content: "Some other item", status: "completed" },
        }),
        makeEvent({ seq: 3, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(3)).toBeUndefined();
    });

    it("a completed todo falls back to a different in-progress todo, not to the completed one", () => {
      const events: NotificationEvent[] = [
        makeEvent({
          seq: 1,
          kind: "todo",
          payload: { content: "Write tests", status: "in_progress" },
        }),
        makeEvent({
          seq: 2,
          kind: "todo",
          payload: { content: "Write tests", status: "completed" },
        }),
        makeEvent({
          seq: 3,
          kind: "todo",
          payload: { content: "Wire the adapter", status: "in_progress" },
        }),
        makeEvent({ seq: 4, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(4)).toBe("▸ Wire the adapter");
    });

    it("a pending todo (not just in_progress) counts as active context", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "todo", payload: { content: "Write tests", status: "pending" } }),
        makeEvent({ seq: 2, kind: "attention", payload: { attention: true, signal: "silence" } }),
      ];
      expect(sessionContextMap(events).get(2)).toBe("▸ Write tests");
    });

    it("records context as of BEFORE each event, not including that event's own contribution", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "file_change", payload: { path: "a.ts", action: "modify" } }),
        // seq 2's own context should be "edited a.ts" (from seq 1), not
        // whatever seq 2 itself introduces.
        makeEvent({ seq: 2, kind: "file_change", payload: { path: "b.ts", action: "modify" } }),
      ];
      const map = sessionContextMap(events);
      expect(map.get(2)).toBe("edited a.ts");
    });
  });

  // Sidebar now-line (frontend/src/lib/sessionNowLine.ts) — standalone
  // helpers factored out alongside sessionContextMap above: same file_change/
  // session_diff/title_change cases, but returning a single "value after the
  // last event" rather than a per-seq map (see each function's own doc
  // comment for why they're separate, not a slice of sessionContextMap's own
  // map).
  describe("latestFileContext", () => {
    it("returns null when there's no file_change or session_diff event", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "todo", payload: { content: "x", status: "pending" } }),
      ];
      expect(latestFileContext(events)).toBeNull();
    });

    it("returns the most recent file_change, ignoring an earlier session_diff", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "session_diff", payload: { files: [{ file: "b.ts" }] } }),
        makeEvent({ seq: 2, kind: "file_change", payload: { path: "a.ts", action: "create" } }),
      ];
      expect(latestFileContext(events)).toBe("created a.ts");
    });

    it("falls back to session_diff when there's no file_change at all", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "session_diff", payload: { files: [{ file: "b.ts" }] } }),
      ];
      expect(latestFileContext(events)).toBe("changed b.ts");
    });

    it("sorts by seq before scanning, not array order", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 2, kind: "file_change", payload: { path: "b.ts", action: "modify" } }),
        makeEvent({ seq: 1, kind: "file_change", payload: { path: "a.ts", action: "modify" } }),
      ];
      expect(latestFileContext(events)).toBe("edited b.ts");
    });
  });

  describe("latestTitleContext", () => {
    it("returns null when there's no title_change event", () => {
      expect(latestTitleContext([], "my-session")).toBeNull();
    });

    it("returns the most recent title, skipping one that just repeats the label", () => {
      const events: NotificationEvent[] = [
        makeEvent({ seq: 1, kind: "title_change", payload: { title: "npm run dev" } }),
        makeEvent({ seq: 2, kind: "title_change", payload: { title: "my-session" } }),
      ];
      // seq 2 repeats the label, so it doesn't overwrite the earlier real title.
      expect(latestTitleContext(events, "my-session")).toBe("npm run dev");
    });
  });

  describe("notifyKind", () => {
    it("counts review_gate waiting as notification-worthy (attention)", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "waiting", prompt: "x" } });
      expect(notifyKind(event)).toBe("attention");
    });

    it("does not count review_gate approved/denied/lapsed as notification-worthy", () => {
      expect(
        notifyKind(makeEvent({ kind: "review_gate", payload: { state: "approved", prompt: "x" } })),
      ).toBeNull();
      expect(
        notifyKind(makeEvent({ kind: "review_gate", payload: { state: "denied", prompt: "x" } })),
      ).toBeNull();
      // Issue #840/#844 — a resolved-to-lapsed gate is history, same as an
      // approved/denied one; the bell panel only cares about a still-open
      // "waiting" decision.
      expect(
        notifyKind(makeEvent({ kind: "review_gate", payload: { state: "lapsed", prompt: "x" } })),
      ).toBeNull();
    });

    it("counts a pending dev_server_detected event as notification-worthy (issue #404)", () => {
      const event = makeEvent({
        kind: "dev_server_detected",
        payload: { port: "5173", projectId: 1 },
      });
      expect(notifyKind(event)).toBe("attention");
    });

    it("does not count an accepted/dismissed dev_server_detected event as notification-worthy", () => {
      expect(
        notifyKind(
          makeEvent({
            kind: "dev_server_detected",
            payload: { port: "5173", projectId: 1, state: "accepted" },
          }),
        ),
      ).toBeNull();
      expect(
        notifyKind(
          makeEvent({
            kind: "dev_server_detected",
            payload: { port: "5173", projectId: 1, state: "dismissed" },
          }),
        ),
      ).toBeNull();
    });

    it("does not count file_change as notification-worthy (routine, like title_change)", () => {
      const event = makeEvent({
        kind: "file_change",
        payload: { path: "a.ts", action: "modify" },
      });
      expect(notifyKind(event)).toBeNull();
    });

    it("counts a hook notification (kind attention, payload.attention true) as notification-worthy", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "hookNotification", title: "x", body: "y" },
      });
      expect(notifyKind(event)).toBe("attention");
    });

    // Making notifications relevant/scannable — promote_request/elicitation
    // (started)/question(started)/permission_request/stop_failure/
    // tool_failure/plan_ready no longer count via their OWN NotificationEvent
    // kind: every one of them is always accompanied by a paired `attention`
    // event (see hook-handlers.ts's raise sites), which the very first check
    // in notifyKind already matches — the bare-kind checks these tests used
    // to exercise were counting the SAME notification twice.
    it("does NOT count a bare promote_request event on its own kind (only its paired attention event counts)", () => {
      const event = makeEvent({ kind: "promote_request", payload: { summary: "x" } });
      expect(notifyKind(event)).toBeNull();
    });

    it("counts promote_request via its paired attention event", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "promoteRequest", summary: "x" },
      });
      expect(notifyKind(event)).toBe("attention");
    });

    it("does NOT count a resolved promote (accepted/declined) as notification-worthy — Session.resolvePromote's own NotificationEvent carries no paired attention signal at all", () => {
      expect(
        notifyKind(makeEvent({ kind: "promote_request", payload: { state: "accepted" } })),
      ).toBeNull();
      expect(
        notifyKind(makeEvent({ kind: "promote_request", payload: { state: "declined" } })),
      ).toBeNull();
    });

    it("does NOT count a bare elicitation(started) event on its own kind (only its paired attention event counts)", () => {
      const event = makeEvent({ kind: "elicitation", payload: { state: "started" } });
      expect(notifyKind(event)).toBeNull();
    });

    it("counts elicitation via its paired attention event", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "elicitation", server: "x" },
      });
      expect(notifyKind(event)).toBe("attention");
    });

    it("does not count elicitation state finished as notification-worthy", () => {
      const event = makeEvent({ kind: "elicitation", payload: { state: "finished" } });
      expect(notifyKind(event)).toBeNull();
    });
  });

  // Making notifications relevant/scannable.
  describe("notifySeverity", () => {
    it("classifies a permission-request attention event as blocked", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "permissionRequest", tool: "Bash", summary: "x" },
      });
      expect(notifySeverity(event)).toBe("blocked");
    });

    it("classifies a review_gate waiting event as blocked", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "waiting", prompt: "x" } });
      expect(notifySeverity(event)).toBe("blocked");
    });

    it("classifies a pending dev_server_detected event as blocked", () => {
      const event = makeEvent({
        kind: "dev_server_detected",
        payload: { port: "5173", projectId: 1 },
      });
      expect(notifySeverity(event)).toBe("blocked");
    });

    it("classifies a toolFailure attention event as error", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "toolFailure", title: "Tool failed: Bash", body: "x" },
      });
      expect(notifySeverity(event)).toBe("error");
    });

    it("classifies an apiError attention event as error", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "apiError", title: "API Error", body: "x" },
      });
      expect(notifySeverity(event)).toBe("error");
    });

    it("classifies an agentIdle attention event as done", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "agentIdle" },
      });
      expect(notifySeverity(event)).toBe("done");
    });

    it("classifies a byte-parsed bell attention event as done", () => {
      const event = makeEvent({ kind: "attention", payload: { attention: true, signal: "bell" } });
      expect(notifySeverity(event)).toBe("done");
    });

    it("classifies a session exit as done", () => {
      const event = makeEvent({ kind: "status_change", payload: { reason: "exited" } });
      expect(notifySeverity(event)).toBe("done");
    });

    it("returns null for anything notifyKind itself wouldn't count", () => {
      const event = makeEvent({ kind: "title_change", payload: { title: "zsh" } });
      expect(notifySeverity(event)).toBeNull();
    });

    // Fix: "Only attention" hid the rows it means to surface —
    // suppressPairedAttentionRows (SessionTimeline.tsx) keeps the specific
    // NotificationEvent kind, not its paired `attention` sibling, so these
    // kinds must classify directly, not just via their attention signal.
    it("classifies a raw permission_request event (survivor of pairing suppression) as blocked", () => {
      const event = makeEvent({
        kind: "permission_request",
        payload: { tool: "Bash", summary: "rm -rf /tmp/x" },
      });
      expect(notifySeverity(event)).toBe("blocked");
    });

    it("classifies a raw plan_ready event as blocked", () => {
      const event = makeEvent({ kind: "plan_ready", payload: { plan: "1. Fix" } });
      expect(notifySeverity(event)).toBe("blocked");
    });

    it("classifies a raw tool_failure event as error", () => {
      const event = makeEvent({ kind: "tool_failure", payload: { tool: "Bash", error: "boom" } });
      expect(notifySeverity(event)).toBe("error");
    });

    it("classifies a raw stop_failure event as error", () => {
      const event = makeEvent({ kind: "stop_failure", payload: { error: "rate_limit" } });
      expect(notifySeverity(event)).toBe("error");
    });

    it("classifies a started elicitation event as blocked but its own resolution as null", () => {
      const started = makeEvent({
        kind: "elicitation",
        payload: { state: "started", server: "figma" },
      });
      expect(notifySeverity(started)).toBe("blocked");
      const finished = makeEvent({ kind: "elicitation", payload: { state: "finished" } });
      expect(notifySeverity(finished)).toBeNull();
    });

    it("classifies a started question event as blocked but its own resolution as null", () => {
      const started = makeEvent({
        kind: "question",
        payload: { state: "started", header: "Which approach?" },
      });
      expect(notifySeverity(started)).toBe("blocked");
      const finished = makeEvent({ kind: "question", payload: { state: "finished" } });
      expect(notifySeverity(finished)).toBeNull();
    });

    it("classifies a promote_request REQUEST (no state) as blocked but its RESOLUTION (state set) as null", () => {
      const request = makeEvent({
        kind: "promote_request",
        payload: { summary: "ready", suggestedBaseRef: null },
      });
      expect(notifySeverity(request)).toBe("blocked");
      const resolution = makeEvent({ kind: "promote_request", payload: { state: "accepted" } });
      expect(notifySeverity(resolution)).toBeNull();
    });
  });

  // Making notifications relevant/scannable.
  describe("notifyLabel", () => {
    it("labels an attention event by its signal, not the generic 'Attention' kind label", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "permissionRequest", tool: "Bash", summary: "x" },
      });
      expect(notifyLabel(event)).toBe("Permission");
    });

    it("labels a non-attention event by its own kind", () => {
      const event = makeEvent({ kind: "review_gate", payload: { state: "waiting", prompt: "x" } });
      expect(notifyLabel(event)).toBe("Review");
    });

    it("falls back to 'Notification' for an attention event with no recognized signal", () => {
      const event = makeEvent({
        kind: "attention",
        payload: { attention: true, signal: "future" },
      });
      expect(notifyLabel(event)).toBe("Notification");
    });
  });
});

describe("sessionUnreadCount / sessionNeedsYou", () => {
  const attention = makeEvent({ seq: 5, kind: "attention", payload: { attention: true } });
  const exited = makeEvent({ seq: 6, kind: "status_change", payload: { reason: "exited" } });

  it("counts unread notify-worthy events past the read cursor", () => {
    expect(sessionUnreadCount(1, [attention, exited], 0, {}, false)).toBe(2);
    expect(sessionUnreadCount(1, [attention, exited], 5, {}, false)).toBe(1);
    expect(sessionUnreadCount(1, undefined, 0, {}, false)).toBe(0);
  });

  it("skips dismissed events", () => {
    expect(sessionUnreadCount(1, [attention], 0, { [`1:5:${attention.ts}`]: true }, false)).toBe(0);
  });

  it("counts nothing for a muted session", () => {
    expect(sessionUnreadCount(1, [attention], 0, {}, true)).toBe(0);
  });

  it("needs you when the session is flagged attention, with no events at all", () => {
    expect(sessionNeedsYou({ id: 1, attention: true }, undefined, 0, {}, false)).toBe(true);
  });

  it("needs you on an unread attention event even if the polled flag is false", () => {
    expect(sessionNeedsYou({ id: 1, attention: false }, [attention], 0, {}, false)).toBe(true);
  });

  it("does not need you for a plain exit, a read event, or a dismissed event", () => {
    expect(sessionNeedsYou({ id: 1, attention: false }, [exited], 0, {}, false)).toBe(false);
    expect(sessionNeedsYou({ id: 1, attention: false }, [attention], 5, {}, false)).toBe(false);
    expect(
      sessionNeedsYou(
        { id: 1, attention: false },
        [attention],
        0,
        { [`1:5:${attention.ts}`]: true },
        false,
      ),
    ).toBe(false);
  });

  it("never needs you when muted, even when flagged attention", () => {
    expect(sessionNeedsYou({ id: 1, attention: true }, [attention], 0, {}, true)).toBe(false);
  });
});

describe("pr_* events", () => {
  const pr = (kind: NotificationEvent["kind"], payload: Record<string, unknown> = {}) =>
    makeEvent({ kind, payload: { number: 7, ...payload } });

  it("describes each transition", () => {
    expect(describeEvent(pr("pr_ci_failed"))).toEqual({ text: "#7: CI failed", attention: true });
    expect(describeEvent(pr("pr_ci_passed"))?.attention).toBe(false);
    expect(describeEvent(pr("pr_conflicts"))?.text).toBe("#7: has merge conflicts");
    expect(describeEvent(pr("pr_merged"))?.text).toBe("#7 was merged");
    expect(describeEvent(pr("pr_new_comments", { added: 1 }))?.text).toBe("#7: 1 new comment");
    expect(describeEvent(pr("pr_new_comments", { added: 3 }))?.text).toBe("#7: 3 new comments");
    expect(describeEvent(pr("pr_new_comments", { added: 0 }))?.text).toBe("#7: new review threads");
    expect(describeEvent(pr("pr_review_submitted", { decision: "APPROVED" }))).toEqual({
      text: "#7: approved",
      attention: false,
    });
    expect(describeEvent(pr("pr_review_submitted", { decision: "CHANGES_REQUESTED" }))).toEqual({
      text: "#7: changes requested",
      attention: true,
    });
    // A COMMENTED review (the relay's bot can land one) is not an approval.
    expect(describeEvent(pr("pr_review_submitted", { decision: "COMMENTED" }))).toEqual({
      text: "#7: review comments posted",
      attention: false,
    });
  });

  it("notifies only on bad news, as an error", () => {
    for (const bad of [
      pr("pr_ci_failed"),
      pr("pr_conflicts"),
      pr("pr_review_submitted", { decision: "CHANGES_REQUESTED" }),
    ]) {
      expect(notifyKind(bad)).toBe("attention");
      expect(notifySeverity(bad)).toBe("error");
    }
    for (const quiet of [
      pr("pr_ci_passed"),
      pr("pr_merged"),
      pr("pr_new_comments", { added: 1 }),
      pr("pr_review_submitted", { decision: "APPROVED" }),
    ]) {
      expect(notifyKind(quiet)).toBeNull();
      expect(notifySeverity(quiet)).toBeNull();
    }
  });

  it("labels them for the bell and timeline", () => {
    expect(notifyLabel(pr("pr_ci_failed"))).toBe("PR CI");
  });
});

describe("message_* events (#2270)", () => {
  const ev = (kind: "message_sent" | "message_received", payload: Record<string, unknown>) =>
    makeEvent({ kind, payload });

  it("describes a sent message with its target and outcome, and a received one with its sender", () => {
    expect(describeEvent(ev("message_sent", { to: 9, status: "delivered" }))).toEqual({
      text: "Message to session 9: delivered",
      attention: false,
    });
    expect(describeEvent(ev("message_sent", {}))?.text).toBe("Message");
    expect(describeEvent(ev("message_received", { from: 3 }))).toEqual({
      text: "Message from session 3 delivered",
      attention: false,
    });
    expect(describeEvent(ev("message_received", {}))?.text).toBe("Message delivered");
  });

  it("has a label for each kind", () => {
    expect(KIND_LABELS.message_sent).toBe("Message Sent");
    expect(KIND_LABELS.message_received).toBe("Message");
  });
});
