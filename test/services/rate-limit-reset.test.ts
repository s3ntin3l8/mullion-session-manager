// #3806 — a Claude Code StopFailure puts the classification in `error` and
// the human sentence (with the reset) in `errorDetails`. The reset read used
// to see the literal "rate_limit", so every reset parser saw a token
// instead of a message and a Claude quota could never park.
import { describe, expect, it, vi } from "vitest";
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import { buildTestApp } from "../helpers/app.js";
import type * as ChildProcess from "node:child_process";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return mockChildProcessSpawn(actual);
});

const { sessionEvents, sessions } = await import("../../src/db/schema.js");
const { readRateLimitReset } = await import("../../src/services/rate-limit-reset.js");

// The exact event Task 1833223 persisted when it hit Claude's 5-hour limit.
const LIVE_PAYLOAD = {
  error: "rate_limit",
  errorDetails: "You've hit your 5-hour limit · resets 1:40pm (Europe/Berlin)",
};

let nextSeq = 1;

async function setupSession() {
  const app = await buildTestApp();
  const project = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, createDir: true, name: `p-${Math.random()}`, cwd: "/tmp" },
  });
  const session = app.db
    .insert(sessions)
    .values({ projectId: project.json().id, command: "claude", status: "active" })
    .returning()
    .get();
  return { app, session };
}

function stopFailure(
  app: Awaited<ReturnType<typeof setupSession>>["app"],
  sessionId: number,
  payload: Record<string, unknown>,
  ts = Date.now(),
) {
  app.db
    .insert(sessionEvents)
    .values({
      sessionId,
      seq: nextSeq++,
      kind: "stop_failure",
      ts,
      payload: JSON.stringify(payload),
    })
    .run();
}

describe("the persisted stop_failure text (#3806)", () => {
  it("reads the human errorDetails when error is a classification token", async () => {
    const { app, session } = await setupSession();
    stopFailure(app, session.id, LIVE_PAYLOAD);

    expect(readRateLimitReset(app, session.id).failure).toEqual({
      message: LIVE_PAYLOAD.errorDetails,
      at: expect.any(Number),
    });
  });

  it("also reads errorDetails when error is a status token like 429", async () => {
    const { app, session } = await setupSession();
    // Claude Code 2.1.326 can send a bare HTTP status in `error` while
    // `error_type` classifies the turn as rate_limit; the forwarder then puts
    // the human sentence in `errorDetails` (see
    // forwarder-core-claude-rate-limit.test.ts).
    stopFailure(app, session.id, {
      error: "429",
      errorDetails: LIVE_PAYLOAD.errorDetails,
    });
    expect(readRateLimitReset(app, session.id).failure?.message).toBe(LIVE_PAYLOAD.errorDetails);
  });

  it("keeps the error text for Codex's synthesized event and agy's sentence", async () => {
    const { app, session } = await setupSession();
    // Codex's synthesized event puts the provider message in `error` and has
    // no errorDetails; agy's reset sentence is in `error` too.
    stopFailure(app, session.id, {
      error: "exceeded retry limit, last status: 429 Too Many Requests",
    });
    expect(readRateLimitReset(app, session.id).failure?.message).toContain("429");

    const agy = "RESOURCE_EXHAUSTED (code 429): Individual quota. Resets in 5h.";
    stopFailure(app, session.id, { error: agy });
    expect(readRateLimitReset(app, session.id).failure?.message).toBe(agy);
  });
});

const SOFT_LIMIT_SENTENCE =
  "Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.";

describe("readRateLimitReset reads Claude Code's reset (#3806)", () => {
  it("parses the reset out of the live errorDetails text", async () => {
    const { app, session } = await setupSession();
    stopFailure(app, session.id, LIVE_PAYLOAD);

    const read = readRateLimitReset(app, session.id);
    expect(read.failure?.message).toBe(LIVE_PAYLOAD.errorDetails);
    expect(read.reset).not.toBeNull();
    expect(read.reset!.getTime()).toBeGreaterThan(Date.now());
  });

  it("anchors the reset to the event's own timestamp, not the read time", async () => {
    const { app, session } = await setupSession();
    // The exact incident: the event fired 11:49:16Z and named 1:40pm in
    // Berlin (12:40Z). Read a minute later, the reset is exactly that instant;
    // anchored to the read time instead it would only look right by luck.
    vi.useFakeTimers();
    try {
      const eventAt = Date.parse("2026-12-04T11:49:16Z");
      vi.setSystemTime(new Date("2026-12-04T11:50:00Z"));
      stopFailure(app, session.id, LIVE_PAYLOAD, eventAt);

      expect(readRateLimitReset(app, session.id).reset?.toISOString()).toBe(
        "2026-12-04T12:40:00.000Z",
      );

      // Read after that clock time, the event's reset is already past. A read-
      // time anchor would roll it to tomorrow and wrongly park.
      vi.setSystemTime(new Date("2026-12-04T13:05:00Z"));
      const later = readRateLimitReset(app, session.id);
      expect(later.reset).toBeNull();
      expect(later.expired).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not invent a reset for the soft usage-limit sentence", async () => {
    const { app, session } = await setupSession();
    stopFailure(app, session.id, { error: SOFT_LIMIT_SENTENCE, errorDetails: SOFT_LIMIT_SENTENCE });

    const read = readRateLimitReset(app, session.id);
    expect(read.failure?.message).toBe(SOFT_LIMIT_SENTENCE);
    expect(read.reset).toBeNull();
    expect(read.expired).toBe(false);
  });

  it("finds the hard limit's reset when a newer soft-limit event masks it", async () => {
    const { app, session } = await setupSession();
    vi.useFakeTimers();
    try {
      const eventAt = Date.parse("2026-12-04T11:49:18Z");
      vi.setSystemTime(new Date("2026-12-04T11:50:00Z"));
      // The hard limit states the reset; the soft-limit sweep then writes its
      // reset-less synthesized event under a newer id (it was detected on a
      // later tick even though the sentence appeared first).
      stopFailure(app, session.id, LIVE_PAYLOAD, eventAt);
      stopFailure(app, session.id, {
        error: SOFT_LIMIT_SENTENCE,
        errorDetails: SOFT_LIMIT_SENTENCE,
      });

      const read = readRateLimitReset(app, session.id);
      // The newer reset-less row did not replace the stated park time, and the
      // park still quotes the event that named it.
      expect(read.failure?.message).toBe(SOFT_LIMIT_SENTENCE);
      expect(read.resetFailure?.message).toBe(LIVE_PAYLOAD.errorDetails);
      expect(read.reset?.toISOString()).toBe("2026-12-04T12:40:00.000Z");
      expect(read.expired).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not inherit an older expired reset onto a newer reset-less event", async () => {
    const { app, session } = await setupSession();
    // An older agy-style event whose stated reset has already passed, then a
    // newer reset-less event (a soft-limit or MiniMax plan signal). Deriving
    // `expired` from the older row would short-circuit the MiniMax plan read.
    stopFailure(
      app,
      session.id,
      { error: "RESOURCE_EXHAUSTED (code 429): Individual quota. Resets in 1h." },
      Date.now() - 3 * 3_600_000,
    );
    stopFailure(app, session.id, { error: SOFT_LIMIT_SENTENCE, errorDetails: SOFT_LIMIT_SENTENCE });

    const read = readRateLimitReset(app, session.id);
    expect(read.reset).toBeNull();
    expect(read.expired).toBe(false);
    expect(read.failure?.message).toBe(SOFT_LIMIT_SENTENCE);
    expect(read.resetFailure?.message).toContain("Resets in 1h.");
  });
});
