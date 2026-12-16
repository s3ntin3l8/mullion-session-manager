// A pull request's earlier reviews and comments, read by Mullion and inlined in
// the prompt of a reviewer that starts in a new session. Only text from trusted
// authors (task-trust.ts) is passed on, and the reviewer is told not to fetch
// comments itself.

import { desc, eq, lt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { reviewSentHistory } from "../db/schema.js";
import { resolveGitHubToken } from "./github-integration.js";
import { githubGraphQL } from "./github-graphql.js";
import { fetchPullRequestReviewThreads } from "./github-review-threads.js";
import { getStoredSettings } from "./settings.js";
import { resolveTrustedPrLogins } from "./task-trust.js";
import { isTrustedPrAuthor, type PrAuthor } from "./trusted-author.js";

/** Characters of one entry's text, and of all entries together. */
export const MAX_HISTORY_ENTRY_CHARS = 2_000;
export const MAX_HISTORY_CHARS = 20_000;
/** Characters of one review thread's comments together. */
const MAX_THREAD_CHARS = 6_000;
/** Pages of 100 read for reviews and for conversation comments, each. */
const MAX_PAGES = 10;
/** In-memory copies. An eviction of this map must still replay from the table. */
const MAX_CACHED = 100;
/**
 * Persisted blocks. Larger than the memory map so a key the map has dropped
 * is still replayed, and bounded so the table cannot grow without limit.
 */
export const MAX_STORED_REVIEW_HISTORY = 1_000;

/** Said when nothing could be read. */
export const HISTORY_UNAVAILABLE =
  "[Mullion: the earlier reviews and comments could not be read. Do not fetch them yourself. " +
  "Review the range without them, and say in your review that earlier findings were not checked.]";

interface Entry {
  at: string;
  text: string;
}

interface Node extends PrAuthorNode {
  body: string;
  createdAt: string;
  state?: string;
}

interface PrAuthorNode {
  author: { login: string; __typename?: string } | null;
  authorAssociation?: string;
}

interface Connection {
  pageInfo?: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: Node[];
}

const toAuthor = (n: PrAuthorNode): PrAuthor => ({
  author: n.author?.login ?? null,
  authorType: n.author?.__typename,
  authorAssociation: n.authorAssociation,
});

/** Newest page first, so a cap drops the oldest. */
async function readConnection(
  token: string,
  owner: string,
  repo: string,
  number: number,
  field: "reviews" | "comments",
): Promise<{ nodes: Node[]; complete: boolean }> {
  const state = field === "reviews" ? "state" : "";
  const query = `query($owner: String!, $repo: String!, $number: Int!, $before: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        ${field}(last: 100, before: $before) {
          pageInfo { hasPreviousPage startCursor }
          nodes { author { login __typename } authorAssociation body createdAt ${state} }
        }
      }
    }
  }`;
  const nodes: Node[] = [];
  let before: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data: { repository: { pullRequest: Record<string, Connection> | null } | null } =
      await githubGraphQL(token, query, { owner, repo, number, before });
    const connection: Connection | undefined = data.repository?.pullRequest?.[field];
    if (!connection) throw new Error(`no ${field} in GitHub's answer`);
    nodes.push(...connection.nodes);
    if (!connection.pageInfo?.hasPreviousPage) return { nodes, complete: true };
    before = connection.pageInfo.startCursor;
  }
  return { nodes, complete: false };
}

/** The thread's opening comment and its newest replies, within the bound. */
function joinThread(comments: string[]): string {
  const [first, ...replies] = comments;
  const newest: string[] = [];
  let size = first.length;
  for (let i = replies.length - 1; i >= 0; i--) {
    size += replies[i].length;
    if (size > MAX_THREAD_CHARS) break;
    newest.unshift(replies[i]);
  }
  const left = replies.length - newest.length;
  const gap = left > 0 ? [`[Mullion: ${left} earlier replies left out]`] : [];
  return [first, ...gap, ...newest].join("\n  ");
}

function clip(body: string): string {
  const text = body.trim();
  const cut =
    text.length > MAX_HISTORY_ENTRY_CHARS ? `${text.slice(0, MAX_HISTORY_ENTRY_CHARS)}…` : text;
  return cut.replace(/\n/g, "\n  ");
}

async function read(
  app: FastifyInstance,
  owner: string,
  repo: string,
  number: number,
): Promise<string> {
  const token = await resolveGitHubToken(app, { owner, repo }, "write");
  if (!token) return HISTORY_UNAVAILABLE;
  const reviews = await readConnection(token, owner, repo, number, "reviews");
  const comments = await readConnection(token, owner, repo, number, "comments");
  const threads = await fetchPullRequestReviewThreads(token, owner, repo, number);
  const trustedLogins = await resolveTrustedPrLogins(app);

  let omitted = 0;
  let omittedBots = 0;
  const trusted = (author: PrAuthor): boolean => {
    if (isTrustedPrAuthor(author, trustedLogins)) return true;
    omitted++;
    if (author.authorType === "Bot") omittedBots++;
    return false;
  };
  const entries: Entry[] = [];
  for (const r of reviews.nodes) {
    if (r.state === "PENDING" || !r.body.trim() || !trusted(toAuthor(r))) continue;
    const who = r.author?.login ?? "unknown";
    entries.push({ at: r.createdAt, text: `Review (${r.state}) by ${who}:\n  ${clip(r.body)}` });
  }
  for (const c of comments.nodes) {
    if (!trusted(toAuthor(c))) continue;
    const who = c.author?.login ?? "unknown";
    entries.push({ at: c.createdAt, text: `Comment by ${who}:\n  ${clip(c.body)}` });
  }
  for (const thread of threads.threads) {
    const heard = thread.comments.filter((c) => trusted(c));
    if (heard.length === 0) continue;
    const { path, line } = heard[0];
    const where = path ? `${path}${line ? `:${line}` : ""}` : "(general)";
    const state = thread.isResolved ? "resolved" : "unresolved";
    const replies = joinThread(heard.map((c) => `${c.author ?? "unknown"}: ${clip(c.body)}`));
    entries.push({
      at: heard[heard.length - 1].createdAt,
      text: `Review thread on ${where} (${state}):\n  ${replies}`,
    });
  }

  // Keep the newest entries that fit, then show them oldest first.
  entries.sort((a, b) => b.at.localeCompare(a.at));
  const kept: Entry[] = [];
  let size = 0;
  for (const entry of entries) {
    const text = entry.text.slice(0, MAX_HISTORY_CHARS);
    if (size + text.length > MAX_HISTORY_CHARS) break;
    size += text.length;
    kept.push({ at: entry.at, text });
  }
  kept.reverse();

  const complete = reviews.complete && comments.complete && !threads.truncated;
  const notes: string[] = [];
  if (!complete) {
    notes.push(
      "this history is INCOMPLETE, the pull request has more than could be read; say so in your review",
    );
  }
  if (entries.length > kept.length) {
    notes.push(`${entries.length - kept.length} older entries left out to keep this short`);
  }
  if (omitted > 0) notes.push(`${omitted} from unverified authors omitted`);
  if (omittedBots > 0 && getStoredSettings(app.db).reviewRelay.reviewerBotLogin === "") {
    notes.push(
      "no review bot login is configured, so earlier bot reviews may be among those omitted",
    );
  }
  const body = kept.length
    ? kept.map((e) => e.text).join("\n\n")
    : "No earlier reviews or comments from trusted authors were found.";
  const footer = notes.length ? `\n[Mullion: ${notes.join("; ")}.]` : "";
  return `--- Earlier reviews and comments ---\n${body}${footer}\n--- End of history ---`;
}

// Hermes compares a request's body with the one first sent under the same
// idempotency key, so a repeat must carry what was sent the first time, an
// incomplete or unavailable history included. The map is the hot path. The
// table is what a restart or an eviction still reads. Both callers
// (hermes-review.ts, hermes-task-review.ts) go through `loadReviewHistory`.
const sent = new Map<string, string>();

export function resetReviewHistoryCache(): void {
  sent.clear();
}

function historyDb(app: FastifyInstance): FastifyInstance["db"] | null {
  if (!("db" in app) || app.db == null) return null;
  return app.db;
}

function cacheSent(key: string, text: string): void {
  if (sent.size >= MAX_CACHED) {
    const oldest = sent.keys().next().value;
    if (oldest !== undefined) sent.delete(oldest);
  }
  sent.set(key, text);
}

/** The block stored for `key`, if the table has it. Never throws. */
function readStored(app: FastifyInstance, key: string): string | undefined {
  const db = historyDb(app);
  if (!db) return undefined;
  try {
    const [row] = db
      .select({ history: reviewSentHistory.history })
      .from(reviewSentHistory)
      .where(eq(reviewSentHistory.idempotencyKey, key))
      .all();
    return row?.history;
  } catch (err) {
    app.log.warn({ err, key }, "sent review history could not be read");
    return undefined;
  }
}

/** Records the block the first time `key` is sent, and drops rows past the cap. */
function writeStored(app: FastifyInstance, key: string, text: string): void {
  const db = historyDb(app);
  if (!db) return;
  try {
    db.transaction((tx) => {
      const inserted = tx
        .insert(reviewSentHistory)
        .values({ idempotencyKey: key, history: text })
        .onConflictDoNothing({ target: reviewSentHistory.idempotencyKey })
        .run();
      if (inserted.changes === 0) return;
      const [cutoff] = tx
        .select({ id: reviewSentHistory.id })
        .from(reviewSentHistory)
        .orderBy(desc(reviewSentHistory.id))
        .offset(MAX_STORED_REVIEW_HISTORY - 1)
        .limit(1)
        .all();
      if (cutoff === undefined) return;
      tx.delete(reviewSentHistory).where(lt(reviewSentHistory.id, cutoff.id)).run();
    });
  } catch (err) {
    app.log.warn({ err, key }, "sent review history could not be stored");
  }
}

/**
 * The history block for a prompt. Never throws: a failed read says so in the
 * prompt. `key` is the dispatch's idempotency key. A repeat of `key` returns
 * the block first sent for it, including after the in-memory map was cleared.
 */
export async function loadReviewHistory(
  app: FastifyInstance,
  owner: string,
  repo: string,
  number: number,
  key: string,
): Promise<string> {
  const cached = sent.get(key);
  if (cached !== undefined) return cached;
  const stored = readStored(app, key);
  if (stored !== undefined) {
    cacheSent(key, stored);
    return stored;
  }
  let text = HISTORY_UNAVAILABLE;
  try {
    text = await read(app, owner, repo, number);
  } catch (err) {
    app.log.warn({ err, owner, repo, prNumber: number }, "review history could not be read");
  }
  cacheSent(key, text);
  writeStored(app, key, text);
  return text;
}
