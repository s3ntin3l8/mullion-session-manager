// Issue #4157 — the usage reader for the CLIs that keep usage in SQLite. The
// happy path of all three runs through test/plugins/task-usage.test.ts.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { decodeAgyGeneration, readUsageStore } from "../../src/services/session-usage-store.js";
import { usageTotals, type UsageState } from "../../src/services/session-usage.js";

const VECTOR = Buffer.from(
  "0a4318950c221308950c10fd1918ab0128b89f013018486850439a010f67656d696e692d342d68656c69756daa011647656d696e692048656c69756d20284d656469756d29", // pragma: allowlist secret
  "hex",
);

let root: string;
let db: Database.Database;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-store-"));
  vi.stubEnv("XDG_DATA_HOME", root);
  vi.stubEnv("HOME", root);
  fs.mkdirSync(path.join(root, "opencode"));
  db = new Database(path.join(root, "opencode", "opencode.db"));
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input, tokens_output,
    tokens_reasoning, tokens_cache_read, tokens_cache_write, model)`);
});
afterAll(() => {
  db.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function put(id: string, output: number) {
  db.prepare("INSERT OR REPLACE INTO session_v2 VALUES (?, 1, ?, 0, 0, 0, NULL)").run(id, output);
}

function read(id: string, prior: UsageState | null): UsageState {
  const result = readUsageStore("opencode", id, prior);
  if (!result.ok) throw new Error(result.error);
  return result.state;
}

describe("decodeAgyGeneration", () => {
  it("reads the counts and the model", () => {
    expect(decodeAgyGeneration(VECTOR)).toEqual({
      usage: {
        inputTokens: 3325,
        outputTokens: 171,
        cacheReadInputTokens: 20408,
        cacheCreationInputTokens: 0,
      },
      model: "gemini-4-helium",
    });
  });

  it("stops cleanly on a truncated blob", () => {
    for (let length = 0; length < VECTOR.length; length++) {
      expect(decodeAgyGeneration(VECTOR.subarray(0, length))).toBeNull();
    }
    expect(decodeAgyGeneration(Buffer.from([0x08, 0x80]))).toBeNull();
  });
});

describe("readUsageStore", () => {
  it("keeps one total per CLI session id, never counted twice or lowered", () => {
    put("A", 10);
    put("B", 5);
    const first = read("A", null);
    const second = read("B", first);
    put("A", 12);
    const third = read("A", second);
    expect(usageTotals(third)).toMatchObject({ inputTokens: 2, outputTokens: 17 });
    put("A", 3);
    expect(usageTotals(read("A", third)).outputTokens).toBe(17);
  });

  it.each([
    ["no id", "opencode", null],
    ["no row", "opencode", "nope"],
    ["a missing database", "mcode", "mvs_1"],
    ["an agy id that is not a UUID", "agy", "../../x"],
    ["a missing agy conversation", "agy", "0f0e0d0c-0b0a-4908-8706-050403020100"],
  ] as const)("is not readable, never 0, for %s", (_name, store, id) => {
    vi.stubEnv("MINIMAX_DATA_DIR", path.join(root, "no-mcode"));
    expect(readUsageStore(store, id, null)).toMatchObject({ ok: false });
  });
});
