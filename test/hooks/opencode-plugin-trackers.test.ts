import { describe, it, expect } from "vitest";
import {
  MullionHookEmitter,
  createAssistantTextTracker,
  createMapState,
  ev,
} from "./helpers/opencode-emitter.js";

// The plugin's two turn trackers: the assistant text a finished turn carries
// (createAssistantTextTracker) and the session_diff it forwards
// (createSessionDiffTracker).
//
// Split out of opencode-plugin.test.ts (#3704); see its header for how the
// plugin is exercised in-process. The typed view of the plugin's helpers is
// helpers/opencode-emitter.ts.

// Issue #1230 — createAssistantTextTracker in isolation, over v2's
// `session.text.ended` events (`data.text`, keyed by assistantMessageID + ordinal).
describe("createAssistantTextTracker (issue #1230)", () => {
  const text = (assistantMessageID: string, ordinal: number, body: string, sessionID = "s") =>
    ev("session.text.ended", { sessionID, assistantMessageID, ordinal, text: body });

  it("returns null before any text has been seen", () => {
    expect(createAssistantTextTracker().current()).toBeNull();
  });

  it("returns the text of the current assistant message", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 0, "Hello."));
    expect(tracker.current()).toBe("Hello.");
  });

  it("joins several text blocks of one message in ordinal order, however they arrive", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 1, "Second."));
    tracker.observe(text("msg_1", 0, "First."));
    expect(tracker.current()).toBe("First.\n\nSecond.");
  });

  it("replaces a block that is re-ended with the same ordinal", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 0, "draft"));
    tracker.observe(text("msg_1", 0, "final"));
    expect(tracker.current()).toBe("final");
  });

  it("resets when the assistant message id changes", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 0, "old turn"));
    tracker.observe(text("msg_2", 0, "new turn"));
    expect(tracker.current()).toBe("new turn");
  });

  it("resets when a new execution starts, so a tool-only turn never reports the previous turn's text", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 0, "previous turn"));
    tracker.observe(ev("session.execution.started", { sessionID: "s" }));
    expect(tracker.current()).toBeNull();
  });

  it("ignores a child (subagent) session's text so it never lands on the main session's done", () => {
    const state = createMapState();
    state.childSessions.add("child");
    const tracker = createAssistantTextTracker();
    tracker.observe(text("msg_1", 0, "main"), state);
    tracker.observe(text("msg_9", 0, "subagent chatter", "child"), state);
    expect(tracker.current()).toBe("main");
    // and a child's execution.started must not wipe the main turn's text
    tracker.observe(ev("session.execution.started", { sessionID: "child" }), state);
    expect(tracker.current()).toBe("main");
  });

  it("ignores malformed events", () => {
    const tracker = createAssistantTextTracker();
    tracker.observe(null);
    tracker.observe({ type: "session.text.ended" });
    tracker.observe(ev("session.text.ended", { text: 3, assistantMessageID: "m" }));
    tracker.observe(ev("session.text.ended", { text: "x" }));
    expect(tracker.current()).toBeNull();
  });
});

describe("createSessionDiffTracker (issue #1592)", () => {
  const { createSessionDiffTracker } = MullionHookEmitter as unknown as {
    createSessionDiffTracker: (
      getDiff: () => Promise<unknown>,
      forward: (messages: unknown[]) => void,
    ) => { observe: (event: unknown, state: unknown) => void };
  };

  function setup(diff: () => Promise<unknown>) {
    const out: unknown[][] = [];
    const tracker = createSessionDiffTracker(diff, (m) => out.push(m));
    return { out, tracker, state: createMapState() };
  }
  const settle = () => new Promise((r) => setTimeout(r, 10));

  it("forwards the diff entries for exactly the files a turn touched (counts only)", async () => {
    const { out, tracker, state } = setup(async () => ({
      data: [
        { file: "src/a.ts", patch: "@@", additions: 3, deletions: 1, status: "modified" },
        { file: "src/untouched.ts", patch: "@@", additions: 9, deletions: 9, status: "modified" },
      ],
    }));
    tracker.observe(ev("session.execution.started", { sessionID: "m" }), state);
    tracker.observe(ev("session.step.ended", { sessionID: "m", files: ["./src/a.ts"] }), state);
    tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
    await settle();
    expect(out).toEqual([
      [{ kind: "session_diff", files: [{ file: "src/a.ts", additions: 3, deletions: 1 }] }],
    ]);
  });

  it("accepts a bare-array diff result and matches by path suffix", async () => {
    const { out, tracker, state } = setup(async () => [
      { file: "a.ts", additions: 1, deletions: 0 },
    ]);
    tracker.observe(ev("session.step.ended", { sessionID: "m", files: ["src/a.ts"] }), state);
    tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
    await settle();
    expect(out).toHaveLength(1);
  });

  it("emits nothing when the turn touched no files, and does not call vcs.diff", async () => {
    let calls = 0;
    const { out, tracker, state } = setup(async () => {
      calls++;
      return [];
    });
    tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
    await settle();
    expect(calls).toBe(0);
    expect(out).toHaveLength(0);
  });

  it("emits nothing when none of the touched files appear in the diff", async () => {
    const { out, tracker, state } = setup(async () => [
      { file: "other.ts", additions: 1, deletions: 1 },
    ]);
    tracker.observe(ev("session.step.ended", { sessionID: "m", files: ["a.ts"] }), state);
    tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
    await settle();
    expect(out).toHaveLength(0);
  });

  it("swallows a failing or malformed vcs.diff", async () => {
    for (const diff of [
      async () => {
        throw new Error("no vcs");
      },
      async () => "nonsense",
    ]) {
      const { out, tracker, state } = setup(diff);
      tracker.observe(ev("session.step.ended", { sessionID: "m", files: ["a.ts"] }), state);
      tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
      await settle();
      expect(out).toHaveLength(0);
    }
  });

  it("ignores child (subagent) sessions and resets on a new turn", async () => {
    const { out, tracker, state } = setup(async () => [
      { file: "a.ts", additions: 1, deletions: 0 },
    ]);
    state.childSessions.add("child");
    tracker.observe(ev("session.step.ended", { sessionID: "child", files: ["a.ts"] }), state);
    tracker.observe(ev("session.execution.succeeded", { sessionID: "child" }), state);
    tracker.observe(ev("session.step.ended", { sessionID: "m", files: ["a.ts"] }), state);
    tracker.observe(ev("session.execution.started", { sessionID: "m" }), state);
    tracker.observe(ev("session.execution.succeeded", { sessionID: "m" }), state);
    await settle();
    expect(out).toHaveLength(0);
  });

  it("ignores payload-less events", () => {
    const { tracker, state } = setup(async () => []);
    expect(() => tracker.observe({ type: "session.step.ended" }, state)).not.toThrow();
  });
});
