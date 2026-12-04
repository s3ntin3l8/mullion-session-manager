import { describe, it, expect } from "vitest";
import {
  mapCodexEvent,
  mapCodexPostToolUse,
  mapCodexPreCompact,
  mapCodexPostCompact,
  mapCodexSubagentStart,
  mapCodexSubagentStop,
  mapCodexStop,
  mapCodexUserPromptSubmit,
} from "../../src/hooks/forwarder-core.mjs";

// Codex's hook mappers (mapCodex*).
//
// Split out of forwarder-core.test.ts (#3704), which keeps the stdin parser,
// the message builder, the reply formatters and the adapters' emits-parity
// check; the mappers' inferred-type casts are in helpers/forwarder-mappers.ts.

describe("mapCodexStop", () => {
  it("always maps to a done progress message", () => {
    expect(mapCodexStop()).toEqual({ kind: "progress", phase: "done" });
  });

  // Issue #1230 — codex's Stop hook carries `last_assistant_message` as a
  // required (nullable) field, confirmed live against installed codex-cli
  // 0.154.0 (a real `codex exec` session, captured via a scratch CODEX_HOME
  // + --dangerously-bypass-hook-trust). Never forwarded before this issue.
  it("forwards a string last_assistant_message the same way mapClaudeCodeStop does", () => {
    expect(mapCodexStop({ last_assistant_message: "All done." })).toEqual({
      kind: "progress",
      phase: "done",
      lastAssistantMessage: "All done.",
    });
  });

  it("omits lastAssistantMessage when last_assistant_message is null (the field's own nullable-but-required shape)", () => {
    expect(mapCodexStop({ last_assistant_message: null })).toEqual({
      kind: "progress",
      phase: "done",
    });
  });

  it("omits lastAssistantMessage when the payload is missing entirely", () => {
    expect(mapCodexStop(undefined)).toEqual({ kind: "progress", phase: "done" });
  });
});

describe("mapCodexPostToolUse (issue #252, live-verified against a real apply_patch firing — issue #846)", () => {
  it("matches the EXACT raw payload captured from a live codex-cli 0.149.0 apply_patch PostToolUse firing (issue #846)", () => {
    // Captured verbatim (only the path was scratch-dir-specific) via a
    // throwaway $CODEX_HOME + --dangerously-bypass-hook-trust, per this
    // repo's established live-verification bar — never shipped, only used
    // to settle this payload shape. Two things this settles that the old
    // "unverified" version of this suite could only guess at:
    // `tool_input.command` really is a plain string (not the argv-array
    // shape `{"command":["apply_patch", "..."]}` the model's OWN tool-call
    // instructions — embedded in the binary — describe; that shape is how
    // the model INVOKES the tool, not what the hook receives), and
    // `tool_name` really is the bare string `"apply_patch"` (so the
    // adapter's `matcher: "apply_patch"` registration does fire).
    expect(
      mapCodexPostToolUse({
        cwd: "/tmp/codex-verify-project",
        hook_event_name: "PostToolUse",
        model: "gpt-5.6-terra",
        permission_mode: "default",
        session_id: "01a04533-ce78-7181-a960-f078df6ad689",
        tool_name: "apply_patch",
        tool_input: {
          command:
            "*** Begin Patch\n*** Update File: /tmp/codex-verify-project/sample.txt\n@@\n-hello world\n+hello mullion\n*** End Patch",
        },
        tool_response: {},
        tool_use_id: "call_0",
        transcript_path: null,
        turn_id: "turn_0",
      }),
    ).toEqual([
      { kind: "file_change", path: "/tmp/codex-verify-project/sample.txt", action: "modify" },
    ]);
  });

  it("rewrites the path to the rename target for a captured live rename payload (*** Update File: <old> followed by *** Move to: <new>, issue #846)", () => {
    // Also captured live (second turn, same session) — confirms Codex's own
    // apply_patch grammar's `change_move?` production: a rename patch is
    // "*** Update File: <old>" immediately followed by "*** Move to: <new>",
    // NOT a dedicated "*** Rename File" verb. Before this fix, the old
    // regex only matched the first line, silently reporting every rename as
    // a `modify` on the OLD path — the new path never surfaced at all.
    expect(
      mapCodexPostToolUse({
        tool_name: "apply_patch",
        tool_input: {
          command:
            "*** Begin Patch\n*** Update File: sample.txt\n*** Move to: renamed.txt\n@@\n-hello mullion\n+hello mullion\n*** End Patch",
        },
      }),
    ).toEqual([{ kind: "file_change", path: "renamed.txt", action: "modify" }]);
  });

  it("ignores a 'Move to' line with no preceding entry (defensive — Codex's own grammar guarantees this never happens, but don't crash if it did)", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "apply_patch",
        tool_input: { command: "*** Begin Patch\n*** Move to: orphan.txt\n*** End Patch" },
      }),
    ).toEqual([]);
  });

  it("does not let a 'Move to' line rewrite an Add/Delete entry — only the immediately preceding Update can be renamed (self-review, issue #846)", () => {
    // A "Move to" can never legitimately follow an Add/Delete per Codex's
    // grammar, but this is agent-controlled text being parsed, not a
    // guarantee the parser gets to trust — confirm the entry stays
    // untouched (Add's path/action unchanged) rather than being silently
    // rewritten to the "Move to" target.
    expect(
      mapCodexPostToolUse({
        tool_name: "apply_patch",
        tool_input: {
          command:
            "*** Begin Patch\n*** Add File: new.txt\n+hi\n*** Move to: hijacked.txt\n*** End Patch",
        },
      }),
    ).toEqual([{ kind: "file_change", path: "new.txt", action: "create" }]);
  });

  it("rewrites only the correct file's entry in a multi-file patch (Add, then a renamed Update, then Delete) — the rename does not leak onto a DIFFERENT file's entry (self-review, issue #846)", () => {
    const command = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+hi",
      "*** Update File: b.txt",
      "*** Move to: c.txt",
      "@@",
      "-old",
      "+new",
      "*** Delete File: d.txt",
      "*** End Patch",
    ].join("\n");
    expect(mapCodexPostToolUse({ tool_name: "apply_patch", tool_input: { command } })).toEqual([
      { kind: "file_change", path: "a.txt", action: "create" },
      { kind: "file_change", path: "c.txt", action: "modify" },
      { kind: "file_change", path: "d.txt", action: "delete" },
    ]);
  });

  it("extracts a single Update File as a modify", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "apply_patch",
        tool_input: {
          command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch",
        },
      }),
    ).toEqual([{ kind: "file_change", path: "src/a.ts", action: "modify" }]);
  });

  it("extracts multiple files from one patch, mapping each header verb to its action", () => {
    const command = [
      "*** Begin Patch",
      "*** Add File: src/new.ts",
      "+content",
      "*** Update File: src/existing.ts",
      "@@",
      "-old",
      "+new",
      "*** Delete File: src/gone.ts",
      "*** End Patch",
    ].join("\n");
    expect(mapCodexPostToolUse({ tool_name: "apply_patch", tool_input: { command } })).toEqual([
      { kind: "file_change", path: "src/new.ts", action: "create" },
      { kind: "file_change", path: "src/existing.ts", action: "modify" },
      { kind: "file_change", path: "src/gone.ts", action: "delete" },
    ]);
  });

  it("returns an empty array for a non-apply_patch tool", () => {
    expect(mapCodexPostToolUse({ tool_name: "shell", tool_input: { command: "ls" } })).toEqual([]);
  });

  it("returns an empty array when tool_input.command has no recognizable header (defensive — a malformed/unexpected patch shouldn't throw)", () => {
    expect(
      mapCodexPostToolUse({ tool_name: "apply_patch", tool_input: { command: "no headers here" } }),
    ).toEqual([]);
  });

  it("returns an empty array when tool_input.command is missing entirely", () => {
    expect(mapCodexPostToolUse({ tool_name: "apply_patch", tool_input: {} })).toEqual([]);
    expect(mapCodexPostToolUse({ tool_name: "apply_patch" })).toEqual([]);
  });
});

describe("mapCodexPostToolUse Bash (issue: sidebar worktree detection)", () => {
  it("returns git_branch + cwd_changed for a Bash git worktree add command", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "Bash",
        tool_input: { command: "git worktree add -b feat/foo /workspace/.worktrees/foo main" },
        cwd: "/workspace",
      }),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/workspace" },
      { kind: "git_branch", branch: "feat/foo", worktree: "/workspace/.worktrees/foo" },
    ]);
  });

  it("returns git_branch + cwd_changed for a Bash git checkout command", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "Bash",
        tool_input: { command: "git checkout feat/bar" },
        cwd: "/workspace",
      }),
    ).toEqual([
      { kind: "cwd_changed", cwd: "/workspace" },
      { kind: "git_branch", branch: "feat/bar" },
    ]);
  });

  it("returns cwd_changed alone for a Bash command that is not a worktree add or checkout", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        cwd: "/workspace",
      }),
    ).toEqual([{ kind: "cwd_changed", cwd: "/workspace" }]);
  });

  it("returns nothing when cwd is missing and command is not a worktree add", () => {
    expect(
      mapCodexPostToolUse({
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
    ).toEqual([]);
  });
});

describe("mapCodexEvent", () => {
  it("dispatches Stop and PostToolUse to their mappers", () => {
    expect(mapCodexEvent("Stop", {})).toEqual({ kind: "progress", phase: "done" });
    expect(
      mapCodexEvent("PostToolUse", {
        tool_name: "apply_patch",
        tool_input: { command: "*** Update File: a.ts" },
      }),
    ).toEqual([{ kind: "file_change", path: "a.ts", action: "modify" }]);
  });

  it("dispatches PostToolUse with Bash tool to worktree/cwd detection", () => {
    const result = mapCodexEvent("PostToolUse", {
      tool_name: "Bash",
      tool_input: { command: "git worktree add -b fix /tmp/wt" },
      cwd: "/repo",
    });
    expect(result).toEqual([
      { kind: "cwd_changed", cwd: "/repo" },
      { kind: "git_branch", branch: "fix", worktree: "/tmp/wt" },
    ]);
  });

  it("returns null for an event Codex has no hook for (e.g. Notification — doesn't exist for Codex)", () => {
    expect(mapCodexEvent("Notification", {})).toBeNull();
  });

  it("returns null for PreToolUse (Codex has no such hook) and dispatches PermissionRequest to review_gate (issue #264)", () => {
    expect(mapCodexEvent("PreToolUse", {})).toBeNull();
    expect(
      mapCodexEvent("PermissionRequest", {
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      }),
      // Prefixed with the tool name and length-bounded via summarizeToolCall
      // (concurrent-gates investigation), same shape as the Claude Code
      // path — see the "unbounded gatePrompt" test below for the truncation
      // case this previously missed.
    ).toEqual({ kind: "review_gate", state: "waiting", prompt: "Bash: npm test" });
  });

  it("truncates a long Codex command the same way the Claude Code path does (concurrent-gates investigation)", () => {
    const longCommand = "x".repeat(250);
    const result = mapCodexEvent("PermissionRequest", {
      tool_name: "Bash",
      tool_input: { command: longCommand },
    });
    expect(result.kind).toBe("review_gate");
    expect(result.state).toBe("waiting");
    expect(result.prompt).toBe(`Bash: ${"x".repeat(200)}…`);
  });

  it("dispatches UserPromptSubmit to turn_start (issue: extend surfaced session statuses — previously a generic notification)", () => {
    expect(mapCodexEvent("UserPromptSubmit", { prompt: "fix the bug" })).toEqual({
      kind: "turn_start",
    });
  });
});

describe("mapCodexUserPromptSubmit (issue: extend surfaced session statuses)", () => {
  it("maps to turn_start with no fields", () => {
    // Takes no parameters (unlike Claude Code's own UserPromptSubmit
    // dispatch, this one never needed the raw payload) — CodeQL flagged an
    // earlier revision of both this test and its call site in
    // mapCodexEvent for passing a superfluous argument here.
    expect(mapCodexUserPromptSubmit()).toEqual({ kind: "turn_start" });
  });
});

describe("mapCodexPreCompact / mapCodexPostCompact (issue: extend surfaced session statuses)", () => {
  it("extracts trigger when present", () => {
    expect(mapCodexPreCompact({ trigger: "manual" })).toEqual({
      kind: "compact",
      state: "started",
      trigger: "manual",
    });
    expect(mapCodexPostCompact({ trigger: "auto" })).toEqual({
      kind: "compact",
      state: "finished",
      trigger: "auto",
    });
  });

  it("omits trigger when absent or invalid", () => {
    expect(mapCodexPreCompact({})).toEqual({ kind: "compact", state: "started" });
    expect(mapCodexPostCompact({ trigger: "bogus" })).toEqual({
      kind: "compact",
      state: "finished",
    });
  });
});

describe("mapCodexSubagentStart / mapCodexSubagentStop (issue: extend surfaced session statuses)", () => {
  it("extracts agentType on start when present", () => {
    expect(mapCodexSubagentStart({ agent_type: "review" })).toEqual({
      kind: "subagent",
      state: "started",
      agentType: "review",
    });
  });

  it("omits agentType on start when absent", () => {
    expect(mapCodexSubagentStart({})).toEqual({ kind: "subagent", state: "started" });
  });

  it("extracts summary from last_assistant_message on stop when present", () => {
    expect(mapCodexSubagentStop({ last_assistant_message: "Done." })).toEqual({
      kind: "subagent",
      state: "finished",
      summary: "Done.",
    });
  });

  it("omits summary on stop when last_assistant_message is absent or null", () => {
    expect(mapCodexSubagentStop({})).toEqual({ kind: "subagent", state: "finished" });
    expect(mapCodexSubagentStop({ last_assistant_message: null })).toEqual({
      kind: "subagent",
      state: "finished",
    });
  });
});

describe("mapCodexEvent — agent-attribution envelope (Phase 5, Track A)", () => {
  it("stamps agentId/agentType onto subagent messages from SubagentStart/SubagentStop, confirmed live to carry those fields (issue: extend surfaced session statuses)", () => {
    expect(mapCodexEvent("SubagentStart", { agent_id: "sub-1", agent_type: "review" })).toEqual({
      kind: "subagent",
      state: "started",
      agentType: "review",
      agentId: "sub-1",
    });
    expect(mapCodexEvent("SubagentStop", { agent_id: "sub-1", agent_type: "review" })).toEqual({
      kind: "subagent",
      state: "finished",
      agentId: "sub-1",
      agentType: "review",
    });
  });

  it("stamps agentId/agentType onto a file_change from apply_patch when the payload carries them (a subagent-caused edit)", () => {
    expect(
      mapCodexEvent("PostToolUse", {
        tool_name: "apply_patch",
        tool_input: { command: "*** Update File: a.ts" },
        agent_id: "sub-1",
        agent_type: "review",
      }),
    ).toEqual([
      {
        kind: "file_change",
        path: "a.ts",
        action: "modify",
        agentId: "sub-1",
        agentType: "review",
      },
    ]);
  });

  it("dispatches PreCompact/PostCompact to the compact mapper", () => {
    expect(mapCodexEvent("PreCompact", { trigger: "auto" })).toEqual({
      kind: "compact",
      state: "started",
      trigger: "auto",
    });
    expect(mapCodexEvent("PostCompact", {})).toEqual({ kind: "compact", state: "finished" });
  });
});
