import { describe, expect, it } from "vitest";
import {
  buildForwarderMessage,
  formatPostToolUseOutput,
  formatSessionStartOutput,
  mapGrokEvent,
  worktreeNudge,
} from "../../src/hooks/forwarder-core.mjs";
import { parseHookMessage } from "../../src/services/hook-protocol.js";
import { buildGrokHooks, grokAdapter } from "../../src/services/hook-adapters/grok.js";

// Payload shapes captured from grok 2.0.31, cut to the fields that are read.
const base = { cwd: "/repo", session_id: "s-1" };
const child = { ...base, session_id: "child-1", subagentType: "explore", agent_type: "explore" };
const cwd = { kind: "cwd_changed", cwd: "/repo", sessionId: "s-1" };
const tool = (tool_name: string, tool_input: object = {}) => ({ ...base, tool_name, tool_input });

describe("mapGrokEvent", () => {
  it.each<[string, string, object, object[] | null]>([
    [
      "session start",
      "SessionStart",
      { source: "new" },
      [{ kind: "session_start", source: "new" }],
    ],
    ["turn start", "UserPromptSubmit", {}, [{ kind: "turn_start" }]],
    [
      "turn end, with what is still running",
      "Stop",
      {
        reason: "end_turn",
        last_assistant_message: "ok",
        backgroundTasks: [{ id: "1", type: "shell" }],
        sessionCrons: [{ id: "2" }],
      },
      [
        {
          kind: "progress",
          phase: "done",
          lastAssistantMessage: "ok",
          backgroundTasks: [{ id: "1", type: "shell" }],
          wakeupsPending: true,
        },
      ],
    ],
    ["the Stop of a closing session", "Stop", { reason: "shutdown" }, []],
    [
      "an interrupted turn",
      "StopCancelled",
      { reason: "user_interrupt" },
      [{ kind: "progress", phase: "done" }],
    ],
    [
      "a rate limit",
      "StopFailure",
      { error: "rate_limit" },
      [{ kind: "stop_failure", error: "rate_limit", errorType: "rate_limit" }],
    ],
    [
      "a permission prompt",
      "Notification",
      { notification_type: "permission_prompt", message: "Tool permission requested" },
      [{ kind: "permission_request", tool: "a tool", summary: "Tool permission requested" }],
    ],
    [
      "the idle ping",
      "Notification",
      { notification_type: "idle_prompt" },
      [{ kind: "progress", phase: "done", source: "idle_prompt" }],
    ],
    ["task_complete", "Notification", { notification_type: "task_complete" }, []],
    [
      "any other notification",
      "Notification",
      { notification_type: "elicitation_dialog", message: "User question requested" },
      [{ kind: "notification", title: "Grok", body: "User question requested" }],
    ],
  ])("maps %s", (_name, kind, payload, expected) => {
    expect(mapGrokEvent(kind, { ...base, ...payload })).toEqual([cwd, ...(expected ?? [])]);
  });

  it.each<[string, object, object[]]>([
    ["write", { file_path: "a.txt" }, [{ kind: "file_change", path: "a.txt", action: "modify" }]],
    ["search_replace", { file_path: "b" }, [{ kind: "file_change", path: "b", action: "modify" }]],
    [
      "run_terminal_command",
      { command: "git checkout -b feat/x" },
      [{ kind: "git_branch", branch: "feat/x" }],
    ],
    [
      "todo_write",
      { todos: [{ id: "1", content: "first", status: "in_progress" }] },
      [{ kind: "todo", content: "first", status: "in_progress" }],
    ],
    ["ask_user_question", {}, []],
    ["web_fetch", {}, []],
  ])("maps the end of %s, releasing a permission prompt", (name, input, expected) => {
    const mapped = mapGrokEvent("PostToolUse", tool(name, input)) as Array<{ kind: string }>;
    expect(mapped.slice(0, 2)).toEqual([cwd, { kind: "permission_resolved" }]);
    expect(mapped.slice(2, -1)).toEqual(expected);
    expect(mapped.at(-1)?.kind).toBe("tool_done");
  });

  it("maps a question and a plan, and nothing for other tools about to run", () => {
    expect(mapGrokEvent("PreToolUse", tool("ask_user_question"))).toMatchObject([
      cwd,
      { kind: "question", state: "started" },
    ]);
    expect(mapGrokEvent("PreToolUse", tool("exit_plan_mode"))).toEqual([
      cwd,
      { kind: "plan_ready", plan: "" },
    ]);
    expect(mapGrokEvent("PreToolUse", tool("write"))).toEqual([cwd]);
  });

  it("keeps a subagent's own session events away from this session", () => {
    for (const kind of ["UserPromptSubmit", "Stop", "StopCancelled", "SessionEnd"]) {
      expect(mapGrokEvent(kind, child), kind).toBeNull();
    }
    expect(mapGrokEvent("Notification", { ...child, notification_type: "idle_prompt" })).toBeNull();
    // A prompt it raises does block the user.
    expect(
      mapGrokEvent("Notification", { ...child, notification_type: "permission_prompt" }),
    ).toMatchObject({ kind: "permission_request" });
  });

  it("credits a subagent's edits to it, without its conversation id", () => {
    const edit = { ...child, tool_name: "write", tool_input: { file_path: "a" } };
    expect(mapGrokEvent("PostToolUse", edit)).toContainEqual(
      expect.objectContaining({ kind: "file_change", agentId: "child-1", agentType: "explore" }),
    );
    expect(JSON.stringify(mapGrokEvent("PostToolUse", edit))).not.toContain("sessionId");
  });

  it("answers a stray worktree with the hint, and SessionStart with nothing", () => {
    const add = tool("run_terminal_command", { command: "git worktree add ../x -b x" });
    const hint = worktreeNudge("grok", "PostToolUse", add, true);
    expect(hint).toContain(".wt/<name>");
    expect(formatPostToolUseOutput("grok", hint)).toMatchObject({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hint },
    });
    expect(formatSessionStartOutput("grok", "guide")).toEqual({});
  });

  it("registers exactly the events that map, to valid messages of the declared kinds", () => {
    const payloads: Record<string, object[]> = {
      SessionStart: [{}],
      UserPromptSubmit: [{}],
      PreToolUse: [tool("ask_user_question"), tool("exit_plan_mode")],
      PostToolUse: [
        tool("write", { file_path: "a" }),
        tool("run_terminal_command", { command: "git switch x" }),
        tool("todo_write", { todos: [{ content: "a", status: "pending" }] }),
      ],
      PostToolUseFailure: [{ ...tool("web_fetch"), error: "boom" }],
      PermissionDenied: [tool("write")],
      Notification: [{ message: "hi" }, { notification_type: "permission_prompt" }],
      Stop: [{}],
      StopFailure: [{ error: "unknown" }],
      StopCancelled: [{}],
      SubagentStart: [child],
      SubagentStop: [child],
      PreCompact: [{ trigger: "auto" }],
      PostCompact: [{}],
      SessionEnd: [{}],
    };
    expect(Object.keys(buildGrokHooks("linux").hooks).sort()).toEqual(Object.keys(payloads).sort());
    const reached = new Set<string>();
    for (const [event, list] of Object.entries(payloads)) {
      for (const payload of list) {
        const mapped = buildForwarderMessage("grok", event, { ...base, ...payload });
        for (const message of [mapped].flat() as Array<{ kind: string }>) {
          reached.add(message.kind);
          expect(parseHookMessage(JSON.stringify(message)), event).toMatchObject({ ok: true });
        }
      }
    }
    expect([...reached].sort()).toEqual([...grokAdapter.emits].sort());
  });
});
