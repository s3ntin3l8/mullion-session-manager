import { describe, it, expect } from "vitest";
import {
  buildForwarderMessage,
  formatGateDecision,
  formatSessionStartOutput,
  mapMcodeEvent,
} from "../../src/hooks/forwarder-core.mjs";
import { mapClaudeCodeEvent } from "./helpers/forwarder-mappers.js";

// mcode's hook mapper (mapMcodeEvent).
//
// Split out of forwarder-core.test.ts (#3704), which keeps the stdin parser,
// the message builder, the reply formatters and the adapters' emits-parity
// check; the mappers' inferred-type casts are in helpers/forwarder-mappers.ts.

describe("mapMcodeEvent (issue: mcode support)", () => {
  it("maps a Stop event to the same progress/done kind Claude Code's Stop does", () => {
    expect(mapMcodeEvent("Stop", {})).toEqual(mapClaudeCodeEvent("Stop", {}));
  });

  it("maps a PostToolUse on a file-editing tool to a file_change", () => {
    const kinds = mapMcodeEvent("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/tmp/x" },
    });
    const list = Array.isArray(kinds) ? kinds : [kinds];
    expect(list.some((m) => m.kind === "file_change")).toBe(true);
  });

  // mcode has no PostToolUseFailure, so a tool_start from it could leave the
  // in-flight latch unreleased (#4197).
  it("maps no tool_start from a PreToolUse", () => {
    expect(
      mapMcodeEvent("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }),
    ).toBeNull();
  });

  it("maps a PermissionRequest to a review_gate (the blocking gate)", () => {
    const mapped = mapMcodeEvent("PermissionRequest", {
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    expect(mapped).toEqual({ kind: "review_gate", state: "waiting", prompt: expect.any(String) });
  });

  it("maps a SessionStart to session_start", () => {
    expect(mapMcodeEvent("SessionStart", { source: "startup" })).toEqual(
      mapClaudeCodeEvent("SessionStart", { source: "startup" }),
    );
  });

  it("maps a UserPromptSubmit to turn_start (not a notification)", () => {
    expect(mapMcodeEvent("UserPromptSubmit", { prompt: "hi" })).toEqual({ kind: "turn_start" });
  });

  it("stamps the agent envelope like the Claude Code mapper does", () => {
    const mapped = mapMcodeEvent("PostToolUse", {
      tool_name: "Write",
      tool_input: { file_path: "/tmp/x" },
      agent_id: "sub-1",
      agent_type: "review",
    });
    const list = Array.isArray(mapped) ? mapped : [mapped];
    const withEnvelope = list.find((m) => m.kind === "file_change");
    expect(withEnvelope).toBeDefined();
    expect((withEnvelope as { agentId?: string }).agentId).toBe("sub-1");
  });

  it("dispatches to the mcode branch from buildForwarderMessage", () => {
    expect(buildForwarderMessage("mcode", "Stop", {})).toEqual({ kind: "progress", phase: "done" });
  });

  it("formats mcode's SessionStart reply in the Claude dialect", () => {
    // mcode reads the CLAUDE CODE plugin format, so its SessionStart result
    // dialect is Claude Code's: hookSpecificOutput.additionalContext, with
    // hookEventName matching the event. Without an mcode case here the reply
    // would be a bare {} and Mullion's briefing would never reach the agent.
    expect(formatSessionStartOutput("mcode", "Project Briefing")).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "Project Briefing",
      },
    });
  });

  it("formats a gate decision for mcode with the Claude Code dialect", () => {
    // mcode's plugin hooks use the Claude Code dialect, so the approval
    // shape is byte-identical to Claude Code's.
    expect(formatGateDecision("mcode", "approved", undefined)).toEqual(
      formatGateDecision("claude-code", "approved", undefined),
    );
    expect(formatGateDecision("mcode", "denied", "no")).toEqual(
      formatGateDecision("claude-code", "denied", "no"),
    );
  });

  it("formats a no_response gate decision as a bare {} (fall through to the agent's own prompt)", () => {
    expect(formatGateDecision("mcode", "no_response", undefined)).toEqual({});
  });

  // Issue #4157 — the id comes first, so the usage read a turn end triggers has it.
  it.each(["SessionStart", "UserPromptSubmit", "Stop"])(
    "puts agent_session before %s's own message, but not for a subagent",
    (event) => {
      const own = mapMcodeEvent(event, {});
      expect(mapMcodeEvent(event, { session_id: "mvs_1" })).toEqual([
        { kind: "agent_session", sessionId: "mvs_1" },
        own,
      ]);
      for (const extra of [{ agent_id: "a" }, { agent_type: "t" }, { session_id: 7 }]) {
        expect(mapMcodeEvent(event, { session_id: "mvs_1", ...extra })).toEqual(own);
      }
    },
  );
});
