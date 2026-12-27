// Issue #1734 — a Codex provider rate limit has to reach Task Master's
// rate-limit grace window.
//
// The problem this suite pins down is not "can we classify 429" — it is
// "where does the signal come from at all". Codex's hook payload schemas are
// `additionalProperties: false` and NOT ONE of them carries an error, status
// or usage field, and codex does not fire `Stop` for a turn that failed. The
// signal lives in the session's rollout file, as a machine-readable
// `codex_error_info`, and this suite drives that file the way the real thing
// writes it.
//
// The fixture text below is the shape a real codex-cli 0.164.0 rollout
// writes, captured from a live session whose API answered 429 (see the PR
// body for the spike's raw output).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexSessionsDir,
  isCodexRolloutPath,
  parseCodexRateLimitSignal,
  readCodexRateLimitSignal,
  resolveCodexHome,
} from "../../src/hooks/codex-rollout.mjs";
import { buildForwarderMessage } from "../../src/hooks/forwarder-core.mjs";
import { resolveCodexHome as resolveCodexHomeFromAdapter } from "../../src/services/hook-adapters/codex.js";

/** A rollout line: the outer envelope codex writes around every event. */
function rolloutLine(payload: Record<string, unknown>, ordinal = 42): string {
  return JSON.stringify({
    timestamp: "2026-10-24T08:45:21.000Z",
    ordinal,
    type: "event_msg",
    payload,
  });
}

/** The exact `task_complete` codex writes when a turn fails on a 429. */
const RATE_LIMITED_TASK_COMPLETE = rolloutLine({
  type: "task_complete",
  root_turn_id: "01a16ca8-2666-79f1-9f91-c026a979190e",
  turn_id: "01a16ca8-2666-79f1-9f91-c026a979190e",
  last_agent_message: null,
  error: {
    message: "exceeded retry limit, last status: 429 Too Many Requests",
    codex_error_info: {
      response_too_many_failed_attempts: { http_status_code: 429 },
    },
  },
  started_at: 1792791556,
  completed_at: 1792791556,
  duration_ms: 130,
});

/** A turn that completed cleanly. */
const CLEAN_TASK_COMPLETE = rolloutLine({
  type: "task_complete",
  root_turn_id: "01a16ca8-2666-79f1-9f91-c026a979190e",
  turn_id: "01a16ca8-2666-79f1-9f91-c026a979190e",
  last_agent_message: "done",
  started_at: 1792791556,
  completed_at: 1792791560,
  duration_ms: 4000,
});

describe("parseCodexRateLimitSignal", () => {
  it("reports a rate limit for the 429 codex actually recorded", () => {
    const signal = parseCodexRateLimitSignal(RATE_LIMITED_TASK_COMPLETE);
    expect(signal).not.toBeNull();
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.status).toBe(429);
    expect(signal!.variant).toBe("response_too_many_failed_attempts");
    expect(signal!.message).toContain("429");
    expect(signal!.turnId).toBe("01a16ca8-2666-79f1-9f91-c026a979190e");
  });

  it("reports a rate limit for codex's own rate_limit_exceeded variant", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-1",
        error: { message: "rate limit reached", codex_error_info: { rate_limit_exceeded: {} } },
      }),
    );
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.variant).toBe("rate_limit_exceeded");
  });

  it("reports a rate limit for codex's own usage_limit_exceeded variant", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-1",
        error: { message: "usage limit reached", codex_error_info: { usage_limit_exceeded: {} } },
      }),
    );
    expect(signal!.rateLimited).toBe(true);
  });

  it("reports a rate limit when usage_limit_exceeded is a bare string (#2928)", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-string",
        error: {
          message: "usage limit exceeded",
          codex_error_info: "usage_limit_exceeded",
        },
      }),
    );
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.variant).toBe("usage_limit_exceeded");
    expect(signal!.status).toBeNull();
    expect(signal!.turnId).toBe("turn-string");
  });

  it("reports a rate limit when rate_limit_exceeded is a bare string", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-string-rate",
        error: { message: "rate limit", codex_error_info: "rate_limit_exceeded" },
      }),
    );
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.variant).toBe("rate_limit_exceeded");
    expect(signal!.status).toBeNull();
  });

  it("does NOT report a rate limit for a non-quota variant written as a string", () => {
    for (const variant of ["server_overloaded", "internal_server_error"]) {
      const signal = parseCodexRateLimitSignal(
        rolloutLine({
          type: "task_complete",
          turn_id: "turn-string-other",
          error: { message: variant, codex_error_info: variant },
        }),
      );
      expect(signal!.rateLimited).toBe(false);
      expect(signal!.variant).toBe(variant);
      expect(signal!.status).toBeNull();
    }
  });

  it("does NOT treat a string response_too_many_failed_attempts as a rate limit", () => {
    // The object form counts only when http_status_code is 429. A bare string
    // carries no status, so it must not buy a grace window.
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-string-status",
        error: {
          message: "too many failed attempts",
          codex_error_info: "response_too_many_failed_attempts",
        },
      }),
    );
    expect(signal!.rateLimited).toBe(false);
    expect(signal!.variant).toBe("response_too_many_failed_attempts");
    expect(signal!.status).toBeNull();
  });

  it("does NOT report a rate limit for an empty-string or array codex_error_info", () => {
    const empty = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-empty",
        error: { message: "nope", codex_error_info: "" },
      }),
    );
    expect(empty!.rateLimited).toBe(false);
    expect(empty!.variant).toBeNull();
    const array = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-array",
        error: { message: "nope", codex_error_info: ["usage_limit_exceeded"] },
      }),
    );
    expect(array!.rateLimited).toBe(false);
    expect(array!.variant).toBeNull();
  });

  it("does NOT report a rate limit for an ordinary server error", () => {
    // The false positive this guards is the expensive one: a task parked in
    // a rate-limit grace window for minutes on a failure that will not
    // recover.
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-1",
        error: {
          message: "internal server error",
          codex_error_info: { internal_server_error: { http_status_code: 500 } },
        },
      }),
    );
    expect(signal!.rateLimited).toBe(false);
    expect(signal!.status).toBe(500);
  });

  it("does NOT report a rate limit for server_overloaded", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-1",
        error: {
          message: "server overloaded",
          codex_error_info: { server_overloaded: { http_status_code: 529 } },
        },
      }),
    );
    expect(signal!.rateLimited).toBe(false);
  });

  it("does NOT report a rate limit when the same variant carries a non-429 status", () => {
    // `response_too_many_failed_attempts` with a 500 is a server failure, not
    // a quota failure.
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-1",
        error: {
          message: "too many failed attempts",
          codex_error_info: { response_too_many_failed_attempts: { http_status_code: 500 } },
        },
      }),
    );
    expect(signal!.rateLimited).toBe(false);
  });

  it("reports a clean turn as not rate limited", () => {
    const signal = parseCodexRateLimitSignal(CLEAN_TASK_COMPLETE);
    expect(signal).not.toBeNull();
    expect(signal!.rateLimited).toBe(false);
    expect(signal!.message).toBeNull();
    expect(signal!.completedAt).toBe(1792791560);
    expect(signal!.followed).toBe(false);
    expect(signal!.clean).toBe(true);
    expect(signal!.lastAgentMessage).toBe("done");
  });

  it("marks a completion as followed when a later user turn starts", () => {
    const signal = parseCodexRateLimitSignal(
      `${CLEAN_TASK_COMPLETE}\n${rolloutLine({ type: "user_message", message: "again" }, 43)}`,
    );
    expect(signal!.followed).toBe(true);
    expect(signal!.rateLimited).toBe(false);
  });

  it("marks a v2 completion as followed when turn_started comes next", () => {
    const signal = parseCodexRateLimitSignal(
      `${rolloutLine({
        type: "turn_complete",
        turn_id: "turn-v2",
        last_agent_message: "done",
        completed_at: 1792791560,
      })}\n${rolloutLine({ type: "turn_started" }, 43)}`,
    );
    expect(signal!.followed).toBe(true);
    expect(signal!.clean).toBe(true);
  });

  it("does not treat a trailing token_count as a new turn", () => {
    const signal = parseCodexRateLimitSignal(
      `${CLEAN_TASK_COMPLETE}\n${rolloutLine({ type: "token_count" }, 43)}`,
    );
    expect(signal!.followed).toBe(false);
    expect(signal!.clean).toBe(true);
  });

  it("marks a non-quota error completion as not clean", () => {
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "task_complete",
        turn_id: "turn-500",
        error: {
          message: "internal server error",
          codex_error_info: { internal_server_error: { http_status_code: 500 } },
        },
      }),
    );
    expect(signal!.rateLimited).toBe(false);
    expect(signal!.clean).toBe(false);
  });

  it("uses the LAST completed turn, not the first", () => {
    // The rollout keeps every turn. A session that failed once and then
    // succeeded must not stay rate limited.
    const failed = rolloutLine({
      type: "task_complete",
      turn_id: "turn-failed",
      error: {
        message: "429 Too Many Requests",
        codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } },
      },
    });
    const signal = parseCodexRateLimitSignal([failed, CLEAN_TASK_COMPLETE].join("\n"));
    expect(signal!.rateLimited).toBe(false);
    expect(signal!.turnId).toBe("01a16ca8-2666-79f1-9f91-c026a979190e");
  });

  it("accepts the v2 `turn_complete` tag as well as `task_complete`", () => {
    // Upstream defines the event as
    // `#[serde(rename = "task_complete", alias = "turn_complete")]` for v2
    // interop (codex-rs/protocol/src/protocol.rs), so a v2 rollout writes
    // `turn_complete`. Reading only one tag would silently report nothing.
    const signal = parseCodexRateLimitSignal(
      rolloutLine({
        type: "turn_complete",
        turn_id: "turn-v2",
        error: {
          message: "429 Too Many Requests",
          codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } },
        },
      }),
    );
    expect(signal).not.toBeNull();
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.turnId).toBe("turn-v2");
  });

  it("skips a partial first line from a tail read", () => {
    // The tail of a rollout can begin mid-line; a partial line must not
    // abort the parse of the lines after it.
    const partial = '{"timestamp":"2026-10-24T08:45:20.000Z","type":"event_msg","pay';
    const signal = parseCodexRateLimitSignal([partial, RATE_LIMITED_TASK_COMPLETE].join("\n"));
    expect(signal!.rateLimited).toBe(true);
  });

  it("returns null for text with no completed turn", () => {
    expect(parseCodexRateLimitSignal("")).toBeNull();
    expect(parseCodexRateLimitSignal("not json at all")).toBeNull();
    expect(
      parseCodexRateLimitSignal(
        rolloutLine({ type: "task_started", turn_attribution: { turn_trigger: "user" } }),
      ),
    ).toBeNull();
  });

  it("falls back to the envelope's ordinal for a turn with no turn_id", () => {
    // The identity is what lets a caller report each failed turn exactly
    // once. `turn_id` is codex's own id and is what we want, but it is not
    // always present — the envelope's `ordinal` is a stable fallback.
    const signal = parseCodexRateLimitSignal(
      rolloutLine(
        {
          type: "task_complete",
          error: {
            message: "429 Too Many Requests",
            codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } },
          },
        },
        77,
      ),
    );
    expect(signal!.turnId).toBe("ordinal:77");
  });

  it("has no identity at all when the rollout carries none", () => {
    // With no identity there is no way to tell "the same failed turn" from
    // "a new one", so the caller must not report it.
    const line = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "429 Too Many Requests",
          codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } },
        },
      },
    });
    const signal = parseCodexRateLimitSignal(line);
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.turnId).toBeNull();
  });
});

describe("the rollout path is untrusted", () => {
  const originalHome = process.env.CODEX_HOME;
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    process.env.CODEX_HOME = tempHome;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalHome;
  });

  function writeRollout(contents: string): string {
    const dir = join(codexSessionsDir(), "2026", "10", "24");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-2026-10-24T08-45-21-abc.jsonl");
    writeFileSync(path, contents);
    return path;
  }

  it("reads a real file inside codex's sessions directory", () => {
    const path = writeRollout([RATE_LIMITED_TASK_COMPLETE, ""].join("\n"));
    const signal = readCodexRateLimitSignal(path, { codexHome: tempHome });
    expect(signal!.rateLimited).toBe(true);
    expect(signal!.status).toBe(429);
  });

  it("accepts a session whose OWN CODEX_HOME differs from the backend's", () => {
    // A session may be spawned with its own CODEX_HOME, and its rollout
    // lives under THAT home's sessions/ — so the trust root is the
    // SESSION's home, passed in explicitly, not the backend's.
    const sessionHome = mkdtempSync(join(tmpdir(), "codex-session-home-"));
    const dir = join(sessionHome, "sessions", "2026", "10", "24");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-2026-10-24T08-45-21-abc.jsonl");
    writeFileSync(path, `${RATE_LIMITED_TASK_COMPLETE}\n`);

    // The backend's own home would reject it…
    expect(isCodexRolloutPath(path)).toBe(false);
    // …and the session's home accepts it.
    expect(isCodexRolloutPath(path, sessionHome)).toBe(true);
    expect(readCodexRateLimitSignal(path, { codexHome: sessionHome })!.rateLimited).toBe(true);
  });

  it("refuses a path OUTSIDE codex's sessions directory", () => {
    // The path arrives over the hook channel, which hook-protocol.ts
    // documents as untrusted — any subprocess holding the token can forge a
    // `session_start`. Reading an arbitrary file is not acceptable.
    const outside = join(mkdtempSync(join(tmpdir(), "codex-outside-")), "secret.jsonl");
    writeFileSync(outside, RATE_LIMITED_TASK_COMPLETE);
    expect(isCodexRolloutPath(outside, tempHome)).toBe(false);
    expect(readCodexRateLimitSignal(outside, { codexHome: tempHome })).toBeNull();
  });

  it("refuses a path that TRAVERSES out of the sessions directory", () => {
    const outside = join(mkdtempSync(join(tmpdir(), "codex-outside-")), "secret.jsonl");
    writeFileSync(outside, RATE_LIMITED_TASK_COMPLETE);
    const traversal = join(codexSessionsDir(), "..", "..", "..", "..", path.basename(outside));
    expect(isCodexRolloutPath(traversal, tempHome)).toBe(false);
  });

  it("accepts an in-directory name that merely BEGINS with two dots", () => {
    // `relative.startsWith("..")` would reject a directory literally named
    // "..foo" inside the sessions tree — a real path, just an odd name.
    const dir = join(codexSessionsDir(tempHome), "..foo");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "rollout-2026-10-24T08-45-21-abc.jsonl");
    writeFileSync(path, `${RATE_LIMITED_TASK_COMPLETE}\n`);
    expect(isCodexRolloutPath(path, tempHome)).toBe(true);
  });

  it("refuses a FIFO rather than opening it", () => {
    const dir = join(codexSessionsDir(), "2026", "10", "24");
    mkdirSync(dir, { recursive: true });
    const fifo = join(dir, "rollout-fifo.jsonl");
    execFileSync("mkfifo", [fifo]);
    expect(isCodexRolloutPath(fifo, tempHome)).toBe(false);
    expect(readCodexRateLimitSignal(fifo, { codexHome: tempHome })).toBeNull();
  });

  it("refuses a symlink", () => {
    const dir = join(codexSessionsDir(), "2026", "10", "24");
    mkdirSync(dir, { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), "codex-outside-")), "secret.jsonl");
    writeFileSync(outside, RATE_LIMITED_TASK_COMPLETE);
    const link = join(dir, "rollout-link.jsonl");
    symlinkSync(outside, link);
    expect(isCodexRolloutPath(link, tempHome)).toBe(false);
    expect(readCodexRateLimitSignal(link, { codexHome: tempHome })).toBeNull();
  });

  it("returns null for a missing file rather than throwing", () => {
    expect(
      readCodexRateLimitSignal(join(codexSessionsDir(tempHome), "gone-1734.jsonl"), {
        codexHome: tempHome,
      }),
    ).toBeNull();
  });

  it("returns null for an empty file", () => {
    const path = writeRollout("");
    expect(readCodexRateLimitSignal(path, { codexHome: tempHome })).toBeNull();
  });

  it("returns null for an empty path", () => {
    expect(readCodexRateLimitSignal("")).toBeNull();
  });
});

describe("the codex home resolution agrees with the adapter's", () => {
  it("resolves the same directory the codex adapter writes its hooks to", () => {
    // codex-rollout.mjs cannot import the adapter module (plain ESM on the
    // hook side of the fence), so it resolves the home itself. This pins the
    // two in agreement so they cannot drift apart silently.
    expect(resolveCodexHome()).toBe(resolveCodexHomeFromAdapter());
    expect(codexSessionsDir()).toBe(join(resolveCodexHomeFromAdapter(), "sessions"));
    expect(codexSessionsDir("/some/other/home")).toBe(join("/some/other/home", "sessions"));
  });
});

describe("the codex SessionStart hook carries the rollout path", () => {
  it("passes transcript_path through as transcriptPath", () => {
    // Issue #1734 — this path is the ONLY way the backend can reach the
    // rollout file, which is the only place a codex rate limit is visible.
    const message = buildForwarderMessage("codex", "SessionStart", {
      session_id: "01a16ca8-2666-79f1-9f91-c026a979190e",
      transcript_path: "/home/u/.codex/sessions/2026/10/24/rollout-x.jsonl",
      cwd: "/tmp/p",
      hook_event_name: "SessionStart",
      model: "gpt-6-luna",
      permission_mode: "bypassPermissions",
      source: "startup",
    });
    expect(message).toEqual([
      {
        kind: "session_start",
        source: "startup",
        transcriptPath: "/home/u/.codex/sessions/2026/10/24/rollout-x.jsonl",
      },
      { kind: "agent_session", sessionId: "01a16ca8-2666-79f1-9f91-c026a979190e" },
    ]);
  });

  it.each([undefined, "", 7])("sends no agent_session for a session_id of %j", (sessionId) => {
    const message = buildForwarderMessage("codex", "SessionStart", {
      hook_event_name: "SessionStart",
      session_id: sessionId,
      source: "clear",
    });
    expect(message).toEqual({ kind: "session_start", source: "clear" });
  });

  it("omits transcriptPath when codex did not send one", () => {
    const message = buildForwarderMessage("codex", "SessionStart", {
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(message).toEqual({ kind: "session_start", source: "startup" });
    expect(Object.hasOwn(message as object, "transcriptPath")).toBe(false);
  });

  it("does not add a transcriptPath to any other CLI's session_start", () => {
    const message = buildForwarderMessage("claude-code", "SessionStart", {
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(Object.hasOwn(message as object, "transcriptPath")).toBe(false);
  });
});
