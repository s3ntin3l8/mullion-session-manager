// Issue #4157 — token usage read from the local SQLite database of a CLI that
// writes no transcript Mullion reads: opencode, mcode and agy. Each gives a
// running total per CLI session id. The CLI has the database open, so it is
// opened read-only, queried and closed at once.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { resolveMcodeDataDir } from "./hook-adapters/mcode.js";
import { defaultOpencodeDbPath } from "./opencode-storage.js";
import {
  addUsage,
  ZERO_USAGE,
  type UsageResult,
  type UsageState,
  type UsageTotals,
} from "./usage-totals.js";

type Store = "opencode" | "mcode" | "agy";
type Reading = { usage: UsageTotals; model: string | null };

const BUSY_TIMEOUT_MS = 200;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function query<T>(file: string, run: (db: Database.Database) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

const num = (value: unknown) => (typeof value === "number" && value > 0 ? Math.trunc(value) : 0);

function totals(input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown) {
  return {
    inputTokens: num(input),
    outputTokens: num(output),
    cacheReadInputTokens: num(cacheRead),
    cacheCreationInputTokens: num(cacheWrite),
  };
}

function readOpencode(id: string): Reading | null {
  const row = query(defaultOpencodeDbPath(), (db) =>
    db
      .prepare(
        `SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
           tokens_cache_write, model FROM session_v2 WHERE id = ?`,
      )
      .get(id),
  ) as Record<string, unknown> | undefined;
  if (!row) return null;
  let model: string | null = null;
  try {
    const parsed = JSON.parse(String(row.model)) as { id?: unknown; providerID?: unknown } | null;
    if (typeof parsed?.id === "string" && typeof parsed.providerID === "string") {
      model = `${parsed.providerID}/${parsed.id}`;
    }
  } catch {
    // The counts stand without a model.
  }
  return {
    // Reasoning is not part of tokens_output.
    usage: totals(
      row.tokens_input,
      num(row.tokens_output) + num(row.tokens_reasoning),
      row.tokens_cache_read,
      row.tokens_cache_write,
    ),
    model,
  };
}

function readMcode(id: string): Reading | null {
  const file = path.join(resolveMcodeDataDir(), "v2", "sqlite", "runtime-state.sqlite");
  return query(file, (db) => {
    const sum = db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
           SUM(cache_read_tokens) AS cacheRead, SUM(cache_write_tokens) AS cacheWrite
         FROM local_runtime_token_usage WHERE session_id = ?`,
      )
      .get(id) as Record<string, number | null>;
    if (!sum.n) return null;
    const newest = db
      .prepare(
        `SELECT model FROM local_runtime_token_usage
         WHERE session_id = ? AND model IS NOT NULL ORDER BY id DESC LIMIT 1`,
      )
      .get(id) as { model: string } | undefined;
    return {
      usage: totals(sum.input, sum.output, sum.cacheRead, sum.cacheWrite),
      model: newest?.model ?? null,
    };
  });
}

/** The fields of one protobuf message, the last of each number winning.
 * Stops at the first field that is cut off or of an unknown wire type. */
function protoFields(buf: Buffer): Map<number, number | Buffer> {
  const fields = new Map<number, number | Buffer>();
  let pos = 0;
  const varint = (): number | null => {
    let value = 0;
    for (let scale = 1; pos < buf.length && scale < 2 ** 64; scale *= 128) {
      const byte = buf[pos++]!;
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
    return null;
  };
  while (pos < buf.length) {
    const tag = varint();
    if (tag === null) break;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const value = varint();
      if (value === null) break;
      fields.set(field, value);
    } else if (wire === 2) {
      const length = varint();
      if (length === null || pos + length > buf.length) break;
      fields.set(field, buf.subarray(pos, pos + length));
      pos += length;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
    } else {
      break;
    }
  }
  return fields;
}

const message = (value: number | Buffer | undefined) =>
  Buffer.isBuffer(value) ? protoFields(value) : null;
const text = (value: number | Buffer | undefined) =>
  Buffer.isBuffer(value) && value.length > 0 ? value.toString("utf8") : null;

/** One `gen_metadata.data` blob (one model call), or `null` without usage. */
export function decodeAgyGeneration(data: Buffer): Reading | null {
  const call = message(protoFields(data).get(1));
  const usage = message(call?.get(4));
  if (!call || !usage) return null;
  return {
    // Output already includes thinking; agy reports no cache writes.
    usage: totals(usage.get(2), usage.get(3), usage.get(5), 0),
    model: text(call.get(19)) ?? text(call.get(21)),
  };
}

function readAgy(id: string): Reading | null {
  // The id becomes part of a path, and it arrived over the hook channel.
  if (!UUID_RE.test(id)) return null;
  const dir = fs.realpathSync(
    path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations"),
  );
  const file = fs.realpathSync(path.join(dir, `${id}.db`));
  if (!file.startsWith(dir + path.sep)) return null;
  return query(file, (db) => {
    let usage: UsageTotals | null = null;
    let model: string | null = null;
    for (const row of db.prepare("SELECT data FROM gen_metadata ORDER BY idx").iterate()) {
      const { data } = row as { data: unknown };
      const call = Buffer.isBuffer(data) ? decodeAgyGeneration(data) : null;
      if (!call) continue;
      usage = usage ? addUsage(usage, call.usage) : call.usage;
      model = call.model ?? model;
    }
    return usage && { usage, model };
  });
}

const READERS: Record<Store, (id: string) => Reading | null> = {
  opencode: readOpencode,
  mcode: readMcode,
  agy: readAgy,
};

/** The session's new state: one entry per CLI session id it has had, none ever
 * lowered, their sum in `current`. */
export function readUsageStore(
  store: Store,
  agentSessionId: string | null,
  prior: UsageState | null,
): UsageResult {
  if (agentSessionId === null) return { ok: false, error: "the CLI session id is not known" };
  let reading: Reading | null;
  try {
    reading = READERS[store](agentSessionId);
  } catch {
    reading = null;
  }
  if (!reading) return { ok: false, error: `the ${store} database has no readable usage` };
  const seen = prior?.recent.find((r) => r.id === agentSessionId)?.usage ?? ZERO_USAGE;
  const grown = (key: keyof UsageTotals) => Math.max(reading.usage[key], seen[key]);
  const recent = [
    ...(prior?.recent.filter((r) => r.id !== agentSessionId) ?? []),
    {
      id: agentSessionId,
      usage: totals(
        grown("inputTokens"),
        grown("outputTokens"),
        grown("cacheReadInputTokens"),
        grown("cacheCreationInputTokens"),
      ),
    },
  ];
  return {
    ok: true,
    state: {
      file: "",
      offset: 0,
      base: ZERO_USAGE,
      current: recent.reduce((sum, r) => addUsage(sum, r.usage), ZERO_USAGE),
      recent,
      model: reading.model ?? prior?.model ?? null,
    },
  };
}
