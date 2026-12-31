// PtyManager activity/attention signals (WS-6) — idle vs working, the attention kinds, and the silence context.
//
// Split out of the former test/services/pty-manager.test.ts (issue #3277) —
// that file sat at the file-size ratchet's ceiling, so a change here could no
// longer land next to the tests it belongs with. The shared mock preamble and
// helpers live in test/helpers/pty-manager-harness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  bundleSyncMock,
  cgroupInventoryMock,
  childProcessMock,
  createPtyManagerFixture,
  destroyPtyManagerFixture,
  fakePtyChildren,
  nodePtyMock,
  resetPtyManagerMocks,
  spawnSession,
} from "../helpers/pty-manager-harness.js";

vi.mock("node-pty", () => nodePtyMock());
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncMock());
vi.mock("node:child_process", async (importOriginal) => childProcessMock(await importOriginal()));
vi.mock("../../src/services/cgroup-inventory.js", () => cgroupInventoryMock());

const { deriveSessionStatus } = await import("../../src/services/session-status.js");
const { PtyManager } = await import("../../src/services/pty-manager.js");

type ClaudeSession = ReturnType<InstanceType<typeof PtyManager>["getOrCreate"]>;

describe("PtyManager", () => {
  let sessionsDir: string;
  let manager: InstanceType<typeof PtyManager>;

  beforeEach(() => {
    // Every test starts from a clean slate: no fake PTYs, no `systemctl`
    // fixtures and no cgroup-inventory call log left over from a sibling.
    resetPtyManagerMocks();
    ({ sessionsDir, manager } = createPtyManagerFixture(PtyManager));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await destroyPtyManagerFixture({ sessionsDir, manager });
  });

  /** Fakes Date (afterEach restores it) and returns the instant it starts at. */
  function fakeClock() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    vi.setSystemTime(start);
    return start;
  }

  /**
   * A genuine work streak: two chunks 1.2s apart, past SUSTAIN_MS. Returns the
   * instant of the last one, which a silence tick is measured from.
   */
  function emitStreak(first = "work output 1", second = "work output 2") {
    const start = fakeClock();
    fakePtyChildren[0].emitData(first);
    vi.setSystemTime(start + 1_200);
    fakePtyChildren[0].emitData(second);
    return start + 1_200;
  }

  /** The context on the session's confirmed "silence" attention event. */
  const silenceContext = (session: ClaudeSession) =>
    session.getEvents().find((e) => e.kind === "attention" && e.payload.signal === "silence")
      ?.payload.context;

  describe("activity/attention signals (WS-6)", () => {
    it("reports idle with no activity yet, and stays idle for a single spawn-time burst", async () => {
      const session = await spawnSession(manager);

      expect(session.toInfo()).toMatchObject({ activity: "idle", lastActivityAt: null });

      // A bash prompt draw at spawn is exactly one output burst — it must
      // NOT read as "working" (that was the bug: a single recent timestamp
      // was treated the same as sustained output).
      fakePtyChildren[0].emitData("some output");
      const info = session.toInfo();
      expect(info.activity).toBe("idle");
      expect(info.lastActivityAt).toEqual(expect.any(Number));
    });

    it("reports working once output has persisted for at least the sustain window", async () => {
      const session = await spawnSession(manager);

      const start = fakeClock();
      fakePtyChildren[0].emitData("some output");
      expect(session.toInfo().activity).toBe("idle"); // single burst, not sustained yet

      // More output arrives well within the streak-gap window, 1.2s into
      // the same streak — past the 1s sustain threshold, so now "working".
      vi.setSystemTime(start + 1200);
      fakePtyChildren[0].emitData("more output");
      expect(session.toInfo().activity).toBe("working");
    });

    it("reads as idle while output closely follows a keystroke, e.g. a TUI echoing what the user types (#97)", async () => {
      const session = await spawnSession(manager);

      const start = fakeClock();
      session.write("h");
      fakePtyChildren[0].emitData("h"); // echoed keystroke
      expect(session.toInfo().activity).toBe("idle"); // single burst anyway

      // A second keystroke 1.2s later would normally push this streak past
      // SUSTAIN_MS into "working" (see the previous test) — but each write()
      // is followed immediately by its echo, so the streak never stops
      // looking like echo rather than autonomous output.
      vi.setSystemTime(start + 1200);
      session.write("e");
      fakePtyChildren[0].emitData("e");
      expect(session.toInfo().activity).toBe("idle");
    });

    it("resumes reading as working once output persists well past the echo window, e.g. real agent output after a submit", async () => {
      const session = await spawnSession(manager);

      const start = fakeClock();
      session.write("prompt\n"); // user submits, no further input after this

      vi.setSystemTime(start + 1200);
      fakePtyChildren[0].emitData("agent output 1"); // streak just started
      expect(session.toInfo().activity).toBe("idle"); // not sustained yet

      // 2.4s past the submit — well outside USER_INPUT_ECHO_MS — so this
      // sustained streak is genuine autonomous work, not echo.
      vi.setSystemTime(start + 2400);
      fakePtyChildren[0].emitData("agent output 2");
      expect(session.toInfo().activity).toBe("working");
    });

    it("keeps accruing a single streak across gaps shorter than STREAK_GAP_MS, e.g. periodic status pings", async () => {
      const session = await spawnSession(manager);

      const start = fakeClock();
      fakePtyChildren[0].emitData("status: 1");
      expect(session.toInfo().activity).toBe("idle"); // streak just started

      // A gap of 3s between chunks is longer than IDLE_THRESHOLD_MS (2s)
      // but shorter than STREAK_GAP_MS (4s) — the streak must carry over
      // rather than reset, so it keeps accruing toward "working".
      vi.setSystemTime(start + 3000);
      fakePtyChildren[0].emitData("status: 2");
      expect(session.toInfo().activity).toBe("working");
    });

    it("re-enters working after endAgentTurn() when output keeps flowing (no wedged streak)", async () => {
      const session = await spawnSession(manager);

      const lastOutput = emitStreak("a", "b");
      expect(session.toInfo().activity).toBe("working");

      session.endAgentTurn();
      expect(session.toInfo().activity).toBe("idle");

      vi.setSystemTime(lastOutput + 1_200);
      fakePtyChildren[0].emitData("c");
      vi.setSystemTime(lastOutput + 2_400);
      fakePtyChildren[0].emitData("d");
      expect(session.toInfo().activity).toBe("working");
    });

    it("accepts a caller-supplied idle threshold (Settings -> Notifications & status)", async () => {
      const session = await spawnSession(manager);

      const lastOutput = emitStreak("some output", "more output");

      vi.setSystemTime(lastOutput + 10);
      // A 1ms threshold: definitely idle by now.
      expect(session.toInfo(1).activity).toBe("idle");
      // A 60s threshold: still well within the window, so still "working".
      expect(session.toInfo(60_000).activity).toBe("working");
    });

    // Issue #171/#98: the ad-hoc "bell followed by another chunk within
    // ATTENTION_CLEAR_WINDOW_MS clears it" heuristic these three tests used
    // to cover is gone — replaced by the explicit attention-detect.ts state
    // machine (IDLE -> PENDING_ATTENTION -> ATTENTION -> CLEARING). A signal
    // no longer confirms synchronously; it must go uncontradicted for its
    // own per-kind ATTENTION_CONFIRM_MS window (checked by Session.tick(),
    // the one new timer this PR adds — see ATTENTION_EVAL_INTERVAL_MS in
    // pty-manager.ts) before `attention` reads true. Tests call tick()
    // directly with a synthetic `now` rather than waiting on the real
    // interval or faking real timers, per tick()'s own doc comment.
    it("does not set attention while a bell is still debouncing (PENDING_ATTENTION)", async () => {
      const session = await spawnSession(manager);

      expect(session.toInfo().attention).toBe(false);
      fakePtyChildren[0].emitData("done\x07");
      // Not yet confirmed — the bell's own 2s debounce hasn't elapsed.
      expect(session.toInfo().attention).toBe(false);
    });

    it("confirms attention once a bell's debounce window elapses with nothing to contradict it", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("done\x07");
      session.tick(Date.now() + 2_000); // past ATTENTION_CONFIRM_MS.bell

      const info = session.toInfo();
      expect(info.attention).toBe(true);
      expect(info.attentionAt).toEqual(expect.any(Number));
    });

    it("cancels a pending bell if plain output arrives before its debounce window elapses", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("progress\x07"); // bell mid-work -> PENDING_ATTENTION
      // Output resumes before the bell's window elapses — that's itself
      // evidence the program is still working, so the pending signal is
      // cancelled outright rather than ever confirming.
      fakePtyChildren[0].emitData("more progress");
      session.tick(Date.now() + 3_000); // well past the bell's own window
      expect(session.toInfo().attention).toBe(false);
    });

    it("keeps attention set when a confirmed bell is followed by silence", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("done\x07");
      session.tick(Date.now() + 2_000); // confirms
      expect(session.toInfo().attention).toBe(true);

      // No further output arrives — nothing clears the flag, and re-ticking
      // an already-confirmed session is a no-op, so it correctly keeps
      // reading as "needs input".
      session.tick(Date.now() + 7_000);
      expect(session.toInfo().attention).toBe(true);
    });

    it("never confirms attention from a rapid BEL burst during heavy output (issue #171 false-positive regression)", async () => {
      // The original bug: a bell followed by ANOTHER chunk within the burst
      // window cleared attention a tick later, but each bell in a rapid
      // burst still transiently flagged `attention: true` (and emitted a
      // #166 event) the instant it arrived, before self-correcting. This
      // simulates a busy Ink-style TUI (Claude Code/Codex) ringing the bell
      // roughly every 200ms as an incidental part of normal rendering —
      // each one must just re-arm the pending window, never confirm.
      const session = await spawnSession(manager);

      const start = fakeClock();
      let lastBellAt = 0;
      for (let i = 0; i < 20; i++) {
        lastBellAt = start + i * 200;
        vi.setSystemTime(lastBellAt);
        fakePtyChildren[0].emitData(`frame ${i}\x07`);
        expect(session.toInfo().attention).toBe(false);
      }

      // Even ticking shortly after the LAST bell in the burst — before
      // ITS OWN 2s debounce has elapsed — must not confirm.
      session.tick(lastBellAt + 500);
      expect(session.toInfo().attention).toBe(false);

      // Only once the burst genuinely STOPS and stays quiet for the bell's
      // full debounce window does it confirm — the correct "eventually
      // actually done" case, not a false positive.
      session.tick(lastBellAt + 2_000);
      expect(session.toInfo().attention).toBe(true);
    });

    it("confirms an OSC 9 notification faster than a bare bell (per-kind thresholds)", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("\x1b]9;Build finished\x07"); // OSC 9 notification
      session.tick(Date.now() + 1_000); // notification's own, shorter threshold
      expect(session.toInfo().attention).toBe(true);
    });

    it("does not yet confirm a bare bell at the 1s mark a notification would already confirm at", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("done\x07");
      session.tick(Date.now() + 1_000); // still short of the bell's 2s threshold
      expect(session.toInfo().attention).toBe(false);
      session.tick(Date.now() + 2_000);
      expect(session.toInfo().attention).toBe(true);
    });

    it("sets attention on a working->idle title transition (#98)", async () => {
      const session = await spawnSession(manager, {
        command: "claude",
      });

      fakePtyChildren[0].emitData("\x1b]2;Thinking…\x07"); // working title
      expect(session.toInfo().attention).toBe(false);

      // titleIdle is a zero-threshold kind (already a deliberate, debounced
      // signal by construction — see ATTENTION_CONFIRM_MS) — confirms
      // immediately, no tick() needed.
      fakePtyChildren[0].emitData("\x1b]2;Ready\x07"); // idle title
      expect(session.toInfo().attention).toBe(true);
    });

    it("does not set attention for an idle title with no prior working title observed", async () => {
      const session = await spawnSession(manager, {
        command: "claude",
      });

      // First title this session has ever reported is already idle — there
      // was no "working" read to transition FROM, so this isn't the #98
      // signal at all.
      fakePtyChildren[0].emitData("\x1b]2;Ready\x07");
      expect(session.toInfo().attention).toBe(false);
    });

    it("sets attention when a program exits alt-screen mode back to the shell prompt (#98)", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("\x1b[?1049h"); // enter alt-screen (e.g. an editor opening)
      expect(session.toInfo().attention).toBe(false);

      fakePtyChildren[0].emitData("\x1b[?1049l"); // exit -- zero-threshold, confirms immediately
      expect(session.toInfo().attention).toBe(true);
    });

    it("does not set attention on ENTERING alt-screen, only on exit", async () => {
      const session = await spawnSession(manager);

      fakePtyChildren[0].emitData("\x1b[?1049h");
      expect(session.toInfo().attention).toBe(false);
    });

    it("sets attention after a sustained work streak goes silent for long enough (#98 sustained-silence-after-work)", async () => {
      const session = await spawnSession(manager);

      const lastOutput = emitStreak("agent output 1", "agent output 2");
      expect(session.toInfo().activity).toBe("working");
      expect(session.toInfo().attention).toBe(false); // not silent yet

      // No further output at all — tick well past SUSTAINED_SILENCE_MS
      // since the last chunk. This is a purely time-driven signal (see
      // Session.tick's own doc comment) — nothing byte-driven triggers it.
      session.tick(lastOutput + 10_000);
      expect(session.toInfo().attention).toBe(true);
    });

    it("does not fire the sustained-silence signal for a single spawn-time burst (not a real work streak)", async () => {
      const session = await spawnSession(manager);

      const start = fakeClock();
      fakePtyChildren[0].emitData("prompt draw"); // single burst, never sustained
      session.tick(start + 15_000);
      expect(session.toInfo().attention).toBe(false);
    });

    it("does not fire sustained-silence for a PROVEN hook-active agent's startup splash render (a brand-new, never-touched terminal)", async () => {
      // "claude" matches claudeCodeAdapter, so this session's hooksActive is
      // true. Follow-up to #275 (gap #1): the long HOOK_FALLBACK_SILENCE_MS
      // watchdog additionally requires hooksProven — established here via
      // markHooksProven(), standing in for Claude Code's own SessionStart
      // hook (see hooks.ts's session_start branch, which this Session-level
      // test can't reach directly). Once proven, its own Stop hook (routed
      // to the agentIdle signal) is the authoritative "turn is over" signal,
      // so the byte-driven guess must stay silent even though the splash
      // render below looks byte-for-byte identical to the "real work streak"
      // case above.
      const session = await spawnSession(manager, {
        command: "claude",
      });
      session.markHooksProven();

      const lastOutput = emitStreak("splash frame 1", "splash frame 2");
      expect(session.toInfo().activity).toBe("working");

      // Left untouched (no keystroke, no hook signal) well past
      // SUSTAINED_SILENCE_MS — a hookless session would flag here (see
      // the "sustained-silence-after-work" test above).
      session.tick(lastOutput + 10_000);
      expect(session.toInfo().attention).toBe(false);
    });

    it.each([
      // Models the untrusted-codex scenario: hooksActive true (an adapter
      // matched), but no hook has ever fired, so hooksProven never latches. tick()
      // once used the fast 10s bound here, causing repeated "needs input" cycles
      // after every work streak. hooksActive alone gates the long watchdog: the
      // hook pipeline gets 60s to prove itself. Uses "claude" (not "codex") purely
      // to avoid codex's real-$CODEX_HOME managedInstall filesystem write; the
      // latch logic under test is adapter-agnostic.
      [
        "a MATCHED-but-never-PROVEN hooksActive session uses the slow watchdog, same as a proven session",
        false,
        60_000 - 1,
      ],
      // The same "claude" session proven via markHooksProven(), but silent for
      // far longer than any legitimate startup render: a killed agent or crashed
      // forwarder that never sends its Stop/"done" hook must still surface.
      [
        "does eventually fire the fallback sustained-silence signal for a PROVEN hook-active session after HOOK_FALLBACK_SILENCE_MS (dead/wedged hook pipeline safety net)",
        true,
        10_000,
      ],
    ])("%s", async (_title, proven, stillQuietAfterMs) => {
      const session = await spawnSession(manager, { command: "claude" });
      if (proven) session.markHooksProven();

      const lastOutput = emitStreak();
      expect(session.toInfo().attention).toBe(false);
      // Past the fast 10s bound, but short of HOOK_FALLBACK_SILENCE_MS.
      session.tick(lastOutput + stillQuietAfterMs);
      expect(session.toInfo().attention).toBe(false);

      // Past the 60s HOOK_FALLBACK_SILENCE_MS bound — fires.
      session.tick(lastOutput + 60_000);
      expect(session.toInfo().attention).toBe(true);
    });

    it("raises no silence after a reported turn end, even once a draft clears it, until the next turn", async () => {
      const session: ClaudeSession = await spawnSession(manager, { command: "claude" });
      const lastOutput = emitStreak();
      const task = { id: "t1", type: "shell", status: "running", description: "make test" };
      session.emitHookEvent({ kind: "progress", phase: "done", backgroundTasks: [task] });
      const status = () => deriveSessionStatus({ dbStatus: "active", info: session.toInfo() });

      vi.setSystemTime(lastOutput + 70_000);
      session.tick();
      expect(status()).toMatchObject({ status: "background", detail: "1 task" });
      session.write("y");
      session.tick();
      expect(session.toInfo().attention).toBe(false);
      expect(status().status).toBe("background");

      session.emitHookEvent({ kind: "turn_start" });
      session.tick();
      expect(session.toInfo().attentionKind).toBe("silence");
    });

    it("keeps the silence watchdog after a turn end for a CLI that reports no turn start", async () => {
      const session: ClaudeSession = await spawnSession(manager, { command: "agy" });
      const task = { id: "t1", type: "background", status: "running", description: "tests" };
      session.emitHookEvent({ kind: "progress", phase: "done", backgroundTasks: [task] });
      let lastOutput = emitStreak();
      session.tick(lastOutput + 60_000);
      expect(session.toInfo().attention).toBe(false); // busy, not waiting

      session.emitHookEvent({ kind: "progress", phase: "done", backgroundTasks: [] });
      session.tick(Date.now() + 3_000); // the turn end's own ping settles
      session.write("y"); // clears the turn end's own attention and `finished`
      lastOutput = emitStreak();
      session.tick(lastOutput + 60_000);
      expect(session.toInfo().attentionKind).toBe("silence");
    });

    // Issue #4197 — a tool call that prints nothing for minutes is work, not a
    // session waiting for input. Driven through the hook ingest and tick().
    async function runSilentToolCall(end: (session: ClaudeSession) => void) {
      const session: ClaudeSession = await spawnSession(manager, { command: "claude" });
      const lastOutput = emitStreak();
      session.emitHookEvent({ kind: "tool_start", tool: "Bash", summary: "make test" });
      vi.setSystemTime(lastOutput + 70_000);
      session.tick();
      expect(session.toInfo().attention).toBe(false);
      expect(deriveSessionStatus({ dbStatus: "active", info: session.toInfo() })).toMatchObject({
        status: "working",
        detail: "running Bash, 1m",
      });
      end(session);
      session.tick();
      return session.toInfo();
    }

    it.each([
      ["tool_done", { kind: "tool_done", tool: "Bash" }],
      ["a tool failure", { kind: "tool_failure", tool: "Bash", error: "boom" }],
      ["progress", { kind: "progress", phase: "generating" }],
      ["permission_resolved", { kind: "permission_resolved" }],
    ] as const)(
      "raises no silence while a tool is in flight, and does again after %s",
      async (_name, message) => {
        const info = await runSilentToolCall((session) => session.emitHookEvent(message));
        expect(info.toolInFlight).toBeNull();
        expect(info.attentionKind).toBe("silence");
      },
    );

    it.each([
      ["turn_start", { kind: "turn_start" }],
      ["stop_failure", { kind: "stop_failure", error: "overloaded" }],
      ["session_end", { kind: "session_end", reason: "other" }],
    ] as const)("releases the tool latch on %s", async (_name, message) => {
      const session: ClaudeSession = await spawnSession(manager, { command: "claude" });
      session.emitHookEvent({ kind: "tool_start", tool: "Bash" });
      session.emitHookEvent(message);
      expect(session.toInfo().toolInFlight).toBeNull();
    });

    it.each([
      ["genuine user input", (s: ClaudeSession) => s.write("\x1b")],
      ["a parent's interrupt", (s: ClaudeSession) => s.endAgentTurn()],
      [
        "the stale sweep",
        (s: ClaudeSession) => s.clearStaleBlockedIfOlderThan(1_000, 60_000, Date.now()),
      ],
    ])("releases the tool latch on %s", async (_name, release) => {
      const info = await runSilentToolCall((session) => void release(session));
      expect(info.toolInFlight).toBeNull();
    });

    it("raises silence again after genuine user input interrupts the tool", async () => {
      const info = await runSilentToolCall((session) => void session.write("\x1b"));
      expect(info.attentionKind).toBe("silence");
    });

    it("sweeps a latch whose end was lost only once the tool's output has aged out", async () => {
      const session: ClaudeSession = await spawnSession(manager, { command: "claude" });
      const start = fakeClock();
      session.emitHookEvent({ kind: "tool_start", tool: "Bash" });
      vi.setSystemTime(start + 30_000);
      fakePtyChildren[0].emitData("build step 1\r\n");

      session.clearStaleBlockedIfOlderThan(1_000, 60_000, start + 89_000);
      expect(session.toInfo().toolInFlight).not.toBeNull();
      session.clearStaleBlockedIfOlderThan(1_000, 60_000, start + 90_000);
      expect(session.toInfo().toolInFlight).toBeNull();
    });

    it("releases the tool latch when the process exits", async () => {
      const session: ClaudeSession = await spawnSession(manager, { command: "claude" });
      session.emitHookEvent({ kind: "tool_start", tool: "Bash" });
      fakePtyChildren[0].kill(); // runs the onExit listeners
      expect(session.toInfo().toolInFlight).toBeNull();
    });

    it("markHooksProven latches monotonically -- once proven, later ticks keep using the slow watchdog even across further activity", async () => {
      const session = await spawnSession(manager, {
        command: "claude",
      });
      session.markHooksProven();

      const lastOutput = emitStreak();

      // A second, later hook message (not just the first) must not
      // somehow "un-prove" the session -- still on the slow bound.
      session.emitHookEvent({ kind: "file_change", path: "/tmp/x.ts", action: "modify" });
      session.tick(lastOutput + 10_000);
      expect(session.toInfo().attention).toBe(false); // still short of the slow bound
      session.tick(lastOutput + 60_000);
      expect(session.toInfo().attention).toBe(true); // slow bound still applies
    });

    // Each row is a work streak followed by silence. `chunks[0]` starts the
    // streak and the rest arrive 1.2s later; `clearsExit` rows then type a key,
    // which dismisses the alt-screen-exit confirmation so the silence signal can
    // fire at all (without it the test would pass with no event), and `after` is
    // output that arrives once it is dismissed.
    const TUI_1 = "\x1b[?1049hTUI frame 1"; // enters alt-screen
    it.each<[string, { chunks: string[]; clearsExit?: boolean; after?: string; context?: string }]>(
      [
        [
          "issue #1228: a hookless session's silence event carries the last real scrollback line as context",
          {
            // \r\n, not bare \n — a real pty's line terminator. Regression coverage
            // for the trailing \r being misread as an overwrite marker, which
            // discarded every ordinary line as blank.
            chunks: ["build step 1\r\n", "\x1b[1mbuild succeeded\x1b[22m\r\n"],
            context: "build succeeded",
          },
        ],
        [
          "issue #1228: attaches real context even when total buffered scrollback exactly equals the scan cap (not a truncated read)",
          {
            // 8180 + 12 = 8192, exactly SILENCE_SCAN_TAIL_BYTES. The tail's length
            // alone can't tell a cut-short read from a session that has exactly that
            // much buffered; the final line was once dropped as a partial fragment.
            chunks: [`${"x".repeat(8178)}\r\n`, "final line\r\n"],
            context: "final line",
          },
        ],
        [
          "issue #1228: does not attach scrollback context for an alt-screen session (a TUI's redraw is not a meaningful line)",
          {
            chunks: [TUI_1, "TUI frame 2"],
            context: undefined,
          },
        ],
        [
          "issue #1296: does not surface a stale alt-screen redraw fragment as silence context after exiting alt-screen with no further output",
          {
            // getScrollbackTail() reads raw bytes whatever the screen mode, so a
            // session that exits alt-screen and then prints nothing could still walk
            // back into TUI redraw bytes sitting in the ring.
            chunks: [TUI_1, "TUI frame 2", "\x1b[?1049l"],
            clearsExit: true,
            context: undefined,
          },
        ],
        [
          "issue #1296: still surfaces a real line written after exiting alt-screen (the watermark doesn't over-suppress)",
          {
            chunks: [TUI_1, "\x1b[?1049l"],
            clearsExit: true,
            after: "build succeeded\r\n",
            context: "build succeeded",
          },
        ],
        [
          "issue #1303: still surfaces a real line that shares the SAME PTY chunk as the alt-screen exit sequence",
          {
            // #1296's fix first watermarked at the whole chunk's end, which excluded
            // this line along with the escape sequence.
            chunks: [TUI_1, "\x1b[?1049lbuild succeeded\r\n"],
            clearsExit: true,
            context: "build succeeded",
          },
        ],
        [
          "issue #1303: still surfaces a real line when the exit sequence itself is split across two PTY reads via detectCarry",
          {
            // Exercises `offsetInData = endIndex - this.detectCarry.length`: the
            // closing "l" arrives in a separate read, with the real line.
            chunks: [TUI_1, "\x1b[?1049", "lbuild succeeded\r\n"],
            clearsExit: true,
            context: "build succeeded",
          },
        ],
        [
          "issue #1303: does not surface an escape-only trailing fragment as context when the exit sequence's trailing bytes are just a teardown repaint",
          {
            // Clear-screen/cursor-home beside the exit, no real text:
            // lastMeaningfulLine's CSI stripping must collapse it to nothing.
            chunks: [TUI_1, "\x1b[?1049l\x1b[2J\x1b[H"],
            clearsExit: true,
            context: undefined,
          },
        ],
      ],
    )("%s", async (_title, { chunks, clearsExit, after, context }) => {
      const session = await spawnSession(manager);

      const [first, second, ...rest] = chunks;
      const lastOutput = emitStreak(first, second);
      for (const chunk of rest) fakePtyChildren[0].emitData(chunk);
      if (clearsExit) {
        session.write("y"); // a genuine, non-immune userInput
        expect(session.toInfo().attention).toBe(false);
      }
      if (after) fakePtyChildren[0].emitData(after);
      session.tick(lastOutput + 10_000); // past SUSTAINED_SILENCE_MS

      expect(session.toInfo().attention).toBe(true);
      expect(silenceContext(session)).toBe(context);
    });

    it("issue #1228: does not attach scrollback context for a hooksActive session (sessionContextMap already covers it on the frontend)", async () => {
      // "claude" matches claudeCodeAdapter, so hooksActive is true from
      // spawn — see the "PROVEN hook-active agent" test above for why this
      // alone is enough to change tick()'s behavior, independent of
      // hooksProven.
      const session = await spawnSession(manager, {
        command: "claude",
      });
      session.markHooksProven();

      const lastOutput = emitStreak();

      session.tick(lastOutput + 60_000); // past HOOK_FALLBACK_SILENCE_MS
      expect(session.toInfo().attention).toBe(true);
      expect(silenceContext(session)).toBeUndefined();
    });

    it("issue #1303: does not rewind the watermark into an earlier, already-buffered chunk when the exit itself lands during a redraw-nudge suppression window", async () => {
      // requestRedraw()'s suppression window skips scrollbackBuffer.push()
      // for whatever arrives while it's open (see redraw-nudge.ts). If the
      // alt-screen exit sequence — with trailing bytes — arrives DURING that
      // window, totalBytesEverPushed() doesn't include this chunk at all, so
      // subtracting its trailing-byte count would walk the watermark
      // backward into the PREVIOUS (already pushed, still alt-screen)
      // chunk — reopening #1296's bug from the other direction.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const session = await spawnSession(manager);
      const pty = fakePtyChildren[0];

      // Flush the spawn-time nudge so it doesn't interfere below.
      await vi.advanceTimersByTimeAsync(700 + 500);

      const start = Date.now();
      vi.setSystemTime(start);
      pty.emitData("\x1b[?1049hTUI frame 1"); // enters alt-screen, streak starts

      vi.setSystemTime(start + 1_200); // past SUSTAIN_MS -- a genuine streak
      pty.emitData("TUI frame 2"); // pushed normally, no suppression active yet

      // Starts a suppression window -- `suppressed` flips synchronously,
      // before the dip/restore timers even fire.
      session.requestRedraw();
      await vi.advanceTimersByTimeAsync(300); // dip: repaint in flight; exit + repaint bytes must not land in the ring
      pty.emitData("\x1b[?1049lstale");
      session.write("y"); // clears the altScreenExit confirmation
      expect(session.toInfo().attention).toBe(false);

      // Let the whole dip (300ms) + restore (400ms) + grace (500ms) cycle
      // elapse so capture resumes as normal. Faking "Date" alongside the
      // timers advances the mocked clock by the same amount, so the real
      // post-nudge chunk below lands at start + 1_200 + 1_200, not
      // start + 1_200 -- the final tick() target accounts for that.
      await vi.advanceTimersByTimeAsync(400 + 500);

      pty.emitData("build succeeded\r\n"); // genuine post-nudge output

      session.tick(start + 1_200 + 1_200 + 10_000); // past SUSTAINED_SILENCE_MS
      expect(session.toInfo().attention).toBe(true);
      expect(silenceContext(session)).toBe("build succeeded");
    });

    it("tracks the most recent OSC 0/2 title-change payload", async () => {
      const session = await spawnSession(manager);

      expect(session.toInfo().lastTitle).toBeNull();
      fakePtyChildren[0].emitData("\x1b]2;waiting for input\x07");
      expect(session.toInfo().lastTitle).toBe("waiting for input");
    });
  });
});
