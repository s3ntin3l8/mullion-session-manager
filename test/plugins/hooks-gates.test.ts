import { describe, it, expect, afterEach, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  connect,
  fakeChildProcess,
  fakeNodePty,
  waitForLine,
} from "../helpers/hooks-socket.js";

// The hook socket's two held-open requests: the review gate (#178) and the
// promote request (#271), each answered by a human decision or its timeout.
//
// Split out of test/plugins/hooks.test.ts (#3704); the real-socket fixture
// is test/helpers/hooks-socket.ts, and hooks.test.ts's header says why these
// suites drive a real socket rather than app.inject().

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");
const { GATE_TIMEOUT_MS, PROMOTE_TIMEOUT_MS } = await import("../../src/plugins/hooks.js");

describe("hooksPlugin (issue #172)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  afterEach(async () => {
    await closeHooksApp(app);
    app = null;
  });

  describe("review gate (issue #178)", () => {
    async function openPendingGate(
      app_: Awaited<ReturnType<typeof buildApp>>,
      id: string,
      prompt: string,
    ) {
      const session = app_.pty.getOrCreate({
        id,
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      const socket = await connect(app_.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(`${JSON.stringify({ kind: "review_gate", state: "waiting", prompt })}\n`);
      for (let i = 0; i < 50 && session.toInfo().gateState !== "waiting"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().gateState).toBe("waiting");
      expect(session.toInfo().gatePrompt).toBe(prompt);
      // Issue: correlate concurrent permission gates — the forwarder (or,
      // here, the raw socket write above) generates its own gateId; read it
      // back off the live gate list rather than assuming one, so callers
      // that need it (to resolve THIS specific gate once more than one can
      // be pending) have it.
      const gateId = session.toInfo().gates[0]?.gateId;
      expect(gateId).toBeDefined();
      return { session, socket, gateId: gateId as string };
    }

    it("app.resolveHookGate writes an approve decision back to the pending connection and flips gateState", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket } = await openPendingGate(app, "1", "rm -rf /tmp/scratch");

      const replyPromise = waitForLine(socket);
      expect(app.resolveHookGate("1", undefined, "approved")).toBe(true);

      expect(JSON.parse(await replyPromise)).toEqual({ decision: "approved" });
      expect(session.toInfo().gateState).toBe("approved");
      expect(session.toInfo().gatePrompt).toBe(null);
      const events = session.getEvents();
      expect(events.some((e) => e.kind === "review_gate" && e.payload.state === "approved")).toBe(
        true,
      );
      socket.destroy();
    });

    it("app.resolveHookGate writes a deny decision with a reason", async () => {
      app = await buildApp();
      await app.ready();
      const { socket } = await openPendingGate(app, "1", "curl http://evil.example");

      const replyPromise = waitForLine(socket);
      expect(app.resolveHookGate("1", undefined, "denied", "looks unsafe")).toBe(true);

      expect(JSON.parse(await replyPromise)).toEqual({
        decision: "denied",
        reason: "looks unsafe",
      });
      socket.destroy();
    });

    it("app.resolveHookGate returns false when nothing is pending for this session", async () => {
      app = await buildApp();
      await app.ready();
      app.pty.getOrCreate({ id: "1", cwd: "/tmp", command: "bash", cols: 80, rows: 24 });

      expect(app.resolveHookGate("1", undefined, "approved")).toBe(false);
    });

    // Issue: mcode support — skip-permissions auto-approve.
    //
    // The other four agents get their bypass from their own CLI flag
    // (getSkipPermissionFlag), so their gates never reach Mullion. mcode's
    // TUI has no such flag and its `permissionMode` lives in the HOST-GLOBAL
    // ~/.minimax/config.yaml, which Mullion must never mutate. So for mcode
    // the bypass is delivered here: a session spawned with
    // skipPermissions gets its review gates auto-approved, per session.
    it("auto-approves a review gate for a session spawned with skip-permissions", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "mcode",
        cols: 80,
        rows: 24,
        skipPermissions: true,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "rm -rf /tmp/scratch" })}\n`,
      );

      // The gate resolves on its own — no human decision, no waiting.
      const reply = await waitForLine(socket);
      expect(JSON.parse(reply)).toEqual({
        decision: "approved",
        reason: "Mullion session spawned with skip-permissions",
      });

      for (let i = 0; i < 50 && session.toInfo().gateState !== "approved"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().gateState).toBe("approved");
      socket.destroy();
    });

    it("leaves a review gate waiting for a session WITHOUT skip-permissions", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "Deploy?" })}\n`,
      );

      for (let i = 0; i < 50 && session.toInfo().gateState !== "waiting"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().gateState).toBe("waiting");
      socket.destroy();
    });

    it("does NOT auto-approve a gate for a NON-mcode session spawned with skip-permissions", async () => {
      // The auto-approve is mcode's BYPASS MECHANISM, not a general
      // skip-permissions behaviour (Hermes review, PR #1793). The other
      // agents' gates never reach here because their own CLI flag already
      // bypasses them — but if one ever did reach here, it must still wait
      // for a human. Without the mcode scoping, ANY session spawned with
      // skipPermissions silently auto-approved every gate.
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "claude",
        cols: 80,
        rows: 24,
        skipPermissions: true,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "Deploy?" })}\n`,
      );

      for (let i = 0; i < 50 && session.toInfo().gateState !== "waiting"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().gateState).toBe("waiting");
      socket.destroy();
    });

    it("holds two concurrent waiting gates for the same session independently — each has its own connection, its own reply, and resolving one doesn't touch the other (issue: correlate concurrent permission gates, supersedes PR #839's fall-through)", async () => {
      // Deterministic proof at the socket layer (not dependent on any
      // agent actually batching two escalated tool calls in one turn,
      // which is model behavior no test can command): open TWO concurrent
      // hook connections for the SAME session, each sending its own
      // `review_gate {state: "waiting"}`. Before this issue, the second
      // connection's gate resolved immediately to "no_response" (PR #839)
      // and the first was left as the session's only trace. This is the
      // exact scenario that wedged a real Codex turn (branchDAM, session
      // 566): the user answered whichever ONE prompt fell through to the
      // agent's own native TUI, with no indication a second tool call was
      // still parked, unanswerable except from the Mullion UI.
      app = await buildApp();
      await app.ready();
      const {
        session,
        socket: first,
        gateId: firstId,
      } = await openPendingGate(app, "1", "first command");

      const second = await connect(app.pty.hookSocketPath);
      second.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const secondReplyPromise = waitForLine(second);
      second.write(
        `${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "second command" })}\n`,
      );
      for (let i = 0; i < 50 && session.toInfo().gates.length < 2; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // Both gates are live, independently — no "already pending" fall
      // through, no dropped bookkeeping for either.
      expect(session.toInfo().gateState).toBe("waiting");
      expect(session.toInfo().gates).toHaveLength(2);
      const [g1, g2] = session.toInfo().gates;
      expect(g1).toMatchObject({ gateId: firstId, prompt: "first command" });
      expect(g2.prompt).toBe("second command");
      expect(g2.gateId).not.toBe(firstId);

      // Resolving the SECOND gate specifically (by its own id) does not
      // touch the first — the write-side half of the "resolving A must
      // not disturb B" invariant.
      const replyForSecond = secondReplyPromise;
      expect(app.resolveHookGate("1", g2.gateId, "denied", "not this one")).toBe(true);
      expect(JSON.parse(await replyForSecond)).toEqual({
        decision: "denied",
        reason: "not this one",
      });
      expect(session.toInfo().gateState).toBe("waiting");
      expect(session.toInfo().gates).toEqual([
        { gateId: firstId, prompt: "first command", at: g1.at },
      ]);

      // The first gate is STILL independently resolvable, on its own
      // connection, with its own reply.
      const replyForFirst = waitForLine(first);
      expect(app.resolveHookGate("1", firstId, "approved")).toBe(true);
      expect(JSON.parse(await replyForFirst)).toEqual({ decision: "approved" });
      expect(session.toInfo().gateState).toBe("approved");
      expect(session.toInfo().gates).toEqual([]);

      first.destroy();
      second.destroy();
    });

    it("resolves to lapsed, not denied, when the gate connection closes before a decision arrives (concurrent-gates investigation)", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket } = await openPendingGate(app, "1", "some command");

      socket.destroy();

      for (let i = 0; i < 50 && session.toInfo().gateState === "waiting"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // "lapsed", NOT "denied": nobody actually decided anything here —
      // same as the GATE_TIMEOUT_MS path below, which already resolves to
      // "lapsed". A live stuck session (branchDAM, session 566) showed this
      // previously latching a human-looking "denied" onto the persisted
      // session state for a connection drop nobody caused.
      expect(session.toInfo().gateState).toBe("lapsed");
    });

    it("resolves to no_response on the server-side gate timeout — falls through, not a denial (issue #264)", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        app = await buildApp();
        await app.ready();
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });
        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "review_gate", state: "waiting", prompt: "x" })}\n`);
        for (let i = 0; i < 50 && session.toInfo().gateState !== "waiting"; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(session.toInfo().gateState).toBe("waiting");

        await vi.advanceTimersByTimeAsync(GATE_TIMEOUT_MS);

        expect(JSON.parse(await replyPromise)).toEqual({
          decision: "no_response",
          reason: "timed out waiting for a decision",
        });
        // "no_response" (nobody ever decided) now has its own gateState
        // ("lapsed", issue #840/#844) distinct from a human "denied" — the
        // WIRE reply the agent receives falls through, and this end's
        // record of the outcome matches that instead of misreporting it as
        // an explicit denial.
        expect(session.toInfo().gateState).toBe("lapsed");
        socket.destroy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("resolves a still-pending gate to lapsed (not denied) at graceful shutdown, before its socket is destroyed (issue #844)", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket } = await openPendingGate(app, "1", "some command");

      const replyPromise = waitForLine(socket);
      await app.close();
      app = null;

      // The forwarder's own runGate() treats this reply exactly like a live
      // timeout — falls through to the agent's own native prompt, not a
      // denial — so the agent-visible outcome is identical whether Mullion
      // is shutting down or just timed out.
      expect(JSON.parse(await replyPromise)).toEqual({
        decision: "no_response",
        reason: "Mullion is shutting down",
      });
      // The session's own persisted record of the outcome — what a restored
      // session boots back up showing — must say "lapsed", not "denied":
      // this was Mullion closing the socket on purpose, not a forwarder
      // failure, and denying here would misrepresent a graceful restart as
      // a real human decision.
      expect(session.toInfo().gateState).toBe("lapsed");
      socket.destroy();
    });
  });

  describe("promote request (issue #271)", () => {
    async function openPendingPromote(
      app_: Awaited<ReturnType<typeof buildApp>>,
      id: string,
      summary: string,
      suggestedBaseRef?: string,
    ) {
      const session = app_.pty.getOrCreate({
        id,
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      const socket = await connect(app_.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      socket.write(`${JSON.stringify({ kind: "promote_request", summary, suggestedBaseRef })}\n`);
      for (let i = 0; i < 50 && session.toInfo().promoteState !== "pending"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().promoteState).toBe("pending");
      expect(session.toInfo().promoteSummary).toBe(summary);
      return { session, socket };
    }

    it("sets promoteState to pending and emits a promote_request event", async () => {
      app = await buildApp();
      await app.ready();
      const { session } = await openPendingPromote(app, "1", "start work on the bug fix", "main");

      expect(session.toInfo().promoteSuggestedBaseRef).toBe("main");
      const events = session.getEvents();
      expect(
        events.some(
          (e) => e.kind === "promote_request" && e.payload.summary === "start work on the bug fix",
        ),
      ).toBe(true);
    });

    it("app.resolvePendingPromote writes an accepted decision back with worktree info and flips promoteState", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket } = await openPendingPromote(app, "1", "seed");

      const replyPromise = waitForLine(socket);
      expect(
        app.resolvePendingPromote("1", {
          decision: "accepted",
          worktreePath: "/tmp/.mullion-worktrees/foo",
          newSessionId: 42,
        }),
      ).toBe(true);

      expect(JSON.parse(await replyPromise)).toEqual({
        decision: "accepted",
        worktreePath: "/tmp/.mullion-worktrees/foo",
        newSessionId: 42,
      });
      expect(session.toInfo().promoteState).toBe("accepted");
      expect(session.toInfo().promoteSummary).toBe(null);
      socket.destroy();
    });

    it("app.resolvePendingPromote writes a declined decision with a reason", async () => {
      app = await buildApp();
      await app.ready();
      const { socket } = await openPendingPromote(app, "1", "seed");

      const replyPromise = waitForLine(socket);
      expect(app.resolvePendingPromote("1", { decision: "declined", reason: "not now" })).toBe(
        true,
      );

      expect(JSON.parse(await replyPromise)).toEqual({ decision: "declined", reason: "not now" });
      socket.destroy();
    });

    it("app.resolvePendingPromote returns false when nothing is pending for this session", async () => {
      app = await buildApp();
      await app.ready();
      app.pty.getOrCreate({ id: "1", cwd: "/tmp", command: "bash", cols: 80, rows: 24 });

      expect(app.resolvePendingPromote("1", { decision: "declined" })).toBe(false);
    });

    it("denies a second concurrent promote request for the same session immediately, without disturbing the first", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket: first } = await openPendingPromote(app, "1", "first summary");

      const second = await connect(app.pty.hookSocketPath);
      second.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const secondReplyPromise = waitForLine(second);
      second.write(`${JSON.stringify({ kind: "promote_request", summary: "second summary" })}\n`);

      expect(JSON.parse(await secondReplyPromise)).toEqual({
        decision: "declined",
        reason: "another promote request is already pending for this session",
      });
      expect(session.toInfo().promoteState).toBe("pending");
      expect(session.toInfo().promoteSummary).toBe("first summary");

      expect(app.resolvePendingPromote("1", { decision: "declined" })).toBe(true);
      first.destroy();
      second.destroy();
    });

    it("resolves to declined when the promote connection closes before a decision arrives (fail closed)", async () => {
      app = await buildApp();
      await app.ready();
      const { session, socket } = await openPendingPromote(app, "1", "seed");

      socket.destroy();

      for (let i = 0; i < 50 && session.toInfo().promoteState === "pending"; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(session.toInfo().promoteState).toBe("declined");
    });

    it("resolves to declined on the server-side promote timeout (fail closed)", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        app = await buildApp();
        await app.ready();
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });
        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "promote_request", summary: "x" })}\n`);
        for (let i = 0; i < 50 && session.toInfo().promoteState !== "pending"; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        expect(session.toInfo().promoteState).toBe("pending");

        await vi.advanceTimersByTimeAsync(PROMOTE_TIMEOUT_MS);

        expect(JSON.parse(await replyPromise)).toEqual({
          decision: "declined",
          reason: "timed out waiting for a decision",
        });
        expect(session.toInfo().promoteState).toBe("declined");
        socket.destroy();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
