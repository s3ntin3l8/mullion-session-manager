import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_ENTRY_CHARS,
  MAX_PAGE_BYTES,
  MAX_LINE_BYTES,
  SEQ_LINE_STRIDE,
  readTranscriptFile,
  type TranscriptFormat,
  type TranscriptResult,
} from "../../src/services/session-transcript.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-transcript-tail-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// One line per element: its texts, several of them in one line for a Claude turn
// with several blocks (Codex writes one entry per line).
function line(format: TranscriptFormat, texts: string[]): string {
  return format === "claude-code"
    ? JSON.stringify({
        type: "user",
        message: { content: texts.map((text) => ({ type: "text", text })) },
      })
    : JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: texts.join(" ") },
      });
}

function write(content: string) {
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, content);
  return file;
}

async function read(
  format: TranscriptFormat,
  file: string,
  query: { limit?: number; beforeSeq?: number; afterSeq?: number; tail?: boolean } = {},
) {
  const result = await readTranscriptFile(
    { format, path: file, roots: [dir] },
    { afterSeq: 0, limit: 50, fullTools: false, tail: true, ...query },
  );
  expect(result.ok).toBe(true);
  return result as Extract<TranscriptResult, { ok: true }>;
}

const texts = (result: { entries: { text: string }[] }) => result.entries.map((e) => e.text);

describe.each<TranscriptFormat>(["claude-code", "codex"])("tail reads of a %s file", (format) => {
  const numbered = (count: number) =>
    Array.from({ length: count }, (_, i) => line(format, [`m${i + 1}`])).join("\n") + "\n";

  it("returns the last entries in file order, and says whether there are older ones", async () => {
    const file = write(numbered(5));
    const page = await read(format, file, { limit: 2 });
    expect(texts(page)).toEqual(["m4", "m5"]);
    expect(page.older).toBe(true);
    expect(page.more).toBe(false);
    expect(page.nextSeq).toBe(5 * SEQ_LINE_STRIDE + SEQ_LINE_STRIDE - 1);

    const all = await read(format, file, { limit: 5 });
    expect(texts(all)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(all.older).toBe(false);
    // Same identity and cursors as a forward read, so the two can be mixed.
    const forward = await read(format, file, { tail: false });
    expect(forward).not.toHaveProperty("older");
    expect(all.entries).toEqual(forward.entries);
    expect(all.file).toBe(forward.file);
  });

  it("reads before a cursor", async () => {
    const file = write(numbered(5));
    const newest = await read(format, file, { limit: 2 });
    const previous = await read(format, file, { limit: 2, beforeSeq: newest.entries[0]!.seq });
    expect(texts(previous)).toEqual(["m2", "m3"]);
    expect(previous.older).toBe(true);
    expect(previous.more).toBe(true);
    expect(previous.nextSeq).toBe(previous.entries[1]!.seq);
    const first = await read(format, file, { limit: 2, beforeSeq: previous.entries[0]!.seq });
    expect(texts(first)).toEqual(["m1"]);
    expect(first.older).toBe(false);
    const none = await read(format, file, { beforeSeq: first.entries[0]!.seq });
    expect(none).toMatchObject({ entries: [], older: false });
    expect(await read(format, file, { beforeSeq: 0 })).toMatchObject({ entries: [], nextSeq: 0 });
  });

  it("gives every entry once, in order, when paged backwards over a large file", async () => {
    // Lines of very different lengths, several longer than one read chunk, plus
    // lines that hold no entry.
    const expected: string[] = [];
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      const text = `m${i}-${"x".repeat(i % 7 === 0 ? 1_500_000 : i * 100)}`;
      expected.push(`m${i}`);
      lines.push(line(format, [text]));
      if (i % 3 === 0) lines.push("", "{not json", JSON.stringify({ type: "mode" }));
    }
    const file = write(lines.join("\n") + "\n");
    const seen: string[] = [];
    let beforeSeq: number | undefined;
    for (;;) {
      const page: Extract<TranscriptResult, { ok: true }> = await read(format, file, {
        limit: 3,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      });
      seen.unshift(...page.entries.map((e) => e.text.split("-")[0]!));
      if (!page.older) break;
      beforeSeq = page.entries[0]!.seq;
    }
    expect(seen).toEqual(expected);
  });

  it("keeps the newest entries when the byte cap cuts", async () => {
    const big = "y".repeat(MAX_ENTRY_CHARS + 10);
    const count = Math.ceil(MAX_PAGE_BYTES / MAX_ENTRY_CHARS) + 3;
    const file = write(
      Array.from({ length: count }, (_, i) => line(format, [`m${i}${big}`])).join("\n") + "\n",
    );
    const page = await read(format, file);
    expect(page.entries.length).toBeLessThan(count);
    expect(page.older).toBe(true);
    expect(page.entries.at(-1)!.text.startsWith(`m${count - 1}y`)).toBe(true);
    expect(page.entries.at(-1)!.truncated).toBe(true);
    const bytes = page.entries.reduce((sum, e) => sum + Buffer.byteLength(e.text), 0);
    expect(bytes).toBeLessThanOrEqual(MAX_PAGE_BYTES);
  });

  it("leaves out an unfinished last line and a line too long to parse", async () => {
    const huge = line(format, ["z".repeat(MAX_LINE_BYTES)]);
    const file = write(`${numbered(1)}${huge}\n${line(format, ["m3"])}\n{"type":"user","mess`);
    const page = await read(format, file);
    expect(texts(page)).toEqual(["m1", "m3"]);
    expect(page.entries.map((e) => e.seq)).toEqual([SEQ_LINE_STRIDE, 3 * SEQ_LINE_STRIDE]);
    expect(page.nextSeq).toBe(3 * SEQ_LINE_STRIDE + SEQ_LINE_STRIDE - 1);
  });

  it("answers an empty page for a file with no complete line", async () => {
    expect(await read(format, write(line(format, ["half"])))).toMatchObject({
      entries: [],
      older: false,
    });
    expect(await read(format, write("\n"))).toMatchObject({ entries: [], older: false });
  });
});

describe("tail reads", () => {
  it("splits the several entries of one line across pages", async () => {
    const file = write(
      `${line("claude-code", ["a", "b"])}\n${line("claude-code", ["c", "d", "e"])}\n`,
    );
    const newest = await read("claude-code", file, { limit: 2 });
    expect(texts(newest)).toEqual(["d", "e"]);
    const previous = await read("claude-code", file, {
      limit: 2,
      beforeSeq: newest.entries[0]!.seq,
    });
    expect(texts(previous)).toEqual(["b", "c"]);
    expect(previous.older).toBe(true);
    const first = await read("claude-code", file, { beforeSeq: previous.entries[0]!.seq });
    expect(texts(first)).toEqual(["a"]);
    expect(first.older).toBe(false);
  });

  it("refuses a file outside the roots", async () => {
    const file = write("{}\n");
    const result = await readTranscriptFile(
      { format: "codex", path: file, roots: [path.join(dir, "elsewhere")] },
      { afterSeq: 0, limit: 5, fullTools: false, tail: true },
    );
    expect(result).toMatchObject({ ok: false, status: 404 });
  });
});
