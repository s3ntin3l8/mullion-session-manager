import { describe, it, expect } from "vitest";
import {
  mapClaudeCodeElicitation,
  mapClaudeCodeElicitationResult,
  mapClaudeCodeNotification,
  mapClaudeCodePermissionDenied,
  mapClaudeCodePermissionRequest,
  mapClaudeCodePostToolUse,
  mapClaudeCodePostToolUseFailure,
  mapClaudeCodePreCompact,
  mapClaudeCodePostCompact,
  mapClaudeCodeExitPlanMode,
  mapClaudeCodeSessionEnd,
  mapClaudeCodeSessionStart,
  mapClaudeCodeStop,
  mapClaudeCodeSubagentStart,
  mapClaudeCodeSubagentStop,
  mapClaudeCodeUserPromptSubmit,
} from "../../src/hooks/forwarder-core.mjs";
import { mapClaudeCodeEvent } from "./helpers/forwarder-mappers.js";

// Claude Code's hook mappers (mapClaudeCode*): every Claude Code hook event
// and the session-status messages it maps to.
//
// Split out of forwarder-core.test.ts (#3704), which keeps the stdin parser,
// the message builder, the reply formatters and the adapters' emits-parity
// check; the mappers' inferred-type casts are in helpers/forwarder-mappers.ts.

describe("mapClaudeCodeNotification", () => {
  it("maps the message field to the notification body", () => {
    expect(mapClaudeCodeNotification({ message: "Waiting for input" })).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "Waiting for input",
    });
  });

  it("falls back to an empty body when message is missing", () => {
    expect(mapClaudeCodeNotification({})).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "",
    });
  });

  it("maps an idle_prompt notification to progress:done instead of a notification message", () => {
    expect(
      mapClaudeCodeNotification({ notification_type: "idle_prompt", message: "Claude is waiting" }),
    ).toEqual({ kind: "progress", phase: "done", source: "idle_prompt" });
  });
});

describe("mapClaudeCodeStop", () => {
  it("maps to a done progress message with optional enriched fields", () => {
    expect(mapClaudeCodeStop({})).toEqual({ kind: "progress", phase: "done" });
  });

  it("includes lastAssistantMessage and backgroundTasks when present", () => {
    expect(
      mapClaudeCodeStop({
        last_assistant_message: "Done!",
        background_tasks: [],
      }),
    ).toEqual({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "Done!",
      backgroundTasks: [],
    });
  });

  // Issue #1735 — `session_crons` is Claude Code's own list of the
  // scheduled wakeups that will wake this session later (CronCreate,
  // ScheduleWakeup, /loop), empty when none are scheduled. It is what
  // separates "the worker is done" from "the worker is about to keep
  // working".
  it("reports wakeupsPending from session_crons", () => {
    expect(mapClaudeCodeStop({ session_crons: [] })).toEqual({
      kind: "progress",
      phase: "done",
      wakeupsPending: false,
    });
    expect(mapClaudeCodeStop({ session_crons: [{ id: "cron-1" }] })).toEqual({
      kind: "progress",
      phase: "done",
      wakeupsPending: true,
    });
  });

  it("omits wakeupsPending when the payload carries no session_crons", () => {
    // An absent field must not be read as "there is a wakeup coming" —
    // the field is optional upstream.
    const message = mapClaudeCodeStop({});
    expect(Object.hasOwn(message as object, "wakeupsPending")).toBe(false);
  });
});

describe("mapClaudeCodePostToolUse", () => {
  it("maps a Write tool call to [file_change, tool_done]", () => {
    expect(
      mapClaudeCodePostToolUse({ tool_name: "Write", tool_input: { file_path: "/repo/a.ts" } }),
    ).toEqual([
      { kind: "file_change", path: "/repo/a.ts", action: "modify" },
      { kind: "tool_done", tool: "Write" },
    ]);
  });

  it("maps an Edit tool call to [file_change, tool_done]", () => {
    expect(
      mapClaudeCodePostToolUse({ tool_name: "Edit", tool_input: { file_path: "/repo/b.ts" } }),
    ).toEqual([
      { kind: "file_change", path: "/repo/b.ts", action: "modify" },
      { kind: "tool_done", tool: "Edit" },
    ]);
  });

  it("falls back to notebook_path for NotebookEdit", () => {
    expect(
      mapClaudeCodePostToolUse({
        tool_name: "NotebookEdit",
        tool_input: { notebook_path: "/repo/nb.ipynb" },
      }),
    ).toEqual([
      { kind: "file_change", path: "/repo/nb.ipynb", action: "modify" },
      { kind: "tool_done", tool: "NotebookEdit" },
    ]);
  });

  // Fix: status-clearing-semantics — every completed tool call now also
  // reports a bare tool_done (the forward-progress evidence that releases a
  // pending permission_request/plan_ready for that tool), even when there's
  // no file_change/git_branch to report alongside it.
  it("returns a bare tool_done for a non-file, non-Bash tool", () => {
    expect(
      mapClaudeCodePostToolUse({ tool_name: "View", tool_input: { path: "/repo/a.ts" } }),
    ).toEqual({ kind: "tool_done", tool: "View" });
  });

  it("returns [git_branch, tool_done] when the Bash command creates a worktree", () => {
    expect(
      mapClaudeCodePostToolUse({
        tool_name: "Bash",
        tool_input: { command: "git worktree add -b feat/foo /tmp/foo main" },
      }),
    ).toEqual([
      { kind: "git_branch", branch: "feat/foo", worktree: "/tmp/foo" },
      { kind: "tool_done", tool: "Bash" },
    ]);
  });

  it("returns [git_branch, tool_done] when the Bash command is a plain git checkout", () => {
    expect(
      mapClaudeCodePostToolUse({
        tool_name: "Bash",
        tool_input: { command: "git checkout feat/bar" },
      }),
    ).toEqual([
      { kind: "git_branch", branch: "feat/bar" },
      { kind: "tool_done", tool: "Bash" },
    ]);
  });

  it("returns a bare tool_done for a Bash command that is not a worktree add or checkout", () => {
    expect(mapClaudeCodePostToolUse({ tool_name: "Bash", tool_input: { command: "ls" } })).toEqual({
      kind: "tool_done",
      tool: "Bash",
    });
  });

  it("returns a bare tool_done when tool_input has no usable path", () => {
    expect(mapClaudeCodePostToolUse({ tool_name: "Write", tool_input: {} })).toEqual({
      kind: "tool_done",
      tool: "Write",
    });
  });

  it("returns a bare tool_done when tool_input is missing entirely", () => {
    expect(mapClaudeCodePostToolUse({ tool_name: "Write" })).toEqual({
      kind: "tool_done",
      tool: "Write",
    });
  });

  it("returns null when tool_name itself is missing (nothing to tag a tool_done with)", () => {
    expect(mapClaudeCodePostToolUse({ tool_input: { file_path: "/repo/a.ts" } })).toBeNull();
  });

  // Issue #903 — TodoWrite forwarding: one `todo` message per call, not one
  // per todo item (the panel only ever needs the CURRENT task).
  describe("TodoWrite (issue #903)", () => {
    it("prefers the in_progress todo over an earlier pending one", () => {
      expect(
        mapClaudeCodePostToolUse({
          tool_name: "TodoWrite",
          tool_input: {
            todos: [
              { content: "Write tests", status: "pending" },
              { content: "Wire the adapter", status: "in_progress" },
            ],
          },
        }),
      ).toEqual([
        { kind: "todo", content: "Wire the adapter", status: "in_progress" },
        { kind: "tool_done", tool: "TodoWrite" },
      ]);
    });

    it("falls back to the first pending todo when none is in_progress", () => {
      expect(
        mapClaudeCodePostToolUse({
          tool_name: "TodoWrite",
          tool_input: {
            todos: [
              { content: "Already done", status: "completed" },
              { content: "Write tests", status: "pending" },
              { content: "Ship it", status: "pending" },
            ],
          },
        }),
      ).toEqual([
        { kind: "todo", content: "Write tests", status: "pending" },
        { kind: "tool_done", tool: "TodoWrite" },
      ]);
    });

    it("falls back to the last entry (a completion signal, not a task) when every todo is completed (Hermes review)", () => {
      // Without this fallback, sessionContextMap on the frontend had no way
      // to learn the in-progress task it was showing had actually finished —
      // it kept displaying the stale content until an unrelated later event
      // happened to override it. A `todo` message with a non-active status
      // is what lets it clear that context instead of a new task to display.
      expect(
        mapClaudeCodePostToolUse({
          tool_name: "TodoWrite",
          tool_input: { todos: [{ content: "Done", status: "completed" }] },
        }),
      ).toEqual([
        { kind: "todo", content: "Done", status: "completed" },
        { kind: "tool_done", tool: "TodoWrite" },
      ]);
    });

    it("returns a bare tool_done when tool_input has no todos array", () => {
      expect(mapClaudeCodePostToolUse({ tool_name: "TodoWrite", tool_input: {} })).toEqual({
        kind: "tool_done",
        tool: "TodoWrite",
      });
    });
  });
});

describe("mapClaudeCodeEvent", () => {
  it("dispatches notification/stop/posttooluse/pretooluse/sessionstart to their mappers", () => {
    expect(mapClaudeCodeEvent("Notification", { message: "hi" })).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "hi",
    });
    expect(mapClaudeCodeEvent("Stop", {})).toEqual({ kind: "progress", phase: "done" });
    expect(
      mapClaudeCodeEvent("PostToolUse", { tool_name: "Write", tool_input: { file_path: "x" } }),
    ).toEqual([
      { kind: "file_change", path: "x", action: "modify" },
      { kind: "tool_done", tool: "Write" },
    ]);
    // PreToolUse has no gate anymore (issue #264 rescope): it only observes.
    expect(
      mapClaudeCodeEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }),
    ).toEqual({ kind: "tool_start", tool: "Bash", summary: "ls" });
    // A tool with no guaranteed end signal never starts one.
    expect(mapClaudeCodeEvent("PreToolUse", { tool_name: "Read" })).toBeNull();
    expect(mapClaudeCodeEvent("SessionStart", { source: "startup" })).toEqual({
      kind: "session_start",
      source: "startup",
    });
  });

  it("dispatches PermissionRequest to review_gate — the permission-approval channel (issue #264), not a fire-and-forget notification", () => {
    expect(
      mapClaudeCodeEvent("PermissionRequest", {
        tool_name: "Bash",
        tool_input: { command: "npm install" },
      }),
    ).toEqual({
      kind: "review_gate",
      state: "waiting",
      prompt: "Bash: npm install",
    });
  });

  it("dispatches StopFailure to the stop_failure mapper", () => {
    expect(
      mapClaudeCodeEvent("StopFailure", { error: "rate_limit", error_details: "429" }),
    ).toEqual({
      kind: "stop_failure",
      error: "rate_limit",
      errorDetails: "429",
      errorType: "rate_limit",
    });
  });

  it("dispatches PostToolUseFailure to the tool_failure mapper", () => {
    expect(
      mapClaudeCodeEvent("PostToolUseFailure", {
        tool_name: "Bash",
        error: "exit code 1",
        tool_input: { command: "npm test" },
      }),
    ).toEqual({
      kind: "tool_failure",
      tool: "Bash",
      error: "exit code 1",
      summary: "Bash: npm test",
    });
  });

  // Phase 5 (Track A) — per Hermes review feedback on #414: the stamping
  // pipeline from a raw Claude Code payload through to the mapped message
  // was previously only exercised with empty `{}` payloads (no agent_id/
  // agent_type to stamp). This exercises the real path: a PostToolUseFailure
  // fired inside a subagent carries agent_id/agent_type on the payload
  // itself (verified empirically against a live subagent invocation — see
  // docs/agent-hooks.md's "Agent-attribution envelope" section), and
  // mapClaudeCodeEvent must stamp both onto the resulting tool_failure
  // message via applyAgentEnvelope.
  it("stamps agentId/agentType from the payload onto an attributable message (agent-attribution envelope)", () => {
    expect(
      mapClaudeCodeEvent("PostToolUseFailure", {
        tool_name: "Bash",
        error: "exit code 1",
        agent_id: "sub-1",
        agent_type: "Explore",
      }),
    ).toEqual({
      kind: "tool_failure",
      tool: "Bash",
      error: "exit code 1",
      summary: "Bash",
      agentId: "sub-1",
      agentType: "Explore",
    });
  });

  it("does not stamp agentId/agentType onto a non-attributable message kind (tool_done)", () => {
    // PostToolUse on a non-file tool maps to a bare tool_done — not one of
    // AGENT_ATTRIBUTABLE_KINDS — so the envelope must be a no-op even when
    // the payload carries agent_id/agent_type.
    expect(
      mapClaudeCodeEvent("PostToolUse", {
        tool_name: "Read",
        agent_id: "sub-1",
        agent_type: "Explore",
      }),
    ).toEqual({ kind: "tool_done", tool: "Read" });
  });

  // Issue #441 — applyAgentEnvelope's array branch (mapClaudeCodePostToolUse
  // returns [file_change, tool_done] for a file-editing tool) had no test
  // exercising a real agent_id/agent_type payload; only the single-message
  // branch was pinned above. Confirms per-element stamping: file_change is
  // attributable and gets stamped, tool_done sits right next to it in the
  // same array and must NOT.
  it("stamps only the file_change element of a [file_change, tool_done] array, never the sibling tool_done", () => {
    expect(
      mapClaudeCodeEvent("PostToolUse", {
        tool_name: "Write",
        tool_input: { file_path: "/repo/a.ts" },
        agent_id: "subagent-test-id-1",
        agent_type: "Explore",
      }),
    ).toEqual([
      {
        kind: "file_change",
        path: "/repo/a.ts",
        action: "modify",
        agentId: "subagent-test-id-1",
        agentType: "Explore",
      },
      { kind: "tool_done", tool: "Write" },
    ]);
  });

  // Independent review finding on #414 — mapClaudeCodeSubagentStart
  // deliberately drops an EMPTY agent_type via its own truthy check (see
  // that function), but withAgentEnvelope independently re-extracted
  // agent_type from the same raw payload with only a `typeof === "string"`
  // check, silently undoing the mapper's own drop by re-stamping
  // `agentType: ""` right back onto the message. Locks in the fix: an
  // empty agent_id/agent_type is never stamped, full stop, regardless of
  // what a specific mapper already decided.
  it("never stamps an empty agent_id/agent_type, even onto a message the mapper didn't already touch", () => {
    expect(mapClaudeCodeEvent("SubagentStart", { agent_type: "" })).toEqual({
      kind: "subagent",
      state: "started",
    });
    expect(
      mapClaudeCodeEvent("PostToolUseFailure", {
        tool_name: "Bash",
        error: "x",
        agent_id: "",
        agent_type: "",
      }),
    ).toEqual({ kind: "tool_failure", tool: "Bash", error: "x", summary: "Bash" });
  });

  it("dispatches SessionEnd to the session_end mapper", () => {
    expect(mapClaudeCodeEvent("SessionEnd", { reason: "clear" })).toEqual({
      kind: "session_end",
      reason: "clear",
    });
  });

  it("dispatches PreToolUse with ExitPlanMode to the plan_ready mapper", () => {
    expect(
      mapClaudeCodeEvent("PreToolUse", {
        tool_name: "ExitPlanMode",
        tool_input: { plan: "## Refactor\n1. Extract module" },
      }),
    ).toEqual({
      kind: "plan_ready",
      plan: "## Refactor\n1. Extract module",
    });
  });

  it("maps PreToolUse for a tool with an end signal to tool_start, with a short Bash summary", () => {
    const command = `npm test \\\n  --coverage ${"x".repeat(100)}`;
    const mapped = mapClaudeCodeEvent("PreToolUse", {
      tool_name: "Bash",
      tool_input: { command },
    }) as unknown as { summary: string };
    expect(mapped).toMatchObject({ kind: "tool_start", tool: "Bash" });
    expect(mapped.summary).toHaveLength(80);
    expect(mapped.summary).not.toContain("\n");
    expect(mapClaudeCodeEvent("PreToolUse", { tool_name: "mcp__x__y" })).toEqual({
      kind: "tool_start",
      tool: "mcp__x__y",
    });
  });

  it("returns null for an unrecognized kind", () => {
    expect(mapClaudeCodeEvent("SomeFutureKind", {})).toBeNull();
  });

  it("dispatches UserPromptSubmit/PreCompact/PostCompact/SubagentStart/SubagentStop/PermissionDenied/Elicitation/ElicitationResult to their mappers", () => {
    expect(mapClaudeCodeEvent("UserPromptSubmit", { prompt: "fix the bug" })).toEqual({
      kind: "turn_start",
    });
    expect(mapClaudeCodeEvent("PreCompact", { trigger: "auto" })).toEqual({
      kind: "compact",
      state: "started",
      trigger: "auto",
    });
    expect(mapClaudeCodeEvent("PostCompact", {})).toEqual({ kind: "compact", state: "finished" });
    expect(mapClaudeCodeEvent("SubagentStart", { agent_type: "Explore" })).toEqual({
      kind: "subagent",
      state: "started",
      agentType: "Explore",
    });
    expect(mapClaudeCodeEvent("SubagentStop", {})).toEqual({ kind: "subagent", state: "finished" });
    expect(mapClaudeCodeEvent("PermissionDenied", {})).toEqual({ kind: "permission_resolved" });
    expect(mapClaudeCodeEvent("Elicitation", { server: "my-mcp" })).toEqual({
      kind: "elicitation",
      state: "started",
      server: "my-mcp",
    });
    expect(mapClaudeCodeEvent("ElicitationResult", {})).toEqual({
      kind: "elicitation",
      state: "finished",
    });
  });
});

describe("mapClaudeCodeSessionStart (issue #271)", () => {
  it("maps to session_start with source when present", () => {
    expect(mapClaudeCodeSessionStart({ source: "resume" })).toEqual({
      kind: "session_start",
      source: "resume",
    });
  });

  it("maps to a bare session_start message when source is absent", () => {
    expect(mapClaudeCodeSessionStart({})).toEqual({ kind: "session_start" });
  });

  it("always maps to session_start even with arbitrary payload", () => {
    expect(mapClaudeCodeSessionStart()).toEqual({ kind: "session_start" });
  });
});

describe("mapClaudeCodePermissionRequest", () => {
  // Issue #264 rescope — PermissionRequest now maps to review_gate (the
  // blocking permission-approval channel), not a fire-and-forget
  // permission_request notification, for every tool except AskUserQuestion
  // (see below). `prompt` reuses the same summarizeToolCall formatting the
  // old permission_request's `summary` field did.
  it("extracts a review_gate prompt from the permission request payload", () => {
    expect(
      mapClaudeCodePermissionRequest({
        tool_name: "Bash",
        tool_input: { command: "rm -rf node_modules", description: "Clean up" },
      }),
    ).toEqual({ kind: "review_gate", state: "waiting", prompt: "Bash: rm -rf node_modules" });
  });

  it("falls back to just the tool name with no usable input detail", () => {
    expect(mapClaudeCodePermissionRequest({ tool_name: "Read", tool_input: {} })).toEqual({
      kind: "review_gate",
      state: "waiting",
      prompt: "Read",
    });
  });

  it("falls back to 'a tool' when tool_name is absent", () => {
    expect(mapClaudeCodePermissionRequest({})).toEqual({
      kind: "review_gate",
      state: "waiting",
      prompt: "a tool",
    });
  });

  // Hermes review, PR #675 — ExitPlanMode's PermissionRequest is no longer
  // suppressed HERE: this mapper is a stateless, per-invocation subprocess
  // with no view of `ctx.planState`, so it can't tell whether the PreToolUse
  // ExitPlanMode hook's own `plan_ready` already covered this dialog or
  // never fired at all. Self-review pass (issue #264 rescope) — ExitPlanMode
  // is deliberately EXEMPTED from the review_gate every other tool now maps
  // to: routing it through the new blocking gate would silently stall every
  // plan-mode approval, since hook-handlers.ts's dedup against a redundant
  // plan_ready only runs for the "permission_request" message kind (see that
  // handler's own PR #675 comment), and there's no equivalent dedup in the
  // "review_gate" handler. Plan approval already has its own resolution path
  // (the human working directly at the Claude Code terminal) and was never
  // meant to route through Mullion's remote-approval gate — see
  // test/services/pty-manager-hook-status.test.ts's "ExitPlanMode dedup" describe block
  // for that downstream behavior.
  it("maps ExitPlanMode to permission_request, not review_gate — dedup against plan_ready happens downstream, not here", () => {
    expect(
      mapClaudeCodePermissionRequest({
        tool_name: "ExitPlanMode",
        tool_input: { plan: "1. Fix the bug" },
      }),
    ).toEqual({ kind: "permission_request", tool: "ExitPlanMode", summary: "ExitPlanMode" });
  });

  // Fix: AskUserQuestion mislabelled (D3) — Claude Code has no dedicated
  // hook for AskUserQuestion, so PermissionRequest is the only signal this
  // tool ever produces; remapped to `question` so `awaiting_question`
  // ("Needs answer") is reachable instead of "Needs permission".
  describe("AskUserQuestion → question", () => {
    it("maps to a started question, with a truncated header when tool_input carries one", () => {
      expect(
        mapClaudeCodePermissionRequest({
          tool_name: "AskUserQuestion",
          tool_input: {
            questions: [
              { header: "Which approach should we take here today", question: "A or B?" },
            ],
          },
        }),
      ).toEqual({
        kind: "question",
        state: "started",
        header: "Which approach should we take …",
        summary: "AskUserQuestion",
      });
    });

    it("omits the header entirely when tool_input carries no usable questions array (unverified live shape — must not gate the message on it)", () => {
      expect(
        mapClaudeCodePermissionRequest({ tool_name: "AskUserQuestion", tool_input: {} }),
      ).toEqual({ kind: "question", state: "started", summary: "AskUserQuestion" });
    });

    it("omits the header when tool_input is absent entirely", () => {
      expect(mapClaudeCodePermissionRequest({ tool_name: "AskUserQuestion" })).toEqual({
        kind: "question",
        state: "started",
        summary: "AskUserQuestion",
      });
    });
  });

  it("every other tool_name still maps to review_gate", () => {
    expect(mapClaudeCodePermissionRequest({ tool_name: "WebFetch", tool_input: {} })).toEqual({
      kind: "review_gate",
      state: "waiting",
      prompt: "WebFetch",
    });
  });
});

describe("mapClaudeCodePostToolUseFailure", () => {
  it("extracts tool, error, and summary from the payload", () => {
    expect(
      mapClaudeCodePostToolUseFailure({
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        error: "Command exited with non-zero status code 1",
      }),
    ).toEqual({
      kind: "tool_failure",
      tool: "Bash",
      error: "Command exited with non-zero status code 1",
      summary: "Bash: npm test",
    });
  });

  it("falls back to just tool name without command detail", () => {
    expect(
      mapClaudeCodePostToolUseFailure({
        tool_name: "Edit",
        tool_input: {},
        error: "permission denied",
      }),
    ).toEqual({
      kind: "tool_failure",
      tool: "Edit",
      error: "permission denied",
      summary: "Edit",
    });
  });

  it("handles missing tool_name gracefully", () => {
    expect(mapClaudeCodePostToolUseFailure({ error: "something went wrong" })).toEqual({
      kind: "tool_failure",
      tool: "a tool",
      error: "something went wrong",
      summary: "a tool",
    });
  });
});

describe("mapClaudeCodeSessionEnd", () => {
  it("extracts the reason from the payload", () => {
    expect(mapClaudeCodeSessionEnd({ reason: "clear" })).toEqual({
      kind: "session_end",
      reason: "clear",
    });
  });

  it("maps a resume reason", () => {
    expect(mapClaudeCodeSessionEnd({ reason: "resume" })).toEqual({
      kind: "session_end",
      reason: "resume",
    });
  });

  it("handles empty payload gracefully", () => {
    expect(mapClaudeCodeSessionEnd({})).toEqual({ kind: "session_end", reason: "other" });
  });

  it("extracts exitCode when present", () => {
    expect(mapClaudeCodeSessionEnd({ reason: "crashed", exit_code: 1 })).toEqual({
      kind: "session_end",
      reason: "crashed",
      exitCode: 1,
    });
  });
});

describe("mapClaudeCodeUserPromptSubmit (issue: extend surfaced session statuses)", () => {
  it("maps to turn_start with no fields", () => {
    expect(mapClaudeCodeUserPromptSubmit()).toEqual({ kind: "turn_start" });
  });

  // Issue #1735 — Claude Code's `UserPromptSubmit` carries a `source` that
  // says who authored the turn. Without it a machine-woken turn is
  // byte-identical to a human's, and the reconciler's worker->review
  // transition fires MID-LOOP.
  it("carries the turn's source when Claude Code sends one", () => {
    expect(mapClaudeCodeUserPromptSubmit({ source: "loop_wakeup" })).toEqual({
      kind: "turn_start",
      promptSource: "loop_wakeup",
    });
    expect(mapClaudeCodeUserPromptSubmit({ source: "user" })).toEqual({
      kind: "turn_start",
      promptSource: "user",
    });
    // Task Master's own workers run through the non-interactive entrypoint.
    expect(mapClaudeCodeUserPromptSubmit({ source: "sdk" })).toEqual({
      kind: "turn_start",
      promptSource: "sdk",
    });
  });

  it("omits the source when Claude Code sends none", () => {
    // The field is still rolling out upstream ("Payloads may omit it while
    // the field rolls out"), so an absent source must stay ABSENT: the
    // latch treats an unknown source as "latch", and that is today's
    // behaviour.
    const message = mapClaudeCodeUserPromptSubmit({ prompt: "hi" });
    expect(message).toEqual({ kind: "turn_start" });
    expect(Object.hasOwn(message as object, "promptSource")).toBe(false);
  });

  it("ignores a non-string source", () => {
    expect(mapClaudeCodeUserPromptSubmit({ source: 42 })).toEqual({ kind: "turn_start" });
  });
});

describe("mapClaudeCodePreCompact / mapClaudeCodePostCompact", () => {
  it("maps PreCompact to compact: started, carrying the trigger", () => {
    expect(mapClaudeCodePreCompact({ trigger: "manual" })).toEqual({
      kind: "compact",
      state: "started",
      trigger: "manual",
    });
  });

  it("maps PreCompact without a recognized trigger to compact: started alone", () => {
    expect(mapClaudeCodePreCompact({})).toEqual({ kind: "compact", state: "started" });
  });

  it("maps PostCompact to compact: finished", () => {
    expect(mapClaudeCodePostCompact()).toEqual({ kind: "compact", state: "finished" });
  });
});

describe("mapClaudeCodeSubagentStart / mapClaudeCodeSubagentStop", () => {
  it("maps SubagentStart to subagent: started, carrying agentType", () => {
    expect(mapClaudeCodeSubagentStart({ agent_type: "Explore" })).toEqual({
      kind: "subagent",
      state: "started",
      agentType: "Explore",
    });
  });

  it("maps SubagentStart without an agentType to subagent: started alone", () => {
    expect(mapClaudeCodeSubagentStart({})).toEqual({ kind: "subagent", state: "started" });
  });

  it("maps SubagentStop to subagent: finished", () => {
    expect(mapClaudeCodeSubagentStop()).toEqual({ kind: "subagent", state: "finished" });
  });

  // Issue #428 — SubagentStop is the drain signal for a background
  // subagent's own outstanding work; mirrors mapClaudeCodeStop's own
  // background_tasks forwarding above.
  it("maps SubagentStop to subagent: finished with backgroundTasks when present", () => {
    const tasks = [{ id: "t1", type: "subagent", status: "completed", description: "Explore" }];
    expect(mapClaudeCodeSubagentStop({ background_tasks: tasks })).toEqual({
      kind: "subagent",
      state: "finished",
      backgroundTasks: tasks,
    });
  });

  it("maps SubagentStop with both last_assistant_message and background_tasks", () => {
    const tasks = [{ id: "t1", type: "shell", status: "running", description: "tail logs" }];
    expect(
      mapClaudeCodeSubagentStop({ last_assistant_message: "Done.", background_tasks: tasks }),
    ).toEqual({
      kind: "subagent",
      state: "finished",
      summary: "Done.",
      backgroundTasks: tasks,
    });
  });

  it("ignores non-array background_tasks on SubagentStop", () => {
    expect(mapClaudeCodeSubagentStop({ background_tasks: "not-an-array" })).toEqual({
      kind: "subagent",
      state: "finished",
    });
  });
});

describe("mapClaudeCodePermissionDenied", () => {
  it("maps to permission_resolved with no fields", () => {
    expect(mapClaudeCodePermissionDenied()).toEqual({ kind: "permission_resolved" });
  });
});

describe("mapClaudeCodeElicitation / mapClaudeCodeElicitationResult", () => {
  it("maps Elicitation to elicitation: started, carrying the server", () => {
    expect(mapClaudeCodeElicitation({ server: "my-mcp-server" })).toEqual({
      kind: "elicitation",
      state: "started",
      server: "my-mcp-server",
    });
  });

  it("maps Elicitation without a server to elicitation: started alone", () => {
    expect(mapClaudeCodeElicitation({})).toEqual({ kind: "elicitation", state: "started" });
  });

  it("maps ElicitationResult to elicitation: finished", () => {
    expect(mapClaudeCodeElicitationResult()).toEqual({ kind: "elicitation", state: "finished" });
  });
});

describe("mapClaudeCodeExitPlanMode", () => {
  it("extracts plan from the tool input", () => {
    expect(
      mapClaudeCodeExitPlanMode({
        tool_name: "ExitPlanMode",
        tool_input: { plan: "## Refactor\n1. Extract module" },
      }),
    ).toEqual({
      kind: "plan_ready",
      plan: "## Refactor\n1. Extract module",
    });
  });

  it("extracts filePath when present", () => {
    expect(
      mapClaudeCodeExitPlanMode({
        tool_name: "ExitPlanMode",
        tool_input: {
          plan: "## Refactor",
          plan_file_path: "/tmp/plans/refactor.md",
        },
      }),
    ).toEqual({
      kind: "plan_ready",
      plan: "## Refactor",
      filePath: "/tmp/plans/refactor.md",
    });
  });

  it("handles missing plan gracefully", () => {
    expect(mapClaudeCodeExitPlanMode({ tool_name: "ExitPlanMode", tool_input: {} })).toEqual({
      kind: "plan_ready",
      plan: "",
    });

    expect(mapClaudeCodeExitPlanMode({})).toEqual({
      kind: "plan_ready",
      plan: "",
    });
  });
});

describe("mapClaudeCodeStop — enriched", () => {
  it("maps to progress: done and includes lastAssistantMessage when present", () => {
    expect(
      mapClaudeCodeStop({ last_assistant_message: "I've completed the refactoring." }),
    ).toEqual({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "I've completed the refactoring.",
    });
  });

  it("maps to progress: done with background_tasks when present", () => {
    const tasks = [{ id: "t1", type: "shell", status: "running", description: "tail logs" }];
    expect(mapClaudeCodeStop({ background_tasks: tasks })).toEqual({
      kind: "progress",
      phase: "done",
      backgroundTasks: tasks,
    });
  });

  it("maps to progress: done with no extras when both fields are absent", () => {
    expect(mapClaudeCodeStop({})).toEqual({ kind: "progress", phase: "done" });
  });

  it("ignores non-string last_assistant_message", () => {
    expect(mapClaudeCodeStop({ last_assistant_message: 123 })).toEqual({
      kind: "progress",
      phase: "done",
    });
  });

  it("ignores non-array background_tasks", () => {
    expect(mapClaudeCodeStop({ background_tasks: "not-an-array" })).toEqual({
      kind: "progress",
      phase: "done",
    });
  });
});

describe("mapClaudeCodeNotification — idle_prompt detection", () => {
  it("maps an idle_prompt notification to progress: done instead of a notification message", () => {
    expect(
      mapClaudeCodeNotification({ notification_type: "idle_prompt", message: "Claude is waiting" }),
    ).toEqual({ kind: "progress", phase: "done", source: "idle_prompt" });
  });

  it("maps a permission_prompt notification to a regular notification (not idle)", () => {
    expect(
      mapClaudeCodeNotification({
        notification_type: "permission_prompt",
        message: "Needs approval",
      }),
    ).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "Needs approval",
    });
  });

  it("maps a generic notification without a type to a regular notification", () => {
    expect(mapClaudeCodeNotification({ message: "Something happened" })).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "Something happened",
    });
  });

  it("maps unknown notification types to a regular notification", () => {
    expect(
      mapClaudeCodeNotification({ notification_type: "auth_success", message: "Logged in" }),
    ).toEqual({
      kind: "notification",
      title: "Claude Code",
      body: "Logged in",
    });
  });
});
