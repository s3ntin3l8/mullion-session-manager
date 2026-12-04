// #3806 — a Claude Code StopFailure puts the classification in `error` and
// the human sentence (with the reset) in `errorDetails`. readStopFailure used
// to return the literal "rate_limit", so every reset parser saw a token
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
const { readRateLimitReset, readStopFailure } =
  await import("../../src/services/rate-limit-reset.js");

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

describe("readStopFailure (#3806)", () => {
  it("reads the human errorDetails when error is a classification token", async () => {
    const { app, session } = await setupSession();
    stopFailure(app, session.id, LIVE_PAYLOAD);

    expect(readStopFailure(app, session.id)).toEqual({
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
    expect(readStopFailure(app, session.id)?.message).toBe(LIVE_PAYLOAD.errorDetails);
  });

  it("keeps the error text for Codex's synthesized event and agy's sentence", async () => {
    const { app, session } = await setupSession();
    // Codex's synthesized event puts the provider message in `error` and has
    // no errorDetails; agy's reset sentence is in `error` too.
    stopFailure(app, session.id, {
      error: "exceeded retry limit, last status: 429 Too Many Requests",
    });
    expect(readStopFailure(app, session.id)?.message).toContain("429");

    const agy = "RESOURCE_EXHAUSTED (code 429): Individual quota. Resets in 5h.";
    stopFailure(app, session.id, { error: agy });
    expect(readStopFailure(app, session.id)?.message).toBe(agy);
  });
});

describe("readRateLimitReset reads Claude Code's reset (#3806)", () => {
  it("parses the reset out of the live errorDetails text", async () => {
    const { app, session } = await setupSession();
    stopFailure(app, session.id, LIVE_PAYLOAD);

    const read = readRateLimitReset(app, session.id);
    expect(read.failure?.message).toBe(LIVE_PAYLOAD.errorDetails);
    expect(read.reset).not.toBeNull();
    expect(read.reset!.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not invent a reset for the soft usage-limit sentence", async () => {
    const { app, session } = await setupSession();
    const sentence =
      "Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.";
    stopFailure(app, session.id, { error: sentence, errorDetails: sentence });

    const read = readRateLimitReset(app, session.id);
    expect(read.failure?.message).toBe(sentence);
    expect(read.reset).toBeNull();
    expect(read.expired).toBe(false);
  });
});
