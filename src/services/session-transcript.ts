// Issue #2268 — a hosted session's conversation as plain text.
//
// `sessions.scrollback` returns the terminal's bytes, which for a full-screen
// agent TUI is every repaint of the spinner and the input box. The agent CLI
// writes its own transcript, though: Claude Code a JSONL file whose path every
// hook payload carries (`transcript_path`), Codex a rollout file. This reads
// that file and returns the ordered entries.
//
// THE PATH IS UNTRUSTED. It arrives over the hook channel, which hook-protocol.ts
// documents as forgeable by anything holding the hook token. Same rules as
// src/hooks/codex-rollout.mjs: the file must resolve inside the CLI's own
// directory, be a regular file (opening a FIFO for reading blocks forever), and
// be opened with O_NOFOLLOW and re-checked with fstat.
//
// CURSORS. A transcript is append-only, so a line's number is a stable identity.
// One line can hold several entries (a user turn with three tool results), so an
// entry's `seq` is `line * SEQ_LINE_STRIDE + index`. Callers treat it as an opaque
// increasing cursor: pass the last `seq` seen (or the response's `nextSeq`) as
// `afterSeq` to read what came after. `tail` reads the other way, from the end of the
// file (or from `beforeSeq`), for a reader that wants the newest entries first; that
// is `readTranscriptTail` below.
import { createHash } from "node:crypto";
import { constants, realpathSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { resolveClaudeConfigDir } from "./hook-adapters/claude-config-dir.js";
import { getAdapterTranscriptFormat } from "./hook-adapters/index.js";

export type TranscriptFormat = "claude-code" | "codex";
export type TranscriptRole = "user" | "assistant" | "tool";

export interface TranscriptEntry {
  seq: number;
  role: TranscriptRole;
  text: string;
  ts: string | null;
  /** Set when `text` was cut at MAX_ENTRY_CHARS. */
  truncated?: true;
}

export interface TranscriptQuery {
  /** Return only entries after this cursor; 0 reads from the start. */
  afterSeq: number;
  limit: number;
  /** Include tool calls and results in full instead of a one-line summary. */
  fullTools: boolean;
  /** Return the LAST `limit` entries (in file order) instead of reading forward
   * from `afterSeq`, which it cannot be combined with. */
  tail?: boolean;
  /** With `tail`, only entries before this cursor; absent reads from the end. */
  beforeSeq?: number;
}

export type TranscriptResult =
  | {
      ok: true;
      entries: TranscriptEntry[];
      nextSeq: number;
      more: boolean;
      /** Identity of the file read (a short hash of its path). A cursor is a line
       * number in ONE file; when the agent moves to a new transcript (a resume or
       * a compaction) this changes, and the caller should read again from 0. */
      file: string;
      /** Set on a `tail` answer only: whether earlier entries exist. An agent host
       * too old to know `tail` answers from the start without it. */
      older?: boolean;
    }
  | { ok: false; status: number; error: string };

/** What a session knows about where its CLI keeps the conversation. */
export interface TranscriptSource {
  format: TranscriptFormat;
  path: string;
  /** Directories the file must resolve inside. */
  roots: string[];
}

/**
 * The directory names Claude Code may file a session launched in `cwd` under, inside
 * `<config dir>/projects/`: the path with every non-alphanumeric character replaced by
 * `-` (`/home/u/.wt/x` is `-home-u--wt-x`), for the path as given and as resolved.
 * Claude shortens a name past 200 characters with a hash suffix that cannot be
 * reproduced here; such a cwd yields no name, so its transcript is not served rather
 * than the whole projects directory being opened up for it.
 */
export function claudeProjectDirNames(cwd: string): string[] {
  const names = new Set<string>([cwd]);
  try {
    names.add(realpathSync(cwd));
  } catch {
    // A cwd that no longer exists has only its literal name.
  }
  return [...names]
    .map((name) => name.replace(/[^a-zA-Z0-9]/g, "-"))
    .filter((encoded) => encoded.length <= 200);
}

/** Claude transcripts must stay within the launch/live cwd's own project roots. */
function claudeTranscriptRoots(configDirs: string[], cwds: string[]): string[] {
  return [
    ...new Set(
      configDirs.flatMap((configDir) =>
        cwds.flatMap((cwd) =>
          claudeProjectDirNames(cwd).map((name) => path.join(configDir, "projects", name)),
        ),
      ),
    ),
  ];
}

export function claudeTranscriptSource(
  file: string,
  ownConfigDir: string | undefined,
  cwds: string[],
): TranscriptSource | null {
  const configDirs = [resolveClaudeConfigDir()];
  if (ownConfigDir) configDirs.unshift(ownConfigDir);
  const roots = claudeTranscriptRoots(configDirs, cwds);
  return roots.length > 0 ? { format: "claude-code", path: file, roots } : null;
}

export function sessionTranscriptSource(
  command: string,
  codexPath: string | null,
  codexHome: string,
  claudePath: string | null,
  claudeConfigDir: string | undefined,
  cwds: string[],
): TranscriptSource | null {
  const format = getAdapterTranscriptFormat(command);
  if (format === "codex" && codexPath !== null) {
    return { format, path: codexPath, roots: [path.join(codexHome, "sessions")] };
  }
  return format === "claude-code" && claudePath !== null
    ? claudeTranscriptSource(claudePath, claudeConfigDir, cwds)
    : null;
}

/** The slice of a live session this needs, so tests need no PtyManager. */
export interface TranscriptSession {
  command: string;
  getTranscriptSource(): TranscriptSource | null;
  /** Why a session that DID report a transcript still has no readable source (as opposed
   * to not having reported one yet), or null. */
  transcriptSourceBlocker?(): string | null;
}

export const SEQ_LINE_STRIDE = 1000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;
/** Text bytes in one response. */
export const MAX_PAGE_BYTES = 256 * 1024;
/** Characters of one entry's text. */
export const MAX_ENTRY_CHARS = 16 * 1024;
/** A longer line is counted but not parsed (Claude writes whole API requests as lines). */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const TOOL_SUMMARY_CHARS = 200;

interface ParsedItem {
  role: TranscriptRole;
  text: string;
  ts: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whitespace collapsed and cut, for the one-line tool summaries. */
function oneLine(text: string, max = TOOL_SUMMARY_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** The text of a tool result's `content`, which is a string or a list of blocks. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return stringify(content);
  return content
    .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function parseClaudeLine(line: Record<string, unknown>, fullTools: boolean): ParsedItem[] {
  // A subagent's own messages and the harness's injected context are not the
  // conversation the parent had.
  if (line.isSidechain === true || line.isMeta === true) return [];
  const type = line.type;
  if (type !== "user" && type !== "assistant") return [];
  const message = line.message;
  if (!isRecord(message)) return [];
  const ts = typeof line.timestamp === "string" ? line.timestamp : null;
  const content = message.content;
  if (typeof content === "string") {
    return content.trim().length > 0 ? [{ role: type, text: content, ts }] : [];
  }
  if (!Array.isArray(content)) return [];

  const items: ParsedItem[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (block.text.trim().length > 0) items.push({ role: type, text: block.text, ts });
    } else if (block.type === "tool_use") {
      const name = typeof block.name === "string" ? block.name : "tool";
      const input = stringify(block.input);
      items.push({
        role: "tool",
        text: fullTools ? `${name} ${input}` : `${name} ${oneLine(input)}`,
        ts,
      });
    } else if (block.type === "tool_result") {
      const result = toolResultText(block.content);
      items.push({
        role: "tool",
        text: fullTools ? `result: ${result}` : `result: ${oneLine(result)}`,
        ts,
      });
    }
    // thinking, images and server-side blocks are not part of the readable conversation.
  }
  return items;
}

function parseCodexLine(line: Record<string, unknown>, fullTools: boolean): ParsedItem[] {
  const payload = line.payload;
  if (!isRecord(payload)) return [];
  const ts = typeof line.timestamp === "string" ? line.timestamp : null;
  // The conversation proper is the event_msg pair; the response_item messages
  // repeat it and add the developer/environment context.
  if (line.type === "event_msg") {
    if (payload.type === "user_message" && typeof payload.message === "string") {
      return payload.message.trim().length > 0 ? [{ role: "user", text: payload.message, ts }] : [];
    }
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      return payload.message.trim().length > 0
        ? [{ role: "assistant", text: payload.message, ts }]
        : [];
    }
    return [];
  }
  if (line.type === "response_item") {
    if (payload.type === "function_call") {
      const name = typeof payload.name === "string" ? payload.name : "tool";
      const args = stringify(payload.arguments);
      return [
        { role: "tool", text: fullTools ? `${name} ${args}` : `${name} ${oneLine(args)}`, ts },
      ];
    }
    if (payload.type === "function_call_output") {
      const out = stringify(payload.output);
      return [{ role: "tool", text: fullTools ? `result: ${out}` : `result: ${oneLine(out)}`, ts }];
    }
  }
  return [];
}

export function parseTranscriptLine(
  format: TranscriptFormat,
  line: unknown,
  fullTools: boolean,
): ParsedItem[] {
  if (!isRecord(line)) return [];
  return format === "claude-code"
    ? parseClaudeLine(line, fullTools)
    : parseCodexLine(line, fullTools);
}

function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_ENTRY_CHARS) return { text, truncated: false };
  // Do not cut a surrogate pair in half: a lone surrogate is not valid text.
  let cut = MAX_ENTRY_CHARS;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return {
    text: `${text.slice(0, cut)}… [truncated ${text.length - cut} chars]`,
    truncated: true,
  };
}

/** Whether `real` is a path strictly inside one of `roots` (both resolved). */
function insideRoots(real: string, roots: string[]): boolean {
  return roots.some((root) => {
    try {
      const relative = path.relative(realpathSync(root), real);
      return (
        relative.length > 0 &&
        relative !== ".." &&
        !relative.startsWith(".." + path.sep) &&
        !path.isAbsolute(relative)
      );
    } catch {
      return false;
    }
  });
}

/**
 * Opens `candidate` for reading only when it resolves to a regular file inside one
 * of `roots`. Returns the handle, or null when any check fails.
 *
 * The path is untrusted and the file can be swapped while we look at it, so nothing
 * is decided from a stat of the path BEFORE the open:
 *  1. resolve the real path and require it inside a real root (a path-only check, so
 *     nothing outside the roots is ever opened);
 *  2. open that resolved path with O_NOFOLLOW (a final component swapped for a
 *     symlink fails) and O_NONBLOCK (a FIFO swapped in cannot block the open);
 *  3. fstat the descriptor: it must be a regular file;
 *  4. resolve the path AGAIN and require it still inside the roots and still the
 *     same file (device and inode) as the descriptor we hold, so a swapped directory
 *     component cannot have pointed the open elsewhere.
 */
export async function openInsideRoots(
  candidate: string,
  roots: string[],
): Promise<FileHandle | null> {
  if (typeof candidate !== "string" || candidate.length === 0) return null;
  let handle: FileHandle | null = null;
  try {
    const real = realpathSync(candidate);
    if (!insideRoots(real, roots)) return null;
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const held = await handle.stat();
    if (!held.isFile()) {
      await handle.close();
      return null;
    }
    const again = realpathSync(candidate);
    const current = statSync(again);
    if (!insideRoots(again, roots) || current.dev !== held.dev || current.ino !== held.ino) {
      await handle.close();
      return null;
    }
    return handle;
  } catch {
    await handle?.close().catch(() => undefined);
    return null;
  }
}

/** The `file` of a page: a short hash of the path. */
function transcriptFileId(file: string): string {
  return createHash("sha256").update(file).digest("hex").slice(0, 8);
}

/** Reads one page of a transcript file. */
export async function readTranscriptFile(
  source: TranscriptSource,
  query: TranscriptQuery,
): Promise<TranscriptResult> {
  const handle = await openInsideRoots(source.path, source.roots);
  if (handle === null) {
    return { ok: false, status: 404, error: "the transcript file is not readable" };
  }
  const limit = Math.min(Math.max(1, Math.trunc(query.limit)), MAX_LIMIT);
  if (query.tail) return readTranscriptTail(handle, source, query, limit);
  const afterSeq = Math.max(0, Math.trunc(query.afterSeq));
  const entries: TranscriptEntry[] = [];
  let pageBytes = 0;
  let lineNo = 0;
  let more = false;

  // Returns true to stop reading.
  const handleLine = (n: number, line: Buffer | null): boolean => {
    // Every entry of this line is at or before the cursor: skip without parsing.
    if (n * SEQ_LINE_STRIDE + (SEQ_LINE_STRIDE - 1) <= afterSeq) return false;
    if (line === null) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString("utf8"));
    } catch {
      return false;
    }
    const items = parseTranscriptLine(source.format, parsed, query.fullTools).slice(
      0,
      SEQ_LINE_STRIDE - 1,
    );
    for (let i = 0; i < items.length; i++) {
      const seq = n * SEQ_LINE_STRIDE + i;
      if (seq <= afterSeq) continue;
      const item = items[i]!;
      const capped = capText(item.text);
      const size = Buffer.byteLength(capped.text);
      if (entries.length >= limit || (entries.length > 0 && pageBytes + size > MAX_PAGE_BYTES)) {
        more = true;
        return true;
      }
      const entry: TranscriptEntry = { seq, role: item.role, text: capped.text, ts: item.ts };
      if (capped.truncated) entry.truncated = true;
      entries.push(entry);
      pageBytes += size;
    }
    return false;
  };

  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let position = 0;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let oversized = false;
    let stop = false;
    while (!stop) {
      const { bytesRead: read } = await handle.read(chunk, 0, READ_CHUNK_BYTES, position);
      if (read === 0) break;
      position += read;
      const view = chunk.subarray(0, read);
      let start = 0;
      while (start < read) {
        const newline = view.indexOf(0x0a, start);
        if (newline === -1) {
          // An unterminated tail: a line still being written, or a line to be
          // completed by the next chunk. Copy it, the chunk is reused.
          if (!oversized) {
            pending.push(Buffer.from(view.subarray(start)));
            pendingBytes += read - start;
            if (pendingBytes > MAX_LINE_BYTES) {
              oversized = true;
              pending = [];
              pendingBytes = 0;
            }
          }
          break;
        }
        const piece = view.subarray(start, newline);
        let line: Buffer | null = null;
        if (!oversized) {
          line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
          if (line.length > MAX_LINE_BYTES) line = null;
        }
        pending = [];
        pendingBytes = 0;
        oversized = false;
        lineNo++;
        if (handleLine(lineNo, line)) {
          stop = true;
          break;
        }
        start = newline + 1;
      }
    }
  } catch {
    return { ok: false, status: 404, error: "the transcript file is not readable" };
  } finally {
    await handle.close().catch(() => undefined);
  }

  const last = entries.length > 0 ? entries[entries.length - 1]!.seq : afterSeq;
  // Stopped on a cap: resume right after the last entry returned. Reached the
  // end: skip past every complete line, so lines that held no entries are not
  // scanned again (a line still being written is not complete and not counted).
  const nextSeq = more ? last : Math.max(last, lineNo * SEQ_LINE_STRIDE + (SEQ_LINE_STRIDE - 1));
  return {
    ok: true,
    entries,
    nextSeq: Math.max(nextSeq, afterSeq),
    more,
    file: transcriptFileId(source.path),
  };
}

// Issue #4383 — the newest page of a transcript, or the one before a cursor.
//
// A cursor is a line NUMBER, so the lines before the page still have to be counted.
// Counting is one pass over the bytes that only looks for newlines; nothing is
// parsed until the second pass, which walks backwards from the end of the range and
// stops once the page is full. Memory is one chunk, one line (at most
// MAX_LINE_BYTES) and the page itself, whatever the size of the file.

/** How many complete lines there are, up to `maxLine`, and the offset of the last
 * one's newline. A line still being written has no newline and is not counted. */
async function countLines(
  handle: FileHandle,
  chunk: Buffer,
  maxLine: number,
): Promise<{ lines: number; end: number }> {
  let lines = 0;
  let end = 0;
  let position = 0;
  while (lines < maxLine) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
    if (bytesRead === 0) break;
    const view = chunk.subarray(0, bytesRead);
    let at = view.indexOf(0x0a);
    while (at !== -1 && lines < maxLine) {
      lines++;
      end = position + at;
      at = view.indexOf(0x0a, at + 1);
    }
    position += bytesRead;
  }
  return { lines, end };
}

async function readExactly(
  handle: FileHandle,
  chunk: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(chunk, done, length - done, position + done);
    if (bytesRead === 0) throw new Error("the transcript shrank while it was being read");
    done += bytesRead;
  }
}

/** Reads the `tail` page from an already opened transcript, and closes it. */
async function readTranscriptTail(
  handle: FileHandle,
  source: TranscriptSource,
  query: TranscriptQuery,
  limit: number,
): Promise<TranscriptResult> {
  const beforeSeq =
    query.beforeSeq === undefined ? undefined : Math.max(0, Math.trunc(query.beforeSeq));
  // The last line that can hold an entry before the cursor.
  const maxLine =
    beforeSeq === undefined ? Infinity : Math.floor(Math.max(0, beforeSeq - 1) / SEQ_LINE_STRIDE);
  // Newest first while collecting.
  const entries: TranscriptEntry[] = [];
  let pageBytes = 0;
  let older = false;
  let lines: number;

  // Returns true to stop reading.
  const handleLine = (n: number, line: Buffer): boolean => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString("utf8"));
    } catch {
      return false;
    }
    const items = parseTranscriptLine(source.format, parsed, query.fullTools).slice(
      0,
      SEQ_LINE_STRIDE - 1,
    );
    for (let i = items.length - 1; i >= 0; i--) {
      const seq = n * SEQ_LINE_STRIDE + i;
      if (beforeSeq !== undefined && seq >= beforeSeq) continue;
      const item = items[i]!;
      const capped = capText(item.text);
      const size = Buffer.byteLength(capped.text);
      if (entries.length >= limit || (entries.length > 0 && pageBytes + size > MAX_PAGE_BYTES)) {
        older = true;
        return true;
      }
      const entry: TranscriptEntry = { seq, role: item.role, text: capped.text, ts: item.ts };
      if (capped.truncated) entry.truncated = true;
      entries.push(entry);
      pageBytes += size;
    }
    return false;
  };

  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const counted = await countLines(handle, chunk, maxLine);
    lines = counted.lines;
    let lineNo = lines;
    // The bytes before `position` are still unread.
    let position = counted.end;
    // The later pieces of the line being assembled, last piece first.
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let oversized = false;
    // `piece` is the start of line `lineNo`.
    const finishLine = (piece: Buffer): boolean => {
      let stop = false;
      if (!oversized && pendingBytes + piece.length <= MAX_LINE_BYTES) {
        const line = pending.length > 0 ? Buffer.concat([piece, ...pending.reverse()]) : piece;
        stop = handleLine(lineNo, line);
      }
      pending = [];
      pendingBytes = 0;
      oversized = false;
      lineNo--;
      return stop;
    };
    let stop = false;
    while (!stop && position > 0) {
      const length = Math.min(chunk.length, position);
      position -= length;
      await readExactly(handle, chunk, length, position);
      let end = length;
      while (!stop && end > 0) {
        const newline = chunk.lastIndexOf(0x0a, end - 1);
        if (newline === -1) break;
        stop = finishLine(chunk.subarray(newline + 1, end));
        end = newline;
      }
      // What is left starts in an earlier chunk. Copy it, the chunk is reused.
      if (!stop && end > 0 && !oversized) {
        pending.push(Buffer.from(chunk.subarray(0, end)));
        pendingBytes += end;
        if (pendingBytes > MAX_LINE_BYTES) {
          oversized = true;
          pending = [];
          pendingBytes = 0;
        }
      }
    }
    // The first line of the file has no newline before it.
    if (!stop && lineNo > 0) finishLine(chunk.subarray(0, 0));
  } catch {
    return { ok: false, status: 404, error: "the transcript file is not readable" };
  } finally {
    await handle.close().catch(() => undefined);
  }

  entries.reverse();
  // Read to the end: continue forward after every complete line, as a forward read
  // does. Stopped at a cursor: continue after the last entry returned.
  const nextSeq =
    beforeSeq === undefined
      ? lines * SEQ_LINE_STRIDE + (SEQ_LINE_STRIDE - 1)
      : (entries.at(-1)?.seq ?? Math.max(0, beforeSeq - 1));
  return {
    ok: true,
    entries,
    nextSeq,
    more: beforeSeq !== undefined,
    file: transcriptFileId(source.path),
    older,
  };
}

/** Resolves a live session to its transcript and reads one page. */
export async function readSessionTranscript(
  session: TranscriptSession | undefined,
  query: TranscriptQuery,
): Promise<TranscriptResult> {
  if (!session) return { ok: false, status: 404, error: "the session is not running" };
  const format = getAdapterTranscriptFormat(session.command);
  if (format === null) {
    return {
      ok: false,
      status: 501,
      error: "this agent CLI does not expose a readable transcript (not-supported)",
    };
  }
  const source = session.getTranscriptSource();
  // The format that parses the file is the one the session's own CLI writes, never
  // one a hook message implied.
  if (source !== null && source.format !== format) {
    return { ok: false, status: 409, error: "the reported transcript does not match this agent" };
  }
  if (source === null) {
    const blocker = session.transcriptSourceBlocker?.() ?? null;
    if (blocker !== null) return { ok: false, status: 501, error: blocker };
    return {
      ok: false,
      status: 409,
      error:
        "the session has not reported its transcript yet; it appears after the agent's first hook",
    };
  }
  return readTranscriptFile(source, query);
}
