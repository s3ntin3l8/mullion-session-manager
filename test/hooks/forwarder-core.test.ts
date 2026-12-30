import { describe, it, expect, vi } from "vitest";
import {
  buildClaudeHookSettings,
  claudeCodeAdapter,
} from "../../src/services/hook-adapters/claude-code.js";
import { codexAdapter } from "../../src/services/hook-adapters/codex.js";
import { agyAdapter } from "../../src/services/hook-adapters/agy.js";
import {
  mcodeAdapter,
  buildMcodeHooksJson,
  buildMcodePermissionHooksJson,
} from "../../src/services/hook-adapters/mcode.js";
import {
  buildForwarderMessage,
  formatAgySessionStartOutput,
  formatClaudeCodeGateDecision,
  formatClaudeCodeSessionStartOutput,
  formatGateDecision,
  formatSessionStartOutput,
  mapCodexEvent,
  mapMcodeEvent,
  parseHookStdin,
  siblingsFor,
} from "../../src/hooks/forwarder-core.mjs";
import { mapAgyEvent, mapClaudeCodeEvent } from "./helpers/forwarder-mappers.js";
import type { MappedHookEvent } from "./helpers/forwarder-mappers.js";

describe("parseHookStdin (issue #174)", () => {
  it("parses a well-formed JSON object", () => {
    expect(parseHookStdin('{"a":1}')).toEqual({ a: 1 });
  });

  it("returns null for malformed JSON", () => {
    expect(parseHookStdin("not json")).toBeNull();
  });

  it("returns null for a JSON array", () => {
    expect(parseHookStdin("[1,2,3]")).toBeNull();
  });

  it("returns null for a bare JSON scalar", () => {
    expect(parseHookStdin("42")).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(parseHookStdin("")).toBeNull();
  });
});

// Hermes review, PR #466 — siblingsFor's drop+log branch is unreachable
// from any real mapper today (none produce a reply-eliciting kind as a
// sibling — see REPLY_ELICITING_KINDS's own comment), so it can only be
// exercised with a synthetic payload rather than through a real map*
// function. Moved here from forwarder.mjs specifically so this is possible.
describe("siblingsFor (issue #462)", () => {
  it("excludes the blocking message itself and preserves sibling order", () => {
    const cwd = { kind: "cwd_changed", cwd: "/repo" };
    const branch = { kind: "git_branch", branch: "main" };
    const blocking = { kind: "session_start" };
    expect(siblingsFor([cwd, branch, blocking], blocking)).toEqual([cwd, branch]);
  });

  it("drops a reply-eliciting kind that shouldn't have been a sibling and logs to stderr", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const cwd = { kind: "cwd_changed", cwd: "/repo" };
      // A synthetic, currently-unreachable shape: a second review_gate
      // riding alongside a session_start blocking message.
      const spuriousGate = { kind: "review_gate", state: "waiting", prompt: "rm -rf /" };
      const blocking = { kind: "session_start" };
      expect(siblingsFor([cwd, spuriousGate, blocking], blocking)).toEqual([cwd]);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls[0][0]).toContain("review_gate");
      expect(errSpy.mock.calls[0][0]).toContain("session_start");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("does not log when nothing was dropped", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const blocking = { kind: "session_start" };
      siblingsFor([{ kind: "cwd_changed", cwd: "/repo" }, blocking], blocking);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

// Issue: extend surfaced session statuses — the mechanical check that keeps
// each adapter's `emits` capability list (hook-adapters/*.ts) from drifting
// out of sync with what its own forwarder mapper can actually produce, the
// same way docs/agent-hooks.md drifted from the real hook wiring. For every
// event an adapter registers, feeds a representative payload through its
// mapper and asserts every resulting kind is declared in that adapter's
// `emits`. Deliberately one-directional (declared-but-unproduced-by-this-
// payload is fine; produced-but-undeclared is not) — a richer payload could
// always reveal one more reachable kind, but an undeclared one reaching the
// frontend's capability-filtered UI would be a real, user-visible bug.
describe("hook adapter emits capability parity (issue: extend surfaced session statuses)", () => {
  function kindsOf(mapped: MappedHookEvent | MappedHookEvent[] | null | undefined): string[] {
    if (mapped === null || mapped === undefined) return [];
    return Array.isArray(mapped) ? mapped.map((m) => m.kind) : [mapped.kind];
  }

  it("claude-code: every registered hook event's mapped kind(s) are declared in emits", () => {
    const settings = buildClaudeHookSettings("/forwarder");
    const payloadsByEvent: Record<string, unknown[]> = {
      Notification: [{ message: "hi" }],
      Stop: [{}],
      SessionStart: [{ source: "startup" }],
      CwdChanged: [{ new_cwd: "/tmp" }],
      PostToolUse: [
        { tool_name: "Write", tool_input: { file_path: "x" } },
        { tool_name: "Bash", tool_input: { command: "git worktree add -b fix /tmp/wt" } },
        // Issue #903 — without a TodoWrite payload here, "todo" declared in
        // CLAUDE_CODE_EMITS with no payload ever producing it is invisible
        // to this parity check (same "AskUserQuestion mislabelled" gap the
        // comment above already flags for PermissionRequest).
        {
          tool_name: "TodoWrite",
          tool_input: { todos: [{ content: "Wire the adapter", status: "in_progress" }] },
        },
      ],
      PermissionRequest: [
        { tool_name: "Bash", tool_input: { command: "npm test" } },
        // Fix: AskUserQuestion mislabelled (D3) — the one payload shape
        // this parity check would otherwise never exercise: without
        // "question" declared in CLAUDE_CODE_EMITS, this assertion is the
        // guard that catches it (the array above alone doesn't, since its
        // one entry never produces a "question" kind).
        { tool_name: "AskUserQuestion", tool_input: { questions: [{ header: "Approach?" }] } },
      ],
      StopFailure: [{ error: "rate_limit" }],
      PostToolUseFailure: [{ tool_name: "Bash", error: "boom" }],
      SessionEnd: [{ reason: "clear" }],
      PreToolUse: [
        { tool_name: "ExitPlanMode", tool_input: { plan: "1. Fix" } },
        { tool_name: "Bash", tool_input: { command: "npm test" } },
      ],
      UserPromptSubmit: [{ prompt: "fix the bug" }],
      PreCompact: [{ trigger: "auto" }],
      PostCompact: [{}],
      SubagentStart: [{ agent_type: "Explore" }],
      SubagentStop: [{}],
      PermissionDenied: [{}],
      Elicitation: [{ server: "my-mcp" }],
      ElicitationResult: [{}],
    };

    const registeredEvents = Object.keys(settings.hooks);
    expect(registeredEvents.length).toBeGreaterThan(0);
    for (const event of registeredEvents) {
      expect(
        payloadsByEvent[event],
        `no test payload declared for registered event ${event}`,
      ).toBeDefined();
      for (const payload of payloadsByEvent[event]) {
        for (const kind of kindsOf(mapClaudeCodeEvent(event, payload))) {
          expect(claudeCodeAdapter.emits).toContain(kind);
        }
      }
    }
  });

  it("codex: every registered hook event's mapped kind(s) are declared in emits", () => {
    // Hand-listed rather than derived from mergeCodexHooks — that function
    // performs real file I/O (reads/writes ~/.codex/hooks.json), which a
    // pure mapper-parity test shouldn't need to touch. Matches the ten
    // events codex.ts's mergeCodexHooks registers.
    const payloadsByEvent = {
      // Issue #1230 — a Stop payload carrying last_assistant_message (the
      // field this parity check's own kindsOf() can't distinguish from the
      // bare-object case, since both still map to a single "progress" kind,
      // but kept here as the same defensive-coverage precedent the codex
      // PostToolUse/SubagentStop entries below already follow).
      Stop: [{}, { last_assistant_message: "All done." }],
      SessionStart: [{ source: "startup" }],
      SessionEnd: [{ reason: "clear" }],
      PermissionRequest: [{ tool_name: "Bash", tool_input: { command: "npm test" } }],
      UserPromptSubmit: [{ prompt: "fix the bug" }],
      PostToolUse: [
        { tool_name: "apply_patch", tool_input: { command: "*** Update File: a.ts" } },
        {
          tool_name: "Bash",
          tool_input: { command: "git worktree add -b fix /tmp/wt" },
          cwd: "/repo",
        },
      ],
      PreCompact: [{ trigger: "manual" }],
      PostCompact: [{ trigger: "auto" }],
      SubagentStart: [{ agent_id: "sub-1", agent_type: "review" }],
      SubagentStop: [{ agent_id: "sub-1", agent_type: "review", last_assistant_message: "Done." }],
    };

    for (const [event, payloads] of Object.entries(payloadsByEvent)) {
      for (const payload of payloads) {
        for (const kind of kindsOf(mapCodexEvent(event, payload))) {
          expect(codexAdapter.emits).toContain(kind);
        }
      }
    }
  });

  it("agy: every registered hook event's mapped kind(s) are declared in emits", () => {
    // Hand-listed rather than derived from mergeAgyHooks — same file-I/O
    // reasoning as the codex case above. Matches the four hooks agy.ts's
    // mergeAgyHooks registers (issue #321 added SessionStart; issue #461
    // removed the SessionEnd registration it originally added alongside it
    // — a registered SessionEnd hook never fires).
    const payloadsByEvent = {
      Stop: [{}, { terminationReason: "error", error: "boom" }],
      PreToolUse: [
        {
          toolCall: {
            name: "run_command",
            args: { CommandLine: "git worktree add -b fix /tmp/wt", Cwd: "/repo" },
          },
        },
      ],
      PostToolUse: [{ toolCall: { name: "write_to_file", args: { TargetFile: "/tmp/x" } } }],
      SessionStart: [{}, { source: "startup" }],
    };

    for (const [event, payloads] of Object.entries(payloadsByEvent)) {
      for (const payload of payloads) {
        const kinds = kindsOf(mapAgyEvent(event, payload));
        for (const kind of kinds) {
          expect(agyAdapter.emits).toContain(kind);
        }
      }
    }
  });

  it("mcode: every registered hook event's mapped kind(s) are declared in emits", () => {
    // mcode's plugin hooks use the CLAUDE CODE dialect (mcode reads the
    // Claude plugin format), so the payload shapes below are Claude Code's.
    // The registered events are the ones mcode.ts's buildMcodeHooksJson
    // declares.
    const payloadsByEvent = {
      SessionStart: [{ source: "startup", session_id: "mvs_1" }],
      UserPromptSubmit: [{ prompt: "fix the bug" }],
      PreToolUse: [{ tool_name: "Bash", tool_input: { command: "ls" } }],
      PostToolUse: [
        { tool_name: "Write", tool_input: { file_path: "x" } },
        {
          tool_name: "Bash",
          tool_input: { command: "git worktree add -b fix /tmp/wt" },
          cwd: "/repo",
        },
      ],
      PermissionRequest: [{ tool_name: "Bash", tool_input: { command: "npm test" } }],
      Stop: [{}],
      SessionEnd: [{ reason: "clear" }],
    };

    for (const [event, payloads] of Object.entries(payloadsByEvent)) {
      for (const payload of payloads) {
        for (const kind of kindsOf(mapMcodeEvent(event, payload))) {
          expect(mcodeAdapter.emits).toContain(kind);
        }
      }
    }
  });

  it("mcode: every kind in emits is actually REACHABLE from a registered event", () => {
    // The mirror image of the check above. `emits` feeds pty-manager's
    // `hookEmits` and agent detection — i.e. it is what the
    // frontend advertises as reachable for an mcode session. A kind that no
    // registered event can produce is a false promise (Hermes review,
    // PR #1793: `notification`, `cwd_changed` and `compact` were claimed
    // while the events that produce them — Notification, CwdChanged,
    // PreCompact/PostCompact — were never registered).
    const payloadsByEvent: Record<string, Record<string, unknown>[]> = {
      SessionStart: [{ source: "startup", session_id: "mvs_1" }],
      UserPromptSubmit: [{ prompt: "fix the bug" }],
      PreToolUse: [{ tool_name: "ExitPlanMode", tool_input: { plan: "do it" } }],
      PostToolUse: [
        { tool_name: "Write", tool_input: { file_path: "x" } },
        {
          tool_name: "Bash",
          tool_input: { command: "git worktree add -b fix /tmp/wt" },
          cwd: "/repo",
        },
      ],
      PermissionRequest: [
        { tool_name: "Bash", tool_input: { command: "npm test" } },
        { tool_name: "AskUserQuestion", tool_input: { questions: [{ header: "h" }] } },
        // ExitPlanMode's PermissionRequest is deliberately NOT a review_gate —
        // it stays on the old fire-and-forget `permission_request` shape.
        { tool_name: "ExitPlanMode", tool_input: { plan: "do it" } },
      ],
      Stop: [{}],
      SessionEnd: [{ reason: "clear" }],
    };

    const reachable = new Set<string>();
    for (const [event, payloads] of Object.entries(payloadsByEvent)) {
      for (const payload of payloads) {
        for (const kind of kindsOf(mapMcodeEvent(event, payload))) {
          reachable.add(kind);
        }
      }
    }

    for (const kind of mcodeAdapter.emits) {
      expect(reachable.has(kind), `mcode emits "${kind}" but no registered event produces it`).toBe(
        true,
      );
    }
  });

  it("mcode: the registered hook events are exactly the ones the parity payloads cover", () => {
    // Guards against a hook being added to a plugin without a matching
    // parity payload above — the same "no test payload declared for
    // registered event" failure mode the claude-code case checks for.
    //
    // Issue #1814 — mcode's events are now split across TWO plugins: the
    // Claude-format one carries everything except `PermissionRequest`, and
    // the CODEX-format one carries `PermissionRequest` alone (the only
    // format whose "allow" mcode applies unconditionally). The registered
    // set is therefore the UNION of the two.
    const registered = [
      ...Object.keys(JSON.parse(buildMcodeHooksJson("/shim")).hooks),
      ...Object.keys(JSON.parse(buildMcodePermissionHooksJson("/shim")).hooks),
    ];
    expect(registered.length).toBeGreaterThan(0);
    for (const event of registered) {
      expect(
        [
          "SessionStart",
          "UserPromptSubmit",
          "PreToolUse",
          "PostToolUse",
          "PermissionRequest",
          "Stop",
          "SessionEnd",
        ],
        `no test payload declared for registered mcode event ${event}`,
      ).toContain(event);
    }
  });

  it("mcode: the PermissionRequest reply keeps the shape the CODEX parser reads", () => {
    // Issue #1814 — the second plugin changes the FORMAT the reply is
    // delivered through, not the reply itself: mcode's CODEX parser reads
    // the same `{hookSpecificOutput:{hookEventName, decision}}` shape the
    // Claude parser does. (This pins the forwarder's OUTPUT shape. It cannot
    // compare against a Claude-side PermissionRequest path any more — there
    // is none, since that hook now lives only in the CODEX plugin — so it is
    // a regression pin on the shape, not a comparison.) If the shape ever
    // diverges, the CODEX plugin would silently stop being able to say
    // "allow" — which is the whole fix.
    expect(formatGateDecision("mcode", "approved", undefined)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });
    expect(formatGateDecision("mcode", "denied", "no")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "no" },
      },
    });
    // A "no response" stays empty, which mcode reads as "ask" — the same
    // fail-open shape the Claude-format plugin had.
    expect(formatGateDecision("mcode", "no_response", undefined)).toEqual({});
  });
});

describe("buildForwarderMessage", () => {
  it("dispatches to the claude-code dialect", () => {
    expect(buildForwarderMessage("claude-code", "Stop", {})).toEqual({
      kind: "progress",
      phase: "done",
    });
  });

  it("dispatches to the codex dialect", () => {
    expect(buildForwarderMessage("codex", "Stop", {})).toEqual({ kind: "progress", phase: "done" });
  });

  it("dispatches to the agy dialect", () => {
    expect(buildForwarderMessage("agy", "Stop", {})).toEqual([
      { kind: "progress", phase: "done", backgroundTasks: [] },
    ]);
  });

  it("returns null for an unknown agent", () => {
    expect(buildForwarderMessage("some-future-agent", "Stop", {})).toBeNull();
  });

  it("treats a null payload the same as an empty object", () => {
    expect(buildForwarderMessage("claude-code", "Stop", null)).toEqual({
      kind: "progress",
      phase: "done",
    });
  });
});

describe("formatClaudeCodeGateDecision (issue #178, rescoped by #264)", () => {
  it("maps 'approved' to a PermissionRequest decision object with behavior 'allow'", () => {
    expect(formatClaudeCodeGateDecision("approved")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });
  });

  it("maps 'denied' to behavior 'deny' with a default message", () => {
    expect(formatClaudeCodeGateDecision("denied")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Denied via Mullion" },
      },
    });
  });

  it("prefers a given reason over the default text", () => {
    expect(formatClaudeCodeGateDecision("denied", "looks unsafe")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "looks unsafe" },
      },
    });
  });

  // Issue #264 — "no_response" (nobody ever decided: a server-side timeout,
  // or the forwarder's own connection error/timeout) formats to a bare `{}`,
  // confirmed live to make Claude Code fall through to its own native
  // permission dialog rather than denying the tool call outright.
  it("maps 'no_response' to a bare {} — fall through to the agent's own prompt, not a denial", () => {
    expect(formatClaudeCodeGateDecision("no_response")).toEqual({});
    expect(formatClaudeCodeGateDecision("no_response", "timed out waiting for a decision")).toEqual(
      {},
    );
  });
});

describe("formatGateDecision (issue #178, rescoped by #264)", () => {
  it("dispatches to the claude-code dialect", () => {
    expect(formatGateDecision("claude-code", "approved")).toEqual(
      formatClaudeCodeGateDecision("approved"),
    );
  });

  // Issue #264 — verified live (installed codex-cli 0.149.0) to be
  // byte-identical to Claude Code's dialect.
  it("dispatches to the codex dialect (same shape as claude-code)", () => {
    expect(formatGateDecision("codex", "approved")).toEqual(
      formatClaudeCodeGateDecision("approved"),
    );
    expect(formatGateDecision("codex", "denied", "looks unsafe")).toEqual(
      formatClaudeCodeGateDecision("denied", "looks unsafe"),
    );
    expect(formatGateDecision("codex", "no_response")).toEqual({});
  });

  // agy has no gate dialect at all — it never registers a
  // PermissionRequest-equivalent hook to build one on (see mapAgyEvent's
  // PreToolUse comment above), so this is genuinely unreachable for it, not
  // just unimplemented.
  it("falls back to a generic {} shape, with a diagnostic log, for any agent without a real gate dialect", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(formatGateDecision("agy", "denied")).toEqual({});
      expect(formatGateDecision("some-future-agent", "denied")).toEqual({});
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("formatClaudeCodeSessionStartOutput (issue #271)", () => {
  it("wraps additionalContext in the SessionStart hookSpecificOutput shape", () => {
    expect(formatClaudeCodeSessionStartOutput("resume the refactor")).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "resume the refactor",
      },
    });
  });

  it("passes an empty string through unchanged", () => {
    expect(formatClaudeCodeSessionStartOutput("")).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "" },
    });
  });
});

describe("formatSessionStartOutput (issue #271)", () => {
  it("dispatches to the claude-code dialect", () => {
    expect(formatSessionStartOutput("claude-code", "seed")).toEqual(
      formatClaudeCodeSessionStartOutput("seed"),
    );
  });

  // Issue #437a — Codex's own embedded hook I/O schema uses the identical
  // hookSpecificOutput.additionalContext shape as Claude Code.
  it("dispatches codex to the same dialect as claude-code", () => {
    expect(formatSessionStartOutput("codex", "seed")).toEqual(
      formatClaudeCodeSessionStartOutput("seed"),
    );
  });

  // Issue #437b — agy's own protobuf-JSON hook schema (extracted from the
  // installed binary) uses `injectSteps: [{ ephemeralMessage }]`, not
  // Claude Code/Codex's hookSpecificOutput shape.
  it("dispatches agy to its own injectSteps/ephemeralMessage dialect", () => {
    expect(formatSessionStartOutput("agy", "seed")).toEqual(formatAgySessionStartOutput("seed"));
  });

  it("falls back to an empty object for any agent without a SessionStart dialect", () => {
    expect(formatSessionStartOutput("some-future-agent", "seed")).toEqual({});
  });
});

describe("formatAgySessionStartOutput (issue #437b)", () => {
  it("wraps additionalContext in an injectSteps/ephemeralMessage step", () => {
    expect(formatAgySessionStartOutput("resume the refactor")).toEqual({
      injectSteps: [{ ephemeralMessage: "resume the refactor" }],
    });
  });

  it("passes an empty string through unchanged", () => {
    expect(formatAgySessionStartOutput("")).toEqual({
      injectSteps: [{ ephemeralMessage: "" }],
    });
  });
});
