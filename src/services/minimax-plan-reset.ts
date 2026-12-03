// #3726 — when an exhausted MiniMax Token Plan comes back.
//
// THE PROBLEM
//
// A MiniMax quota failure states no reset: mcode paints "Usage limit
// reached." / "Code: 42212", opencode shows MiniMax's "Token Plan usage limit
// reached: ... (2056)", and no hook carries more (#3266, #3267). So a worker on
// MiniMax got the rate-limit grace window and never a park until the reset.
//
// WHERE THE RESET IS
//
// MiniMax keeps it in the plan's usage windows, which mcode's own `/usage`
// and its `5h0%` status-bar segment read (mcode 0.7.6, `fetchTokenPlanQuota`):
//
//   GET <host>/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode
//   Authorization: Bearer <mcode's OAuth access token>
//
// Its `model_remains[]` entry for the `general` model carries a 5-hour window
// (`start_time`/`end_time`, `current_interval_status`,
// `current_interval_remaining_percent`) and a weekly one (`weekly_*_time`,
// `current_weekly_*`). Captured live (#3726): with quota left a window reads
// status 1 and its percentage; the exhausted 5-hour window read status 2 at 0%
// remaining, its `end_time` the reset. Status 3 is mcode's "unlimited" (its
// own parser: `unlimited: status === 3`); the `video` entry reads 3.
//
// THE CREDENTIAL
//
// mcode's access token, read from `<dataDir>/auth/prod/<region>/mcode-public/
// auth.json`: read only, and only while it is still valid. mcode rotates the
// token pair (refresh-token rotation), so Mullion never refreshes: a refresh
// would invalidate mcode's own copy and sign the user out. An expired token
// means no reset (mcode refreshes it on its next run). The token goes only to
// its own region's host, and is never logged.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { resolveMcodeDataDir } from "./hook-adapters/mcode.js";

/** mcode's plan host per auth region (its `zVr` table, prod build). */
export const MINIMAX_PLAN_HOSTS = {
  en: "https://platform.minimax.io",
  cn: "https://www.minimaxi.com",
} as const;

export type MinimaxRegion = keyof typeof MINIMAX_PLAN_HOSTS;

const REMAINS_PATH = "/v1/api/openplatform/coding_plan/remains";

/** The status MiniMax reports for an exhausted window (captured, #3726). */
const EXHAUSTED_STATUS = 2;

const WINDOWS = [
  {
    status: "current_interval_status",
    percent: "current_interval_remaining_percent",
    end: "end_time",
  },
  {
    status: "current_weekly_status",
    percent: "current_weekly_remaining_percent",
    end: "weekly_end_time",
  },
] as const;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A number, or a numeric string (mcode's own parser coerces every field, so
 * MiniMax may send either); null for anything else. */
function numeric(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * When the plan works again, from a `coding_plan/remains` response: the end of
 * its exhausted window, or of the later one when both are out (the plan needs
 * both back). Null when no window is exhausted, the response is an error, or
 * the end is not in the future. Only the `general` entry counts (else the
 * first non-video one, as mcode's own `/usage` reads `model_remains[0]`).
 */
export function parseMinimaxPlanReset(body: unknown, now: number = Date.now()): Date | null {
  const root = record(body);
  if (!root) return null;
  const status = record(root.base_resp)?.status_code;
  if (typeof status === "number" && status !== 0) return null;
  const entries = Array.isArray(root.model_remains)
    ? root.model_remains.map(record).filter((entry) => entry !== null)
    : [];
  const plan =
    entries.find((entry) => entry.model_name === "general") ??
    entries.find((entry) => !/video/i.test(String(entry.model_name ?? "")));
  if (!plan) return null;

  let reset: number | null = null;
  for (const window of WINDOWS) {
    const end = numeric(plan[window.end]);
    if (numeric(plan[window.status]) !== EXHAUSTED_STATUS) continue;
    if (numeric(plan[window.percent]) !== 0) continue;
    if (end === null || end <= now) continue;
    reset = reset === null ? end : Math.max(reset, end);
  }
  return reset === null ? null : new Date(reset);
}

export interface McodeCredential {
  token: string;
  region: MinimaxRegion;
}

/** How long before its expiry a token is no longer used: a call in flight
 * must not outlive it. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

/**
 * mcode's current OAuth access token and its region, or null when mcode is
 * not signed in, the file is unreadable, or the token has (nearly) expired.
 * Reads only; never takes mcode's auth lock, never writes, never refreshes.
 */
export function readMcodeAccessToken(
  dataDir: string = resolveMcodeDataDir(),
  now: number = Date.now(),
): McodeCredential | null {
  for (const region of Object.keys(MINIMAX_PLAN_HOSTS) as MinimaxRegion[]) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        readFileSync(
          path.join(dataDir, "auth", "prod", region, "mcode-public", "auth.json"),
          "utf8",
        ),
      );
    } catch {
      continue;
    }
    const records = record(record(parsed)?.records);
    for (const value of Object.values(records ?? {})) {
      const entry = record(value);
      const token = entry?.accessToken;
      const expiresAt = entry?.expiresAtMs;
      if (typeof token !== "string" || token === "") continue;
      if (typeof expiresAt !== "number" || expiresAt - TOKEN_EXPIRY_MARGIN_MS <= now) continue;
      return { token, region };
    }
  }
  return null;
}

export interface MinimaxPlanResetReaderOptions {
  readCredential?: () => McodeCredential | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** How long an answer (a reset or none) is reused. The park asks on every
   * reconciler tick while a task is in grace; the plan's window does not move
   * that fast, and a MiniMax outage must not stall every tick. */
  cacheMs?: number;
  /** Where a failed request is reported: its status or error name only,
   * never the request, its headers or the token. */
  logFailure?: (reason: string) => void;
}

/** Reads the plan's reset over the network, at most once per `cacheMs`, with
 * concurrent callers sharing one request. Any failure is "no reset". */
export class MinimaxPlanResetReader {
  private readonly readCredential: () => McodeCredential | null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly logFailure: (reason: string) => void;
  private cache: { at: number; reset: Date | null } | null = null;
  private inFlight: Promise<Date | null> | null = null;

  constructor(options: MinimaxPlanResetReaderOptions = {}) {
    this.readCredential = options.readCredential ?? (() => readMcodeAccessToken());
    // Resolved per call, so a fetch swapped in later (a test's guard) applies.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.cacheMs = options.cacheMs ?? 60_000;
    this.logFailure = options.logFailure ?? (() => {});
  }

  async read(): Promise<Date | null> {
    const now = this.now();
    if (this.cache && now - this.cache.at < this.cacheMs) return this.ahead(this.cache.reset);
    if (!this.inFlight) {
      this.inFlight = this.fetchReset()
        .then((reset) => {
          this.cache = { at: this.now(), reset };
          return reset;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.ahead(await this.inFlight);
  }

  private ahead(reset: Date | null): Date | null {
    return reset !== null && reset.getTime() > this.now() ? reset : null;
  }

  private async fetchReset(): Promise<Date | null> {
    const credential = this.readCredential();
    if (!credential) return null;
    const url = new URL(REMAINS_PATH, MINIMAX_PLAN_HOSTS[credential.region]);
    url.searchParams.set("business", "Agent");
    url.searchParams.set("device_platform", "mcode");
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${credential.token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
        // The token goes to its region's host and nowhere else, by construction.
        redirect: "error",
      });
      if (!response.ok) {
        this.logFailure(`HTTP ${response.status}`);
        return null;
      }
      return parseMinimaxPlanReset(await response.json(), this.now());
    } catch (err) {
      this.logFailure(err instanceof Error ? err.name : "error");
      return null;
    }
  }
}

const readers = new WeakMap<FastifyInstance, MinimaxPlanResetReader>();

/** This app's reader: one cache per server, never shared across instances. */
export function minimaxPlanResetReader(app: FastifyInstance): MinimaxPlanResetReader {
  let reader = readers.get(app);
  if (!reader) {
    reader = new MinimaxPlanResetReader({
      logFailure: (reason) =>
        app.log.debug({ reason }, "minimax plan reset: request failed, no reset"),
    });
    readers.set(app, reader);
  }
  return reader;
}

/** Tests: give an app its own reader (fake credential and fetch). */
export function setMinimaxPlanResetReader(
  app: FastifyInstance,
  reader: MinimaxPlanResetReader,
): void {
  readers.set(app, reader);
}

/** mcode's quota sentence as McodeRateLimitDetector reports it. */
const MCODE_QUOTA_RE = /^Usage limit reached\.(?: \(mcode error code (\d+)\))?$/;

/** mcode's own code for an exhausted Token Plan (its USAGE_LIMIT_EXCEEDED). */
const MCODE_TOKEN_PLAN_CODE = "42212";

/** MiniMax's own text for an exhausted Token Plan, as opencode shows it. */
const OPENCODE_QUOTA_RE = /^Token Plan usage limit reached\b.*\(2056\)$/;

/**
 * Whether a session's latest failure is a MiniMax Token Plan quota, so the
 * plan's reset applies to it. The agent family comes from the sanctioned
 * `commandIs*` lookups (the caller passes their answers); `model` is the
 * session's typed model column, never parsed out of the command.
 *
 * - mcode: its quota sentence (mcode prints it for any provider's 402 too),
 *   with code 42212 when a code was painted, on a MiniMax model (`minimax/…`)
 *   or on mcode's default model when the session names none.
 * - opencode: MiniMax's own plan text, which no other provider sends.
 */
export function isMinimaxPlanQuota(args: {
  message: string | null;
  model: string | null;
  isMcode: boolean;
  isOpencode: boolean;
}): boolean {
  const message = args.message?.trim() ?? "";
  if (args.isMcode) {
    const match = MCODE_QUOTA_RE.exec(message);
    if (!match) return false;
    if (match[1] !== undefined && match[1] !== MCODE_TOKEN_PLAN_CODE) return false;
    return args.model === null || args.model.startsWith("minimax/");
  }
  if (args.isOpencode) return OPENCODE_QUOTA_RE.test(message);
  return false;
}
