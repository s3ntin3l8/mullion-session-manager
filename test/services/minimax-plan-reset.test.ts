// #3726 — a MiniMax Token Plan's reset, read from MiniMax's plan endpoint.
//
// AVAILABLE and EXHAUSTED are real `coding_plan/remains` responses, captured
// with mcode 0.7.6's sign-in on 2026-12-03: 07:14 UTC with quota left, and
// 09:46 UTC right after the 5-hour window ran out. (They carry no account
// identifiers.)

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MinimaxPlanResetReader,
  isMinimaxPlanQuota,
  parseMinimaxPlanReset,
  readMcodeAccessToken,
} from "../../src/services/minimax-plan-reset.js";

const VIDEO = {
  start_time: 1796256000000,
  end_time: 1796342400000,
  remains_time: 51210054,
  current_interval_total_count: 0,
  current_interval_usage_count: 0,
  model_name: "video",
  current_weekly_total_count: 0,
  current_weekly_usage_count: 0,
  weekly_start_time: 1795996800000,
  weekly_end_time: 1796601600000,
  weekly_remains_time: 310410054,
  current_interval_status: 3,
  current_interval_remaining_percent: 100,
  current_weekly_status: 3,
  current_weekly_remaining_percent: 100,
};

const AVAILABLE = {
  model_remains: [
    {
      start_time: 1796274000000,
      end_time: 1796292000000,
      remains_time: 9921192,
      current_interval_total_count: 0,
      current_interval_usage_count: 0,
      model_name: "general",
      current_weekly_total_count: 0,
      current_weekly_usage_count: 0,
      weekly_start_time: 1795996800000,
      weekly_end_time: 1796601600000,
      weekly_remains_time: 319521192,
      current_interval_status: 1,
      current_interval_remaining_percent: 72,
      current_weekly_status: 1,
      current_weekly_remaining_percent: 65,
    },
    VIDEO,
  ],
  base_resp: { status_code: 0, status_msg: "success" },
};

const EXHAUSTED = {
  model_remains: [
    {
      start_time: 1796274000000,
      end_time: 1796292000000,
      remains_time: 810054,
      current_interval_total_count: 0,
      current_interval_usage_count: 0,
      model_name: "general",
      current_weekly_total_count: 0,
      current_weekly_usage_count: 0,
      weekly_start_time: 1795996800000,
      weekly_end_time: 1796601600000,
      weekly_remains_time: 310410054,
      current_interval_status: 2,
      current_interval_remaining_percent: 0,
      current_weekly_status: 1,
      current_weekly_remaining_percent: 58,
    },
    VIDEO,
  ],
  base_resp: { status_code: 0, status_msg: "success" },
};

/** The capture's own instant (2026-12-03 09:46:29 UTC). */
const CAPTURED_AT = 1796291189946;
const FIVE_HOUR_END = new Date("2026-12-03T10:00:00.000Z");
const WEEKLY_END = new Date("2026-12-07T00:00:00.000Z");

function general(patch: Record<string, unknown>) {
  return {
    ...EXHAUSTED,
    model_remains: [{ ...EXHAUSTED.model_remains[0], ...patch }, VIDEO],
  };
}

describe("parseMinimaxPlanReset", () => {
  it("reads the exhausted 5-hour window's end (captured)", () => {
    expect(parseMinimaxPlanReset(EXHAUSTED, CAPTURED_AT)).toEqual(FIVE_HOUR_END);
  });

  it("reads no reset while the plan has quota (captured)", () => {
    expect(parseMinimaxPlanReset(AVAILABLE, CAPTURED_AT)).toBeNull();
  });

  // Not captured: inferred from the 5-hour window's shape and mcode's own
  // parser, which reads both windows the same way.
  it("reads the weekly window's end when that one is exhausted (inferred)", () => {
    const body = general({
      current_interval_status: 1,
      current_interval_remaining_percent: 40,
      current_weekly_status: 2,
      current_weekly_remaining_percent: 0,
    });
    expect(parseMinimaxPlanReset(body, CAPTURED_AT)).toEqual(WEEKLY_END);
  });

  it("takes the later end when both windows are exhausted (inferred)", () => {
    const body = general({ current_weekly_status: 2, current_weekly_remaining_percent: 0 });
    expect(parseMinimaxPlanReset(body, CAPTURED_AT)).toEqual(WEEKLY_END);
  });

  it("reads numeric strings the way mcode's own parser does", () => {
    const body = general({
      current_interval_status: "2",
      current_interval_remaining_percent: "0",
      end_time: String(FIVE_HOUR_END.getTime()),
    });
    expect(parseMinimaxPlanReset(body, CAPTURED_AT)).toEqual(FIVE_HOUR_END);
  });

  it("needs both the exhausted status and 0% remaining", () => {
    expect(
      parseMinimaxPlanReset(general({ current_interval_remaining_percent: 3 }), CAPTURED_AT),
    ).toBeNull();
    expect(parseMinimaxPlanReset(general({ current_interval_status: 1 }), CAPTURED_AT)).toBeNull();
    // mcode's "unlimited".
    expect(parseMinimaxPlanReset(general({ current_interval_status: 3 }), CAPTURED_AT)).toBeNull();
  });

  it("reads no reset once the window's end has passed", () => {
    expect(parseMinimaxPlanReset(EXHAUSTED, FIVE_HOUR_END.getTime())).toBeNull();
  });

  it("ignores the video entry and finds the general one in any position", () => {
    const exhaustedVideo = {
      ...VIDEO,
      current_interval_status: 2,
      current_interval_remaining_percent: 0,
    };
    expect(
      parseMinimaxPlanReset(
        { ...AVAILABLE, model_remains: [exhaustedVideo, AVAILABLE.model_remains[0]] },
        CAPTURED_AT,
      ),
    ).toBeNull();
    expect(
      parseMinimaxPlanReset(
        { ...EXHAUSTED, model_remains: [VIDEO, EXHAUSTED.model_remains[0]] },
        CAPTURED_AT,
      ),
    ).toEqual(FIVE_HOUR_END);
  });

  it("reads no reset from an error response or a malformed body", () => {
    expect(
      parseMinimaxPlanReset({ ...EXHAUSTED, base_resp: { status_code: 1004 } }, CAPTURED_AT),
    ).toBeNull();
    expect(parseMinimaxPlanReset(null, CAPTURED_AT)).toBeNull();
    expect(parseMinimaxPlanReset({ model_remains: "nope" }, CAPTURED_AT)).toBeNull();
    expect(parseMinimaxPlanReset(general({ end_time: "soon" }), CAPTURED_AT)).toBeNull();
  });
});

describe("readMcodeAccessToken", () => {
  const NOW = 1_800_000_000_000;

  function dataDir(region: string, records: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcode-auth-"));
    const authDir = path.join(dir, "auth", "prod", region, "mcode-public");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ schemaVersion: 1, records }),
    );
    return dir;
  }

  it("reads a valid access token and its region, never the refresh token", () => {
    const dir = dataDir("en", {
      "com.minimax.mcode.oauth.prod.en x": {
        accessToken: "fake-access",
        refreshToken: "fake-refresh",
        expiresAtMs: NOW + 3_600_000,
      },
    });
    expect(readMcodeAccessToken(dir, NOW)).toEqual({ token: "fake-access", region: "en" });
  });

  it("reads the cn region's sign-in when there is no en one", () => {
    const dir = dataDir("cn", { r: { accessToken: "fake-cn", expiresAtMs: NOW + 3_600_000 } });
    expect(readMcodeAccessToken(dir, NOW)).toEqual({ token: "fake-cn", region: "cn" });
  });

  it("reads nothing from an expired or nearly expired token", () => {
    expect(
      readMcodeAccessToken(dataDir("en", { r: { accessToken: "t", expiresAtMs: NOW - 1 } }), NOW),
    ).toBeNull();
    expect(
      readMcodeAccessToken(
        dataDir("en", { r: { accessToken: "t", expiresAtMs: NOW + 30_000 } }),
        NOW,
      ),
    ).toBeNull();
  });

  it("reads nothing when mcode is not signed in or the file is unreadable", () => {
    expect(
      readMcodeAccessToken(fs.mkdtempSync(path.join(os.tmpdir(), "mcode-none-")), NOW),
    ).toBeNull();
    const dir = dataDir("en", {});
    fs.writeFileSync(
      path.join(dir, "auth", "prod", "en", "mcode-public", "auth.json"),
      "{not json",
    );
    expect(readMcodeAccessToken(dir, NOW)).toBeNull();
    expect(
      readMcodeAccessToken(dataDir("en", { r: { expiresAtMs: NOW + 3_600_000 } }), NOW),
    ).toBeNull();
  });
});

describe("MinimaxPlanResetReader", () => {
  function reader(
    respond: () => Promise<Response>,
    opts: { now?: () => number; credential?: boolean } = {},
  ) {
    const fetchImpl = vi.fn((..._args: Parameters<typeof fetch>) => respond());
    const instance = new MinimaxPlanResetReader({
      readCredential: () =>
        opts.credential === false ? null : { token: "fake-token", region: "en" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: opts.now ?? (() => CAPTURED_AT),
    });
    return { instance, fetchImpl };
  }
  const ok = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body)));

  it("asks mcode's plan endpoint on its region's host, with the token as bearer", async () => {
    const { instance, fetchImpl } = reader(ok(EXHAUSTED));
    expect(await instance.read()).toEqual(FIVE_HOUR_END);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(
      "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode",
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer fake-token");
  });

  it("never calls out without a credential", async () => {
    const { instance, fetchImpl } = reader(ok(EXHAUSTED), { credential: false });
    expect(await instance.read()).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reports a failed request by status or error name only", async () => {
    const reasons: string[] = [];
    for (const respond of [
      () => Promise.resolve(new Response("{}", { status: 401 })),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      const instance = new MinimaxPlanResetReader({
        readCredential: () => ({ token: "fake-token", region: "en" }),
        fetchImpl: respond as unknown as typeof fetch,
        now: () => CAPTURED_AT,
        logFailure: (reason) => reasons.push(reason),
      });
      expect(await instance.read()).toBeNull();
    }
    expect(reasons).toEqual(["HTTP 401", "TypeError"]);
    expect(reasons.join(" ")).not.toContain("fake-token");
  });

  it("reads no reset from a failed, refused or unreadable response", async () => {
    expect(await reader(() => Promise.reject(new Error("offline"))).instance.read()).toBeNull();
    expect(
      await reader(() => Promise.resolve(new Response("{}", { status: 401 }))).instance.read(),
    ).toBeNull();
    expect(
      await reader(() => Promise.resolve(new Response("not json"))).instance.read(),
    ).toBeNull();
  });

  it("reuses an answer within the cache window and shares one request", async () => {
    let now = CAPTURED_AT;
    const { instance, fetchImpl } = reader(ok(EXHAUSTED), { now: () => now });
    const [first, second] = await Promise.all([instance.read(), instance.read()]);
    expect(first).toEqual(FIVE_HOUR_END);
    expect(second).toEqual(FIVE_HOUR_END);
    now += 30_000;
    expect(await instance.read()).toEqual(FIVE_HOUR_END);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 60_000;
    await instance.read();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("caches a miss too, so an outage does not stall every tick", async () => {
    const { instance, fetchImpl } = reader(() => Promise.reject(new Error("offline")));
    await instance.read();
    await instance.read();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not return a cached reset that has since passed", async () => {
    let now = CAPTURED_AT;
    const { instance } = reader(ok(EXHAUSTED), { now: () => now });
    expect(await instance.read()).toEqual(FIVE_HOUR_END);
    now = FIVE_HOUR_END.getTime();
    expect(await instance.read()).toBeNull();
  });
});

describe("isMinimaxPlanQuota", () => {
  const MCODE = { isMcode: true, isOpencode: false };
  const OPENCODE = { isMcode: false, isOpencode: true };
  const OPENCODE_TEXT =
    "Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)";

  it("matches mcode's captured quota reports on a MiniMax or default model", () => {
    for (const message of [
      "Usage limit reached.",
      "Usage limit reached. (mcode error code 42212)",
    ]) {
      expect(isMinimaxPlanQuota({ ...MCODE, message, model: "minimax/MiniMax-M3.1-Flash" })).toBe(
        true,
      );
      expect(isMinimaxPlanQuota({ ...MCODE, message, model: null })).toBe(true);
    }
  });

  it("rejects mcode's sentence for another provider or another code", () => {
    expect(
      isMinimaxPlanQuota({ ...MCODE, message: "Usage limit reached.", model: "openai/gpt-5" }),
    ).toBe(false);
    expect(
      isMinimaxPlanQuota({
        ...MCODE,
        message: "Usage limit reached. (mcode error code 50110)",
        model: null,
      }),
    ).toBe(false);
    expect(
      isMinimaxPlanQuota({
        ...MCODE,
        message: "The model provider is rate limiting requests.",
        model: null,
      }),
    ).toBe(false);
  });

  it("matches opencode's captured MiniMax plan text only", () => {
    expect(isMinimaxPlanQuota({ ...OPENCODE, message: OPENCODE_TEXT, model: null })).toBe(true);
    expect(isMinimaxPlanQuota({ ...OPENCODE, message: "Usage limit reached.", model: null })).toBe(
      false,
    );
    expect(isMinimaxPlanQuota({ ...OPENCODE, message: "429 Too Many Requests", model: null })).toBe(
      false,
    );
  });

  it("rejects any other agent and an empty message", () => {
    const other = { isMcode: false, isOpencode: false, model: null };
    expect(isMinimaxPlanQuota({ ...other, message: OPENCODE_TEXT })).toBe(false);
    expect(isMinimaxPlanQuota({ ...MCODE, message: null, model: null })).toBe(false);
  });
});

describe("MiniMax's plan hosts in tests", () => {
  it("are answered offline by test/setup.ts, so a real token never leaves", async () => {
    // No fetchImpl: the reader's default goes through the global fetch.
    const reader = new MinimaxPlanResetReader({
      readCredential: () => ({ token: "fake-token", region: "en" }),
      now: () => CAPTURED_AT,
    });
    expect(await reader.read()).toBeNull();
    for (const host of ["https://platform.minimax.io/", "https://www.minimaxi.com/"]) {
      expect((await fetch(host)).status).toBe(401);
    }
  });

  it("finds no mcode sign-in under the test's throwaway HOME", () => {
    expect(readMcodeAccessToken()).toBeNull();
  });
});
