import { describe, it, expect } from "vitest";
import { openCodeAdapter, OPENCODE_EMITS } from "../../src/services/hook-adapters/opencode.js";
import {
  MullionHookEmitter,
  mapOpenCodeEvent,
  mapToolExecuteAfter,
  createMapState,
  ev,
} from "./helpers/opencode-emitter.js";

// opencode v2 plugin (minimum 2.0.29). Unlike forwarder.mjs (a subprocess
// entry point with a top-level `main()` that runs on load), this plugin file
// has no top-level side effects — only calling `setup(ctx)` does any I/O. That
// makes it safe to import and exercise directly in-process, with a fake
// plugin `Context` (see helpers/opencode-ctx.ts) standing in for opencode.
//
// mapOpenCodeEvent/promoteRequest/etc. are read off the default export as
// properties, not imported as their own named exports — the module must have
// exactly one top-level `export` (see opencode-plugin.js's own comment).
//
// The typed view of the helpers hung off the default export (TypeScript
// cannot infer them from the plain-JS plugin) is helpers/opencode-emitter.ts,
// shared with the opencode-plugin-*.test.ts suites split out of this file
// (#3704).

describe("opencode-plugin.js module shape (opencode v2 loader contract)", () => {
  it("has exactly one top-level export: `default` (a second export crashed the 1.x loader)", async () => {
    const mod = await import("../../src/hooks/opencode-plugin.js");
    expect(Object.keys(mod)).toEqual(["default"]);
  });

  it("is a { id, setup } definition — what v2's loader requires", () => {
    expect(MullionHookEmitter.id).toBe("mullion-hook-emitter");
    expect(typeof MullionHookEmitter.setup).toBe("function");
  });

  it("does not use the 1.x named factory shape", async () => {
    const mod = (await import("../../src/hooks/opencode-plugin.js")) as Record<string, unknown>;
    expect(mod.MullionHookEmitter).toBeUndefined();
  });
});

describe("mapOpenCodeEvent (opencode v2 events)", () => {
  describe("turn lifecycle", () => {
    // Issue #271 follow-up — the finished-turn event carries the session id
    // for free; it's reported as an "agent_session" alongside the progress
    // message so a later promote can transfer the real conversation history.
    it("maps session.execution.succeeded to a done progress message plus the live agent_session id", () => {
      expect(mapOpenCodeEvent(ev("session.execution.succeeded", { sessionID: "ses_1" }))).toEqual([
        { kind: "progress", phase: "done" },
        { kind: "agent_session", sessionId: "ses_1" },
      ]);
    });

    it("omits the agent_session message when no sessionID is present", () => {
      expect(mapOpenCodeEvent(ev("session.execution.succeeded", {}))).toEqual([
        { kind: "progress", phase: "done" },
      ]);
    });

    // Issue #1230 — opencode has no Stop-analogue field carrying this, so it's
    // passed in by the caller (createAssistantTextTracker, tested below).
    it("attaches a non-null lastAssistantMessage to the done message", () => {
      expect(
        mapOpenCodeEvent(ev("session.execution.succeeded", {}), undefined, "All done."),
      ).toEqual([{ kind: "progress", phase: "done", lastAssistantMessage: "All done." }]);
    });

    it("omits lastAssistantMessage when null (the default)", () => {
      const [progress] = mapOpenCodeEvent(ev("session.execution.succeeded", {}))!;
      expect(progress).not.toHaveProperty("lastAssistantMessage");
    });

    it("maps session.execution.started to turn_start + generating progress", () => {
      expect(mapOpenCodeEvent(ev("session.execution.started", { sessionID: "ses_1" }))).toEqual([
        { kind: "turn_start" },
        { kind: "progress", phase: "generating" },
      ]);
    });

    // Issue #1700 — a failed TURN is a `stop_failure` (the same kind Claude
    // Code's StopFailure and Codex's Stop failure produce), not a
    // `tool_failure`: that is what puts an opencode session into the
    // `api_error` status and what the rate-limit grace keys off.
    it("maps session.execution.failed to stop_failure with the error's type and message", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.execution.failed", {
            sessionID: "ses_1",
            error: { type: "provider.auth", message: "bad key" },
          }),
        ),
      ).toEqual([
        {
          kind: "stop_failure",
          error: "bad key",
          errorDetails: "bad key",
          errorType: "provider.auth",
        },
      ]);
    });

    // opencode's own "unknown" is its catch-all for an error it cannot
    // classify — carrying it as the errorType would show "API error: unknown"
    // instead of the error's own message, so it is dropped.
    it("drops an uninformative 'unknown' error type so the message is the detail", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.execution.failed", { error: { type: "unknown", message: "boom" } }),
        ),
      ).toEqual([{ kind: "stop_failure", error: "boom", errorDetails: "boom", transient: true }]);
    });

    it.each(["provider.auth", "provider.no-route", "provider.invalid-request"])(
      "does not flag %s as transient",
      (type) => {
        const [message] = mapOpenCodeEvent(
          ev("session.execution.failed", { error: { type, message: "boom" } }),
        )!;
        expect(message).not.toHaveProperty("transient");
      },
    );

    it("falls back to the error type when the message is empty, and to 'error' without a type", () => {
      expect(
        mapOpenCodeEvent(ev("session.execution.failed", { error: { type: "Boom", message: "" } })),
      ).toEqual([{ kind: "stop_failure", error: "Boom", errorDetails: "Boom", errorType: "Boom" }]);
      expect(mapOpenCodeEvent(ev("session.execution.failed", { error: {} }))).toEqual([
        { kind: "stop_failure", error: "error", errorDetails: "error" },
      ]);
    });

    // Issue #1700 — the rate-limit classification is what makes Task Master's
    // rate-limit grace (task-rate-limit-grace.ts) work for opencode workers:
    // it matches the EXACT label "rate_limit" off a stop_failure's errorType.
    it.each([
      ["429 Too Many Requests", "429 Too Many Requests"],
      ["rate limit exceeded", "rate limit exceeded"],
      ["rate_limit", "rate_limit"],
      ["Too Many Requests", "Too Many Requests"],
      ["insufficient_quota", "insufficient_quota"],
    ])("classifies %j as a rate_limit failure", (message) => {
      expect(
        mapOpenCodeEvent(
          ev("session.execution.failed", { error: { type: "provider.error", message } }),
        ),
      ).toEqual([
        {
          kind: "stop_failure",
          error: message,
          errorDetails: message,
          errorType: "rate_limit",
        },
      ]);
    });

    it.each([
      ["quota exceeded", "a disk/storage quota is not a provider rate limit"],
      ["the model exceeded its output limit", "an output-limit error is not a rate limit"],
      ["4290 tokens left", "4290 is not the HTTP status 429"],
      ["connection reset by peer", "a network blip is not a rate limit"],
    ])("does not classify %j as a rate_limit failure (%s)", (message) => {
      expect(
        mapOpenCodeEvent(
          ev("session.execution.failed", { error: { type: "provider.error", message } }),
        ),
      ).toEqual([
        {
          kind: "stop_failure",
          error: message,
          errorDetails: message,
          errorType: "provider.error",
        },
      ]);
    });

    // v2's StructuredError schema carries an optional `status` (and a
    // `response.body`) — the least ambiguous rate-limit signal there is, so
    // it is honored whenever the failure path happens to populate it.
    it.each([
      [{ type: "provider.error", message: "slow down", status: 429 }],
      [{ type: "provider.error", message: "slow down", response: { status: 429 } }],
    ])("classifies a %j carrying the HTTP status 429 as a rate_limit", (error) => {
      expect(mapOpenCodeEvent(ev("session.execution.failed", { error }))).toEqual([
        {
          kind: "stop_failure",
          error: "slow down",
          errorDetails: "slow down",
          errorType: "rate_limit",
        },
      ]);
    });

    // A user abort is not an API error — v2 reports it as its own
    // `session.execution.interrupted` event (deliberately unmapped), and its
    // own "aborted" classification must not raise an API-error bell either.
    it("does not map an aborted failure to a stop_failure", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.execution.failed", {
            error: { type: "aborted", message: "aborted by user" },
          }),
        ),
      ).toBeNull();
    });

    it("returns null for session.execution.failed without an error object", () => {
      expect(mapOpenCodeEvent(ev("session.execution.failed", { sessionID: "s" }))).toBeNull();
    });

    it("clears a pending question when the turn fails or is interrupted (no form.replied will ever arrive)", () => {
      const form = { sessionID: "s", title: "Q", metadata: { kind: "question" }, fields: [] };
      for (const type of ["session.execution.failed", "session.execution.interrupted"]) {
        const state = createMapState();
        mapOpenCodeEvent(ev("form.created", { form }), undefined, null, state);
        const out = mapOpenCodeEvent(
          ev(type, { sessionID: "s", reason: "user", error: { type: "E", message: "m" } }),
          undefined,
          null,
          state,
        )!;
        expect(out).toContainEqual({ kind: "question", state: "finished" });
        // and only once
        expect(
          mapOpenCodeEvent(ev("form.replied", { sessionID: "s" }), undefined, null, state),
        ).toBeNull();
      }
    });

    // 1.x skipped MessageAbortedError; in v2 a user abort is its own event
    // and is deliberately not attention-worthy.
    it("does not map session.execution.interrupted (a user abort isn't attention-worthy)", () => {
      expect(
        mapOpenCodeEvent(ev("session.execution.interrupted", { sessionID: "s", reason: "user" })),
      ).toBeNull();
    });

    it("maps session.retry.scheduled to a generating progress message with the attempt and error", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.retry.scheduled", {
            sessionID: "s",
            attempt: 2,
            error: { type: "RateLimit", message: "rate limited" },
          }),
        ),
      ).toEqual([
        { kind: "progress", phase: "generating", detail: "retry attempt 2: rate limited" },
      ]);
    });

    it("omits the error text from a retry detail when there is none", () => {
      expect(
        mapOpenCodeEvent(ev("session.retry.scheduled", { sessionID: "s", attempt: 1 })),
      ).toEqual([{ kind: "progress", phase: "generating", detail: "retry attempt 1" }]);
    });
  });

  // Issue #1700 — a failed TOOL call is a `tool_failure` (the turn carries on;
  // the agent sees the error and can recover), distinct from a failed TURN
  // (`stop_failure`, above).
  describe("session.tool.failed (tool_failure)", () => {
    it("maps a failed tool call to a tool_failure", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "s",
            id: "call_1",
            error: { type: "unknown", message: "Cannot read binary file" },
          }),
        ),
      ).toEqual([
        {
          kind: "tool_failure",
          tool: "opencode",
          error: "Cannot read binary file",
          summary: "Cannot read binary file",
        },
      ]);
    });

    // v2's `session.tool.failed` carries the call's id but NOT its name or
    // input — both come from the call's own `session.tool.input.*` events.
    // The field convention is the wire's: `error` is the error TEXT and
    // `summary` is the call description (Claude Code's mapper does the same,
    // and the frontend renders `Tool failed: <tool> — <error>`).
    it("names the tool and describes the call from the call's own input events", () => {
      const state = createMapState();
      expect(
        mapOpenCodeEvent(
          ev("session.tool.input.started", { sessionID: "s", id: "call_1", name: "shell" }),
          undefined,
          null,
          state,
        ),
      ).toBeNull();
      expect(
        mapOpenCodeEvent(
          ev("session.tool.input.ended", {
            sessionID: "s",
            id: "call_1",
            text: '{"command": "ls /nope"}',
          }),
          undefined,
          null,
          state,
        ),
      ).toBeNull();
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "s",
            id: "call_1",
            error: { type: "unknown", message: "boom" },
          }),
          undefined,
          null,
          state,
        ),
      ).toEqual([
        { kind: "tool_failure", tool: "shell", error: "boom", summary: "shell: ls /nope" },
      ]);
    });

    it("falls back to the tool's name when the call's input is unusable", () => {
      const state = createMapState();
      mapOpenCodeEvent(
        ev("session.tool.input.started", { sessionID: "s", id: "call_1", name: "shell" }),
        undefined,
        null,
        state,
      );
      mapOpenCodeEvent(
        ev("session.tool.input.ended", { sessionID: "s", id: "call_1", text: "not json" }),
        undefined,
        null,
        state,
      );
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "s",
            id: "call_1",
            error: { type: "E", message: "m" },
          }),
          undefined,
          null,
          state,
        ),
      ).toEqual([{ kind: "tool_failure", tool: "shell", error: "m", summary: "shell" }]);
    });

    it("falls back to the error type as the error text when the message is empty", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "s",
            id: "call_1",
            error: { type: "Boom", message: "" },
          }),
        ),
      ).toEqual([{ kind: "tool_failure", tool: "opencode", error: "Boom", summary: "Boom" }]);
    });

    // When the call's own `input.started` was missed (the plugin loaded
    // mid-turn, or the event was dropped) there is no call description to
    // give — and the backend's status detail would read "Tool failure:
    // opencode", which says nothing about what failed. The error text
    // stands in for the description.
    it("falls back to the error text as the summary when the tool's name is unknown", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "s",
            id: "call_1",
            error: { type: "unknown", message: "Cannot read binary file" },
          }),
        ),
      ).toEqual([
        {
          kind: "tool_failure",
          tool: "opencode",
          error: "Cannot read binary file",
          summary: "Cannot read binary file",
        },
      ]);
    });

    it("returns null without an error object", () => {
      expect(
        mapOpenCodeEvent(ev("session.tool.failed", { sessionID: "s", id: "call_1" })),
      ).toBeNull();
    });

    // A non-zero shell exit is NOT a failure — opencode reports it as
    // `session.tool.success` with an `exit` code, which must stay unmapped.
    it("does not map session.tool.success (a non-zero exit is not a failure)", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.tool.success", { sessionID: "s", id: "call_1", metadata: { exit: 3 } }),
        ),
      ).toBeNull();
    });

    it("ignores a child (subagent) session's tool failure", () => {
      const state = createMapState();
      mapOpenCodeEvent(
        ev("session.created", { sessionID: "child", parentID: "parent" }),
        undefined,
        null,
        state,
      );
      expect(
        mapOpenCodeEvent(
          ev("session.tool.failed", {
            sessionID: "child",
            id: "call_1",
            error: { type: "unknown", message: "boom" },
          }),
          undefined,
          null,
          state,
        ),
      ).toBeNull();
    });

    // Issue #1700 — a turn that ends with a call still in flight (an
    // interrupt, or a failure mid-tool) never reaches the call's own
    // terminal event, so the remembered call must be dropped at the turn
    // boundary instead of lingering for the plugin's lifetime.
    it("forgets a tool call still in flight when the turn ends", () => {
      for (const terminal of [
        "session.execution.interrupted",
        "session.execution.failed",
        "session.execution.succeeded",
      ]) {
        const state = createMapState();
        mapOpenCodeEvent(
          ev("session.tool.input.started", { sessionID: "s", id: "call_1", name: "shell" }),
          undefined,
          null,
          state,
        );
        mapOpenCodeEvent(
          ev(terminal, { sessionID: "s", reason: "user", error: { type: "E", message: "m" } }),
          undefined,
          null,
          state,
        );
        expect(state.toolCalls.size, `${terminal} should have cleared the remembered calls`).toBe(
          0,
        );
      }
    });
  });

  describe("session.step.ended files (file_change)", () => {
    it("emits a file_change per changed file, absolutised against the event's own location", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.step.ended", { sessionID: "s", files: ["src/a.ts", "/abs/b.ts"] }, "/repo"),
          "/fallback",
        ),
      ).toEqual([
        { kind: "file_change", path: "/repo/src/a.ts", action: "modify" },
        { kind: "file_change", path: "/abs/b.ts", action: "modify" },
      ]);
    });

    it("falls back to the plugin's directory when the event has no location", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.step.ended", { sessionID: "s", files: ["a.ts"] }),
          "/fallback",
        ),
      ).toEqual([{ kind: "file_change", path: "/fallback/a.ts", action: "modify" }]);
    });

    it("returns null when there are no files", () => {
      expect(mapOpenCodeEvent(ev("session.step.ended", { sessionID: "s" }))).toBeNull();
      expect(mapOpenCodeEvent(ev("session.step.ended", { sessionID: "s", files: [] }))).toBeNull();
      expect(mapOpenCodeEvent(ev("session.step.ended", { files: ["", 3] }))).toBeNull();
    });
  });

  describe("permission.asked / permission.replied", () => {
    // v2's request carries `action` (e.g. "shell") and `resources`.
    it("maps permission.asked to permission_request with the action and first resource", () => {
      expect(
        mapOpenCodeEvent(
          ev("permission.asked", { sessionID: "s", action: "shell", resources: ["rm -rf /tmp/x"] }),
        ),
      ).toEqual([{ kind: "permission_request", tool: "opencode", summary: "shell rm -rf /tmp/x" }]);
    });

    it("tolerates a missing action or resources", () => {
      expect(mapOpenCodeEvent(ev("permission.asked", { action: "edit" }))).toEqual([
        { kind: "permission_request", tool: "opencode", summary: "edit" },
      ]);
      expect(mapOpenCodeEvent(ev("permission.asked", {}))).toEqual([
        { kind: "permission_request", tool: "opencode", summary: "" },
      ]);
    });

    it("maps permission.replied to permission_resolved (clears permissionRequest, not a generic notification)", () => {
      expect(mapOpenCodeEvent(ev("permission.replied", { reply: "once" }))).toEqual([
        { kind: "permission_resolved" },
      ]);
    });
  });

  // v2 has no dedicated subagent/compaction-state events beyond these: a
  // subagent is a CHILD SESSION, so its execution events must not be mistaken
  // for the main session's turn boundaries.
  describe("subagents (child sessions, issue #321)", () => {
    it("maps a session.created with a parentID to subagent started", () => {
      const state = createMapState();
      expect(
        mapOpenCodeEvent(
          ev("session.created", { sessionID: "child", parentID: "main" }),
          undefined,
          null,
          state,
        ),
      ).toEqual([{ kind: "subagent", state: "started" }]);
    });

    it("does not map a top-level session.created", () => {
      expect(mapOpenCodeEvent(ev("session.created", { sessionID: "main" }))).toBeNull();
    });

    it("maps the child's execution end to subagent finished — NOT a done progress for the main session", () => {
      const state = createMapState();
      mapOpenCodeEvent(
        ev("session.created", { sessionID: "child", parentID: "main" }),
        undefined,
        null,
        state,
      );
      expect(
        mapOpenCodeEvent(
          ev("session.execution.succeeded", { sessionID: "child" }),
          undefined,
          null,
          state,
        ),
      ).toEqual([{ kind: "subagent", state: "finished" }]);
    });

    it.each(["session.execution.failed", "session.execution.interrupted"])(
      "maps a child's %s to subagent finished too",
      (type) => {
        const state = createMapState();
        mapOpenCodeEvent(
          ev("session.created", { sessionID: "c", parentID: "m" }),
          undefined,
          null,
          state,
        );
        expect(
          mapOpenCodeEvent(
            ev(type, { sessionID: "c", error: { type: "x", message: "y" } }),
            undefined,
            null,
            state,
          ),
        ).toEqual([{ kind: "subagent", state: "finished" }]);
      },
    );

    it("ignores a child's turn start, retry and compaction (those belong to the main session only)", () => {
      const state = createMapState();
      mapOpenCodeEvent(
        ev("session.created", { sessionID: "c", parentID: "m" }),
        undefined,
        null,
        state,
      );
      for (const type of [
        "session.execution.started",
        "session.retry.scheduled",
        "session.compaction.started",
        "session.compaction.ended",
        "session.step.ended",
      ]) {
        expect(
          mapOpenCodeEvent(ev(type, { sessionID: "c", files: ["a.ts"] }), undefined, null, state),
        ).toBeNull();
      }
    });

    it("still maps the MAIN session's turn end while a child exists", () => {
      const state = createMapState();
      mapOpenCodeEvent(
        ev("session.created", { sessionID: "c", parentID: "m" }),
        undefined,
        null,
        state,
      );
      expect(
        mapOpenCodeEvent(
          ev("session.execution.succeeded", { sessionID: "m" }),
          undefined,
          null,
          state,
        ),
      ).toEqual([
        { kind: "progress", phase: "done" },
        { kind: "agent_session", sessionId: "m" },
      ]);
    });
  });

  describe("session.compaction.* (issue #321)", () => {
    it("maps started to compact started", () => {
      expect(mapOpenCodeEvent(ev("session.compaction.started", { sessionID: "s" }))).toEqual([
        { kind: "compact", state: "started" },
      ]);
    });

    it("maps ended to compact finished", () => {
      expect(mapOpenCodeEvent(ev("session.compaction.ended", { sessionID: "s" }))).toEqual([
        { kind: "compact", state: "finished" },
      ]);
    });

    it("maps failed to compact finished plus a notification carrying the error (issue #1592)", () => {
      expect(
        mapOpenCodeEvent(
          ev("session.compaction.failed", { sessionID: "s", error: { message: "too big" } }),
        ),
      ).toEqual([
        { kind: "compact", state: "finished" },
        { kind: "notification", title: "opencode compaction failed", body: "too big" },
      ]);
    });

    it("falls back to 'unknown error' when a failure carries no message", () => {
      expect(mapOpenCodeEvent(ev("session.compaction.failed", { sessionID: "s" }))).toEqual([
        { kind: "compact", state: "finished" },
        { kind: "notification", title: "opencode compaction failed", body: "unknown error" },
      ]);
    });
  });

  describe("server-side failure notifications (issue #1592)", () => {
    it.each([
      ["worktree.failed", "opencode worktree failed"],
      ["workspace.failed", "opencode workspace failed"],
    ])("maps %s to a notification", (type, title) => {
      expect(mapOpenCodeEvent(ev(type, { message: "disk full" }))).toEqual([
        { kind: "notification", title, body: "disk full" },
      ]);
    });
  });

  // opencode's `question` tool is a v2 form whose metadata.kind is "question".
  describe("question forms", () => {
    const questionForm = {
      id: "form_1",
      sessionID: "s",
      title: "Which mode?",
      metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_1" } },
      fields: [
        { title: "A very long header that exceeds thirty characters", description: "Pick one" },
      ],
    };

    it("maps a question form to question started, truncating the header to 30 chars", () => {
      expect(mapOpenCodeEvent(ev("form.created", { form: questionForm }))).toEqual([
        {
          kind: "question",
          state: "started",
          header: "A very long header that exceed",
          summary: "Pick one",
          tool: { messageID: "msg_1", callID: "call_1" },
        },
      ]);
    });

    it("falls back to the form title for the summary, and omits tool when absent", () => {
      const [msg] = mapOpenCodeEvent(
        ev("form.created", {
          form: { ...questionForm, metadata: { kind: "question" }, fields: [{ title: "Mode" }] },
        }),
      )!;
      expect(msg).toEqual({
        kind: "question",
        state: "started",
        header: "Mode",
        summary: "Which mode?",
      });
    });

    it("handles fields given as a record rather than an array", () => {
      const [msg] = mapOpenCodeEvent(
        ev("form.created", {
          form: { ...questionForm, fields: { mode: { title: "Mode", description: "d" } } },
        }),
      )!;
      expect(msg).toMatchObject({ header: "Mode", summary: "d" });
    });

    it("ignores forms that aren't questions", () => {
      expect(
        mapOpenCodeEvent(
          ev("form.created", { form: { ...questionForm, metadata: { kind: "login" } } }),
        ),
      ).toBeNull();
      expect(mapOpenCodeEvent(ev("form.created", {}))).toBeNull();
    });

    it.each(["form.replied", "form.cancelled"])(
      "maps %s to question finished, but only for a session with a pending question",
      (type) => {
        const state = createMapState();
        expect(mapOpenCodeEvent(ev(type, { sessionID: "s" }), undefined, null, state)).toBeNull();
        mapOpenCodeEvent(ev("form.created", { form: questionForm }), undefined, null, state);
        expect(mapOpenCodeEvent(ev(type, { sessionID: "s" }), undefined, null, state)).toEqual([
          { kind: "question", state: "finished" },
        ]);
        // resolved once — a second reply is no longer a pending question
        expect(mapOpenCodeEvent(ev(type, { sessionID: "s" }), undefined, null, state)).toBeNull();
      },
    );
  });

  describe("vcs.branch.updated", () => {
    it("maps to cwd_changed (from the event's location) + git_branch", () => {
      expect(
        mapOpenCodeEvent(ev("vcs.branch.updated", { branch: "feat/foo" }, "/repo/wt"), "/other"),
      ).toEqual([
        { kind: "cwd_changed", cwd: "/repo/wt" },
        { kind: "git_branch", branch: "feat/foo" },
      ]);
    });

    it("falls back to the plugin's own directory when the event has no location", () => {
      expect(mapOpenCodeEvent(ev("vcs.branch.updated", { branch: "main" }), "/fallback")).toEqual([
        { kind: "cwd_changed", cwd: "/fallback" },
        { kind: "git_branch", branch: "main" },
      ]);
    });

    it("emits only git_branch when no directory is known at all", () => {
      expect(mapOpenCodeEvent(ev("vcs.branch.updated", { branch: "main" }))).toEqual([
        { kind: "git_branch", branch: "main" },
      ]);
    });

    it("returns null for a missing or empty branch", () => {
      expect(mapOpenCodeEvent(ev("vcs.branch.updated", {}))).toBeNull();
      expect(mapOpenCodeEvent(ev("vcs.branch.updated", { branch: "" }))).toBeNull();
    });
  });

  describe("unhandled and 1.x-shaped events", () => {
    it("returns null for an unhandled event type", () => {
      expect(mapOpenCodeEvent(ev("model.updated", {}))).toBeNull();
    });

    it("returns null for malformed input", () => {
      expect(mapOpenCodeEvent(null)).toBeNull();
      expect(mapOpenCodeEvent(undefined)).toBeNull();
      expect(mapOpenCodeEvent({ type: 3, data: {} })).toBeNull();
      expect(mapOpenCodeEvent({ type: "session.execution.succeeded" })).toBeNull();
    });

    // The 1.x payload lived under `properties` — it must NOT be read any more.
    it("does not read 1.x `properties` payloads", () => {
      expect(mapOpenCodeEvent({ type: "session.idle", properties: { sessionID: "1" } })).toBeNull();
      expect(
        mapOpenCodeEvent({ type: "permission.asked", properties: { permission: "bash" } }),
      ).toBeNull();
    });

    // v2 has no server-side publisher for these 1.x events (see opencode.ts).
    it.each(["todo.updated", "session.diff", "tui.toast.show", "mcp.browser.open.failed"])(
      "does not map %s",
      (type) => {
        expect(
          mapOpenCodeEvent(
            ev(type, { content: "x", status: "pending", variant: "error", diff: [{ file: "a" }] }),
          ),
        ).toBeNull();
      },
    );
  });
});

// Issue: extend surfaced session statuses — opencode's own capability-parity
// test, mirroring forwarder-core.test.ts's "hook adapter emits capability
// parity" block for the three shell-hook adapters. opencode has no
// registered-hooks list to enumerate: the v2 event types mapOpenCodeEvent
// itself switches on ARE the "registered events", so this drives every one of
// them through the mapper directly. `promote_request` (the plugin's own tool,
// not an event type) is asserted separately below.
describe("mapOpenCodeEvent emits capability parity (issue: extend surfaced session statuses)", () => {
  function driveAll(): Set<string> {
    const state = createMapState();
    const kinds = new Set<string>();
    const events = [
      ev("session.execution.started", { sessionID: "m" }),
      ev("session.execution.succeeded", { sessionID: "m" }),
      ev("session.execution.failed", { sessionID: "m", error: { type: "E", message: "m" } }),
      // Issue #1700 — a failed tool call is its own kind (`tool_failure`),
      // distinct from the failed turn above (`stop_failure`). The name comes
      // from the call's own input.started event.
      ev("session.tool.input.started", { sessionID: "m", id: "call_1", name: "shell" }),
      ev("session.tool.failed", {
        sessionID: "m",
        id: "call_1",
        error: { type: "E", message: "m" },
      }),
      ev("session.retry.scheduled", { sessionID: "m", attempt: 1, error: { message: "x" } }),
      ev("session.step.ended", { sessionID: "m", files: ["a.ts"] }, "/repo"),
      ev("permission.asked", { action: "shell", resources: ["ls"] }),
      ev("permission.replied", {}),
      ev("vcs.branch.updated", { branch: "feat/foo" }, "/repo"),
      ev("session.compaction.started", { sessionID: "m" }),
      ev("session.compaction.ended", { sessionID: "m" }),
      ev("session.compaction.failed", { sessionID: "m", error: { message: "ctx too big" } }),
      ev("worktree.failed", { message: "boom" }),
      ev("session.created", { sessionID: "c", parentID: "m" }),
      ev("session.execution.succeeded", { sessionID: "c" }),
      ev("form.created", {
        form: { sessionID: "m", title: "Q", metadata: { kind: "question" }, fields: [] },
      }),
      ev("form.replied", { sessionID: "m" }),
    ];
    for (const event of events) {
      for (const msg of mapOpenCodeEvent(event, undefined, null, state) ?? []) {
        kinds.add(msg.kind as string);
      }
    }
    return kinds;
  }

  it("every handled event type's mapped kind(s) are declared in openCodeAdapter.emits", () => {
    for (const kind of driveAll()) {
      expect(openCodeAdapter.emits).toContain(kind);
    }
  });

  // Guards the other direction: nothing is advertised that the plugin can no
  // longer produce (1.x's notification/todo/session_diff, for instance).
  it("every kind in OPENCODE_EMITS (except the tool-sourced promote_request) is actually producible", () => {
    const producible = driveAll();
    // cwd_changed/git_branch also come from the tool hook, agent_session etc. from events above
    for (const kind of OPENCODE_EMITS) {
      if (kind === "promote_request" || kind === "review_gate" || kind === "session_diff") continue;
      expect(producible).toContain(kind);
    }
  });

  it("review_gate (opened by the plugin's permission gate, not mapped) is declared in emits", () => {
    expect(openCodeAdapter.emits).toContain("review_gate");
  });

  it("session_diff (derived in setup from step files + vcs.diff, not mapped) is declared in emits", () => {
    expect(openCodeAdapter.emits).toContain("session_diff");
  });

  it("promote_request (the plugin's own tool, not an event type) is declared in emits", () => {
    expect(openCodeAdapter.emits).toContain("promote_request");
  });

  it("tool.execute.after's message kinds (git_branch, cwd_changed) are declared in emits", () => {
    const cases = [
      { tool: "shell", input: { command: "git worktree add -b feat/x /path/wt main" } },
      { tool: "shell", input: { command: "git checkout feat/x" } },
    ];
    for (const input of cases) {
      const messages = mapToolExecuteAfter(input, "/tmp");
      if (messages === null) continue;
      for (const msg of messages) {
        expect(openCodeAdapter.emits).toContain(msg.kind);
      }
    }
  });
});
