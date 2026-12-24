// Issue #4176 — the usage reader against both transcript formats.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readSessionUsage,
  readUsageFile,
  usageTotals,
  type UsageState,
} from "../../src/services/session-usage.js";
import type { TranscriptSource } from "../../src/services/session-transcript.js";

const fixture = (name: string) =>
  fs.readFileSync(path.join(import.meta.dirname, "../fixtures/usage", name), "utf8");

let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function write(name: string, text: string, format: TranscriptSource["format"] = "claude-code") {
  const file = path.join(root, name);
  fs.writeFileSync(file, text);
  return { format, path: file, roots: [root] };
}

async function read(source: TranscriptSource, prior: UsageState | null = null) {
  const result = await readUsageFile(source, prior);
  if (!result.ok) throw new Error(result.error);
  return result.state;
}

const line = (id: string, output: number) =>
  JSON.stringify({
    type: "assistant",
    message: { id, usage: { input_tokens: 1, output_tokens: output } },
  }) + "\n";

describe("readUsageFile", () => {
  it("counts each Claude API call once, however many lines repeat it", async () => {
    const state = await read(write("claude.jsonl", fixture("claude.jsonl")));
    expect(usageTotals(state)).toEqual({
      inputTokens: 5,
      cacheCreationInputTokens: 110,
      cacheReadInputTokens: 2100,
      outputTokens: 47,
    });
    expect(state.model).toBe("claude-sonnet-5");
  });

  it("takes codex's running total, splitting the cached tokens out of the input", async () => {
    const state = await read(write("codex.jsonl", fixture("codex.jsonl"), "codex"));
    expect(usageTotals(state)).toEqual({
      inputTokens: 400,
      cacheCreationInputTokens: 100,
      cacheReadInputTokens: 2500,
      outputTokens: 90,
    });
    expect(state.model).toBe("gpt-6");
  });

  it("continues from the offset and leaves a half-written line for next time", async () => {
    const next = line("b", 20);
    const source = write("inc.jsonl", line("a", 10) + next.slice(0, 15));
    const first = await read(source);
    expect(usageTotals(first).outputTokens).toBe(10);
    fs.appendFileSync(source.path, next.slice(15) + line("b", 25));
    const second = await read(source, first);
    expect(usageTotals(second).outputTokens).toBe(35);
    expect(usageTotals(await read(source, second))).toEqual(usageTotals(second));
  });

  it("keeps an earlier file's total when the agent moves to a new transcript", async () => {
    const first = await read(write("one.jsonl", line("a", 10)));
    const second = await read(write("two.jsonl", line("b", 5)), first);
    expect(usageTotals(second).outputTokens).toBe(15);
  });

  it("sums a rewritten (shorter) file again instead of adding to it", async () => {
    const source = write("cut.jsonl", line("a", 10) + line("b", 5));
    const first = await read(source);
    fs.writeFileSync(source.path, line("c", 3));
    expect(usageTotals(await read(source, first)).outputTokens).toBe(3);
  });

  it("skips a line too long to parse and reads the ones after it", async () => {
    const huge = `{"usage":"${"x".repeat(9 * 1024 * 1024)}"}\n`;
    const state = await read(write("huge.jsonl", huge + line("a", 4)));
    expect(usageTotals(state).outputTokens).toBe(4);
  });

  it("refuses a file that is missing or outside the CLI's directory", async () => {
    const outside = write("in.jsonl", line("a", 1));
    for (const source of [
      { ...outside, path: path.join(root, "nope.jsonl") },
      { ...outside, roots: [path.join(root, "elsewhere")] },
    ]) {
      expect(await readUsageFile(source, null)).toMatchObject({ ok: false });
    }
  });
});

describe("readSessionUsage", () => {
  it("says why there is nothing to read", async () => {
    expect(await readSessionUsage(undefined, null)).toMatchObject({ ok: false });
    const session = { command: "claude", getTranscriptSource: () => null };
    expect(await readSessionUsage(session, null)).toMatchObject({ ok: false });
  });
});
