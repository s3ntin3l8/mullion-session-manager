import { describe, it, expect } from "vitest";
import { mapClaudeCodeEvent } from "./helpers/forwarder-mappers.js";
import { parseHookMessage } from "../../src/services/hook-protocol.js";

// Issue #3996 — Claude Code's `agent_transcript_path` on the subagent hooks.
describe("subagent transcript path", () => {
  it("rides on SubagentStop (and a SubagentStart that carries it)", () => {
    expect(
      mapClaudeCodeEvent("SubagentStop", {
        agent_id: "a1",
        agent_type: "Explore",
        last_assistant_message: "done",
        agent_transcript_path: "/home/u/.claude/projects/-p/s/subagents/agent-a1.jsonl",
      }),
    ).toMatchObject({
      kind: "subagent",
      state: "finished",
      agentId: "a1",
      transcriptPath: "/home/u/.claude/projects/-p/s/subagents/agent-a1.jsonl",
    });
    expect(
      mapClaudeCodeEvent("SubagentStart", { agent_id: "a1", agent_transcript_path: "/x.jsonl" }),
    ).toMatchObject({ kind: "subagent", state: "started", transcriptPath: "/x.jsonl" });
  });

  it("is absent when the payload has none, or an empty or non-string one", () => {
    for (const bad of [undefined, "", 42, null]) {
      const mapped = mapClaudeCodeEvent("SubagentStop", {
        agent_id: "a1",
        agent_transcript_path: bad,
      }) as Record<string, unknown>;
      expect(mapped).not.toHaveProperty("transcriptPath");
    }
  });

  it("is validated by the protocol parser", () => {
    const ok = parseHookMessage(
      JSON.stringify({ kind: "subagent", state: "finished", agentId: "a", transcriptPath: "/t" }),
    );
    expect(ok).toEqual({
      ok: true,
      message: { kind: "subagent", state: "finished", agentId: "a", transcriptPath: "/t" },
    });
    const empty = parseHookMessage(
      JSON.stringify({ kind: "subagent", state: "finished", transcriptPath: "" }),
    );
    expect(empty).toEqual({ ok: true, message: { kind: "subagent", state: "finished" } });
    expect(
      parseHookMessage(JSON.stringify({ kind: "subagent", state: "finished", transcriptPath: 1 }))
        .ok,
    ).toBe(false);
  });
});
