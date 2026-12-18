// Agent-authored HTML a session shows in a dashboard pane (`show_html`).
//
// Items live on the PRIMARY, next to the session's other per-session files:
// `<sessionsDir>/<sessionId>.show-html/<n>.json` (metadata) and `<n>.html`
// (the body). A remote-host session's items are stored here too, because the
// op reaches the primary over the control relay. Metadata and body are split
// so a listing never reads a 512 KiB body.
//
// The body is DATA, never a document this server serves: every reader returns
// it inside a JSON string, and the pane renders it in a fully sandboxed
// `<iframe srcDoc>` (see frontend/src/HtmlItemPane.tsx).
//
// Not covered by session-files-cleanup.ts's orphan sweep, on purpose: that
// sweep treats a session id the primary has no local scope for as dead, which
// is every remote-host session. Removal is explicit instead
// (`removeSessionHtmlItems`, from terminate and from killSession).
import fsPromises from "node:fs/promises";
import path from "node:path";
import type { HtmlItem, HtmlItemMeta, HtmlItemsSummary } from "../shared/types.js";

export type { HtmlItem, HtmlItemMeta, HtmlItemsSummary };

/** Largest accepted body, in bytes of UTF-8. */
export const HTML_ITEM_MAX_BYTES = 512 * 1024;
/** Longest accepted title, in characters. */
export const HTML_ITEM_TITLE_MAX = 120;
/** Items kept per session; the oldest are removed past this. */
export const HTML_ITEMS_KEPT = 10;

const ITEM_ID_RE = /^[1-9]\d{0,9}$/;
const SESSION_ID_RE = /^[1-9]\d{0,14}$/;
const DIR_SUFFIX = ".show-html";

export class HtmlItemError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function isHtmlItemId(value: string): boolean {
  return ITEM_ID_RE.test(value);
}

/** `<sessionsDir>/<id>.show-html`, or null for an id that is not a plain integer. */
export function htmlItemsDir(sessionsDir: string, sessionId: string): string | null {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  return containedPath(sessionsDir, `${sessionId}${DIR_SUFFIX}`);
}

/** `<base>/<name>` resolved, or null unless it stays strictly inside `base`.
 * The explicit containment check is the path-traversal guard for every file
 * this module touches; the id regexes alone are not relied on. */
function containedPath(base: string, name: string): string | null {
  const root = path.resolve(base);
  const full = path.resolve(root, name);
  return full.startsWith(root + path.sep) ? full : null;
}

function itemFile(dir: string, id: number | string, ext: "json" | "html"): string {
  const full = containedPath(dir, `${id}.${ext}`);
  if (full === null) throw new HtmlItemError(400, "invalid item id");
  return full;
}

// One writer per session at a time, so two concurrent `show_html` calls never
// pick the same id.
const writers = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (writers.get(key) ?? Promise.resolve()).then(run, run);
  const tail = next.catch(() => undefined);
  writers.set(key, tail);
  void tail.then(() => {
    if (writers.get(key) === tail) writers.delete(key);
  });
  return next;
}

async function listIds(dir: string): Promise<number[]> {
  let names: string[];
  try {
    names = await fsPromises.readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json") && ITEM_ID_RE.test(n.slice(0, -5)))
    .map((n) => Number(n.slice(0, -5)))
    .sort((a, b) => a - b);
}

async function readMeta(dir: string, id: number): Promise<HtmlItemMeta | null> {
  try {
    const parsed = JSON.parse(
      await fsPromises.readFile(itemFile(dir, id, "json"), "utf8"),
    ) as Partial<HtmlItemMeta> | null;
    if (
      !parsed ||
      typeof parsed.title !== "string" ||
      typeof parsed.createdAt !== "number" ||
      typeof parsed.bytes !== "number"
    ) {
      return null;
    }
    return { id, title: parsed.title, createdAt: parsed.createdAt, bytes: parsed.bytes };
  } catch {
    return null;
  }
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fsPromises.writeFile(tmp, content, { mode: 0o600 });
    await fsPromises.rename(tmp, file);
  } catch (err) {
    await fsPromises.rm(tmp, { force: true });
    throw err;
  }
}

/** Validates and stores one item for `sessionId`, then prunes to the latest
 * {@link HTML_ITEMS_KEPT}. Throws {@link HtmlItemError} (400 / 413). */
export async function addHtmlItem(
  sessionsDir: string,
  sessionId: string,
  input: { title: unknown; html: unknown },
): Promise<HtmlItemMeta> {
  const dir = htmlItemsDir(sessionsDir, sessionId);
  if (dir === null) throw new HtmlItemError(400, "invalid session id");
  if (typeof input.title !== "string" || input.title.trim() === "") {
    throw new HtmlItemError(400, "'title' must be a non-empty string");
  }
  if (typeof input.html !== "string" || input.html === "") {
    throw new HtmlItemError(400, "'html' must be a non-empty string");
  }
  const bytes = Buffer.byteLength(input.html, "utf8");
  if (bytes > HTML_ITEM_MAX_BYTES) {
    throw new HtmlItemError(
      413,
      `'html' is ${bytes} bytes; the limit is ${HTML_ITEM_MAX_BYTES} bytes (512 KiB)`,
    );
  }
  const title = input.title.trim().slice(0, HTML_ITEM_TITLE_MAX);
  const html = input.html;
  return serialized(sessionId, async () => {
    await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    const ids = await listIds(dir);
    const id = (ids.at(-1) ?? 0) + 1;
    const meta: HtmlItemMeta = { id, title, createdAt: Date.now(), bytes };
    // Body first: a listing that sees the metadata can always read the body.
    await writeAtomic(itemFile(dir, id, "html"), html);
    await writeAtomic(itemFile(dir, id, "json"), JSON.stringify(meta));
    const all = [...ids, id];
    for (const old of all.slice(0, Math.max(0, all.length - HTML_ITEMS_KEPT))) {
      await fsPromises.rm(itemFile(dir, old, "json"), { force: true });
      await fsPromises.rm(itemFile(dir, old, "html"), { force: true });
    }
    return meta;
  });
}

/** The session's items, newest first, without bodies. */
export async function listHtmlItems(
  sessionsDir: string,
  sessionId: string,
): Promise<HtmlItemMeta[]> {
  const dir = htmlItemsDir(sessionsDir, sessionId);
  if (dir === null) return [];
  const metas: HtmlItemMeta[] = [];
  for (const id of (await listIds(dir)).reverse()) {
    const meta = await readMeta(dir, id);
    if (meta) metas.push(meta);
  }
  return metas;
}

/** One item with its body, or null when it does not exist (never stored,
 * pruned, or removed with its session). */
export async function getHtmlItem(
  sessionsDir: string,
  sessionId: string,
  itemId: string,
): Promise<HtmlItem | null> {
  const dir = htmlItemsDir(sessionsDir, sessionId);
  if (dir === null || !isHtmlItemId(itemId)) return null;
  const meta = await readMeta(dir, Number(itemId));
  if (!meta) return null;
  try {
    const html = await fsPromises.readFile(itemFile(dir, meta.id, "html"), "utf8");
    return { ...meta, html };
  } catch {
    return null;
  }
}

/** One row per session that has items: what the dashboard polls to show that a
 * session has something new. */
export async function summarizeHtmlItems(sessionsDir: string): Promise<HtmlItemsSummary[]> {
  let names: string[];
  try {
    names = await fsPromises.readdir(sessionsDir);
  } catch {
    return [];
  }
  const out: HtmlItemsSummary[] = [];
  for (const name of names) {
    if (!name.endsWith(DIR_SUFFIX)) continue;
    const sessionId = name.slice(0, -DIR_SUFFIX.length);
    if (!SESSION_ID_RE.test(sessionId)) continue;
    const items = await listHtmlItems(sessionsDir, sessionId);
    const latest = items[0];
    if (!latest) continue;
    out.push({
      sessionId: Number(sessionId),
      count: items.length,
      latestId: latest.id,
      latestTitle: latest.title,
      latestAt: latest.createdAt,
    });
  }
  return out;
}

/** Removes every item of `sessionId`. Never throws. */
export async function removeSessionHtmlItems(
  sessionsDir: string,
  sessionId: string,
): Promise<void> {
  const dir = htmlItemsDir(sessionsDir, sessionId);
  if (dir === null) return;
  await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
