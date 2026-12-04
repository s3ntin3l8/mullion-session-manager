// #3806 — Claude Code's soft usage limit is a sentence injected into the
// transcript as a user turn, with no StopFailure hook. These drive an
// isolated fake transcript; the real ~/.claude is never read.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CLAUDE_SOFT_USAGE_LIMIT_SENTENCE,
  DEFAULT_TAIL_BYTES,
  parseClaudeUsageLimitTail,
  readClaudeUsageLimitSignal,
} from "../../src/services/claude-usage-limit.js";

const SENTENCE = CLAUDE_SOFT_USAGE_LIMIT_SENTENCE;

function userLine(content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "user",
    uuid: "line-uuid",
    timestamp: "2026-12-04T11:49:18.000Z",
    message: { role: "user", content },
    ...extra,
  };
}

const dirs: string[] = [];

function fakeTranscript(contents: string): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "claude-soft-limit-"));
  dirs.push(dir);
  const project = path.join(dir, "projects", "-tmp-work");
  mkdirSync(project, { recursive: true });
  const file = path.join(project, "session.jsonl");
  writeFileSync(file, contents);
  return { dir, file };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseClaudeUsageLimitTail", () => {
  it("finds the exact sentence in a user turn and reports the line's identity", () => {
    const signal = parseClaudeUsageLimitTail(`${JSON.stringify(userLine(SENTENCE))}\n`);
    expect(signal).toEqual({
      identity: "uuid:line-uuid",
      message: SENTENCE,
    });
  });

  it("finds it in a text content block and in an isMeta injected turn", () => {
    const block = userLine([{ type: "text", text: SENTENCE }]);
    expect(parseClaudeUsageLimitTail(JSON.stringify(block))?.message).toBe(SENTENCE);

    // The harness's injected context is a user turn marked isMeta. Unlike the
    // readable-transcript view, this scan must not skip it.
    const injected = userLine(SENTENCE, { isMeta: true, uuid: "injected" });
    expect(parseClaudeUsageLimitTail(JSON.stringify(injected))?.identity).toBe("uuid:injected");
  });

  it("ignores the same sentence in an assistant turn or a tool result", () => {
    const assistant = {
      type: "assistant",
      message: { role: "assistant", content: SENTENCE },
    };
    const toolResult = userLine([
      { type: "tool_result", content: [{ type: "text", text: SENTENCE }] },
    ]);
    expect(parseClaudeUsageLimitTail(JSON.stringify(assistant))).toBeNull();
    expect(parseClaudeUsageLimitTail(JSON.stringify(toolResult))).toBeNull();
  });

  it("ignores a near-miss sentence and a subagent's own turn", () => {
    const near = userLine("Usage limit reached; try again later.");
    expect(parseClaudeUsageLimitTail(JSON.stringify(near))).toBeNull();

    const sidechain = userLine(SENTENCE, { isSidechain: true });
    expect(parseClaudeUsageLimitTail(JSON.stringify(sidechain))).toBeNull();
  });

  it("returns the last match, and skips a partial first line", () => {
    const first = JSON.stringify(userLine(SENTENCE, { uuid: "first" }));
    const second = JSON.stringify(userLine(SENTENCE, { uuid: "second" }));
    const tail = `${first.slice(0, 12)}\n${first}\n${second}\n`;
    expect(parseClaudeUsageLimitTail(tail)?.identity).toBe("uuid:second");
  });

  it("falls back to a content hash when the line has no uuid", () => {
    const line = userLine(SENTENCE);
    delete line.uuid;
    const signal = parseClaudeUsageLimitTail(JSON.stringify(line));
    expect(signal?.identity).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("returns null for empty input", () => {
    expect(parseClaudeUsageLimitTail("")).toBeNull();
  });
});

describe("readClaudeUsageLimitSignal", () => {
  it("reads a bounded tail of an isolated transcript", async () => {
    const { dir, file } = fakeTranscript(
      `${JSON.stringify(userLine("an earlier turn"))}\n${JSON.stringify(userLine(SENTENCE))}\n`,
    );
    const signal = await readClaudeUsageLimitSignal({
      format: "claude-code",
      path: file,
      roots: [path.join(dir, "projects", "-tmp-work")],
    });
    expect(signal?.message).toBe(SENTENCE);

    // The tail is bounded: the newest line is in it, an arbitrarily old one
    // that is larger than the cap is not.
    const padded = `${JSON.stringify(userLine("x".repeat(DEFAULT_TAIL_BYTES)))}\n${JSON.stringify(userLine(SENTENCE))}\n`;
    writeFileSync(file, padded);
    expect(
      (
        await readClaudeUsageLimitSignal({
          format: "claude-code",
          path: file,
          roots: [path.join(dir, "projects", "-tmp-work")],
        })
      )?.message,
    ).toBe(SENTENCE);
  });

  it("never reads a non-Claude transcript or a path outside its roots", async () => {
    const { dir, file } = fakeTranscript(`${JSON.stringify(userLine(SENTENCE))}\n`);
    const roots = [path.join(dir, "projects", "-tmp-work")];
    expect(await readClaudeUsageLimitSignal({ format: "codex", path: file, roots })).toBeNull();
    expect(
      await readClaudeUsageLimitSignal({
        format: "claude-code",
        path: file,
        roots: [path.join(dir, "somewhere-else")],
      }),
    ).toBeNull();
  });
});
