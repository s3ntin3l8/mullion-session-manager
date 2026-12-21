// Issue #2270 — delivery of a message one session sends to another; #3969 — durable.
//
// `sessions.message` does not type into the target at once. The target may be mid-turn
// (typed text would land in its input box while it works) or on a permission dialog
// (typed text would answer it), so the text is QUEUED and delivered only when the target
// is idle, then framed with its source. The queue lives in the `session_messages` table,
// so it survives a restart: a queued message is delivered afterwards, subject to the same
// TTL and the same `check`. A message is marked `delivering` BEFORE it is typed; a row
// still `delivering` at startup (a crash mid-delivery) is refused and never typed again.
//
// The queue knows nothing about sessions or PTYs. Two callbacks, supplied by the control
// socket, do the work: `check` says whether the target can take text right now, `deliver`
// types it. That keeps the policy here and the terminal handling where it already lives.
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { getDb } from "../db/client.js";
import { sessionMessages } from "../db/schema.js";
import { sanitizePromptText } from "./hook-adapters/shared.js";

export type MessageStatus =
  "queued" | "delivering" | "delivered" | "expired" | "refused" | "cancelled";
export type MessageSource = "agent" | "human" | "system";

export interface QueuedMessage {
  id: string;
  source: MessageSource;
  /** The sending session; null for a human or system message with no session behind it. */
  fromSessionId: number | null;
  /** Who it is from, for the provenance line (the sender's project name). */
  fromLabel: string;
  targetSessionId: number;
  /** The text as sent (before provenance framing). */
  text: string;
  status: MessageStatus;
  /** Why it was refused or expired. */
  reason?: string;
  createdAt: number;
  expiresAt: number;
  finishedAt?: number;
  /** Not attempted before this time; the TTL counts from it. */
  notBefore?: number;
}

/** What `check` reports about the target: deliver now, try again later, or give up. */
export type TargetReadiness =
  { state: "ready" } | { state: "wait" } | { state: "refuse"; reason: string };

export type DeliverOutcome =
  { ok: true } | { ok: false; reason: string; retry?: boolean; cancelled?: boolean };

export interface MessageQueueDeps {
  db: ReturnType<typeof getDb>;
  check: (message: QueuedMessage) => Promise<TargetReadiness>;
  deliver: (message: QueuedMessage) => Promise<DeliverOutcome>;
  /** Called whenever a message reaches a final status (audit, wakes waiters). */
  onChange?: (message: QueuedMessage) => void;
  /** Called synchronously when a failed delivery put a message back in line, before any
   * later tick can claim it again (a chance to edit its text first). */
  onRetry?: (message: QueuedMessage) => void;
  /** Called when a background tick fails (a database error); never rethrown. */
  onError?: (err: unknown) => void;
  now?: () => number;
  tickMs?: number;
}

/** Most messages that may wait for one target, per source. */
export const MAX_QUEUED_PER_TARGET = 8;
export const DEFAULT_MESSAGE_TTL_MS = 10 * 60_000;
export const MAX_MESSAGE_TTL_MS = 60 * 60_000;
/** Human and system messages (a timed follow-up, a queued prompt) may wait longer. */
export const MAX_LONG_MESSAGE_TTL_MS = 7 * 24 * 60 * 60_000;
const MESSAGE_TICK_MS = 2_000;
/** Finished messages stay readable (status lookups) this long, and at most this many. */
const FINISHED_RETAIN_MS = 60 * 60_000;
const FINISHED_RETAIN_MAX = 500;
const OPEN_STATUSES: MessageStatus[] = ["queued", "delivering"];

type Row = typeof sessionMessages.$inferSelect;

function toMessage(row: Row): QueuedMessage {
  return {
    id: row.id,
    source: row.source as MessageSource,
    fromSessionId: row.fromSessionId,
    fromLabel: row.fromLabel ?? "",
    targetSessionId: row.targetSessionId,
    text: row.text,
    status: row.status as MessageStatus,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    ...(row.finishedAt !== null ? { finishedAt: row.finishedAt } : {}),
    ...(row.notBefore !== null ? { notBefore: row.notBefore } : {}),
  };
}

export class SessionMessageQueue {
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly db: ReturnType<typeof getDb>;

  constructor(private readonly deps: MessageQueueDeps) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.tickMs = deps.tickMs ?? MESSAGE_TICK_MS;
    // A message that was being typed when the process died may or may not have reached
    // the terminal. Typing it again could double it, so it is final.
    const orphans = this.db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.status, "delivering"))
      .all();
    for (const row of orphans) {
      this.finish(
        toMessage(row),
        "refused",
        "the server restarted while this message was being delivered; it was not typed again",
        "delivering",
      );
    }
    if (this.hasQueued()) this.arm();
  }

  /** Queues a message. Returns null when the target already has the maximum waiting
   * from this source. */
  enqueue(input: {
    source?: MessageSource;
    fromSessionId?: number | null;
    fromLabel?: string;
    targetSessionId: number;
    text: string;
    ttlMs: number;
    notBefore?: number;
  }): QueuedMessage | null {
    const source = input.source ?? "agent";
    const waiting = this.db
      .select({ n: sql<number>`count(*)` })
      .from(sessionMessages)
      .where(
        and(
          eq(sessionMessages.status, "queued"),
          eq(sessionMessages.targetSessionId, input.targetSessionId),
          eq(sessionMessages.source, source),
        ),
      )
      .get();
    if ((waiting?.n ?? 0) >= MAX_QUEUED_PER_TARGET) return null;
    const createdAt = this.now();
    const maxTtl = source === "agent" ? MAX_MESSAGE_TTL_MS : MAX_LONG_MESSAGE_TTL_MS;
    const notBefore =
      input.notBefore !== undefined && input.notBefore > createdAt ? input.notBefore : undefined;
    const row: Row = {
      id: randomUUID(),
      source,
      fromSessionId: input.fromSessionId ?? null,
      fromLabel: input.fromLabel ?? null,
      targetSessionId: input.targetSessionId,
      text: input.text,
      status: "queued",
      reason: null,
      createdAt,
      expiresAt: (notBefore ?? createdAt) + Math.min(Math.max(input.ttlMs, 1_000), maxTtl),
      finishedAt: null,
      notBefore: notBefore ?? null,
    };
    this.db.insert(sessionMessages).values(row).run();
    this.arm();
    // Try straight away: an idle target should not wait a whole tick.
    this.tickInBackground();
    return toMessage(row);
  }

  get(id: string): QueuedMessage | undefined {
    const row = this.db.select().from(sessionMessages).where(eq(sessionMessages.id, id)).get();
    return row ? toMessage(row) : undefined;
  }

  /** Every message for a target still on record, oldest first: the waiting ones and the
   * finished ones not yet pruned (any source). */
  listFor(targetSessionId: number): QueuedMessage[] {
    return this.db
      .select()
      .from(sessionMessages)
      .where(eq(sessionMessages.targetSessionId, targetSessionId))
      .orderBy(asc(sessionMessages.createdAt), asc(sql`rowid`))
      .all()
      .map(toMessage);
  }

  queuedFor(targetSessionId: number): QueuedMessage[] {
    return this.db
      .select()
      .from(sessionMessages)
      .where(
        and(
          eq(sessionMessages.status, "queued"),
          eq(sessionMessages.targetSessionId, targetSessionId),
        ),
      )
      .orderBy(asc(sessionMessages.createdAt), asc(sql`rowid`))
      .all()
      .map(toMessage);
  }

  /** Cancels a message that has not started delivering. Returns it, or undefined when
   * it is unknown or no longer `queued`. */
  cancel(id: string): QueuedMessage | undefined {
    const message = this.get(id);
    if (!message) return undefined;
    return this.finish(message, "cancelled");
  }

  /** Replaces the text of a message that is still `queued`. */
  update(id: string, text: string): QueuedMessage | undefined {
    const changed = this.db
      .update(sessionMessages)
      .set({ text })
      .where(and(eq(sessionMessages.id, id), eq(sessionMessages.status, "queued")))
      .run().changes;
    return changed > 0 ? this.get(id) : undefined;
  }

  /** Resolves once the message is final (it always is: the TTL ends it). */
  waitUntilSettled(id: string, signal?: AbortSignal): Promise<QueuedMessage | undefined> {
    return new Promise((resolve) => {
      const poll = (): void => {
        const message = this.get(id);
        if (!message || !OPEN_STATUSES.includes(message.status) || signal?.aborted) {
          resolve(message);
          return;
        }
        setTimeout(poll, Math.min(this.tickMs, 500)).unref();
      };
      poll();
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private inflight: Promise<void> | null = null;

  /** One pass: expire what ran out, then deliver the head of each target's queue. A
   * call while a pass is running joins it rather than starting a second. */
  tick(): Promise<void> {
    if (this.inflight) return this.inflight;
    const pass = this.run().finally(() => {
      this.inflight = null;
    });
    this.inflight = pass;
    return pass;
  }

  /** A tick nobody awaits: a failure (SQLITE_BUSY, IO) must be reported, not left as an
   * unhandled rejection that would take the process down. The next tick retries. */
  private tickInBackground(): void {
    this.tick().catch((err: unknown) => {
      try {
        this.deps.onError?.(err);
      } catch {
        // Reporting must never throw either.
      }
    });
  }

  private hasQueued(): boolean {
    return (
      this.db
        .select({ id: sessionMessages.id })
        .from(sessionMessages)
        .where(eq(sessionMessages.status, "queued"))
        .limit(1)
        .get() !== undefined
    );
  }

  private async run(): Promise<void> {
    try {
      const now = this.now();
      this.prune(now);
      const rows = this.db
        .select()
        .from(sessionMessages)
        .where(eq(sessionMessages.status, "queued"))
        .orderBy(asc(sessionMessages.createdAt), asc(sql`rowid`))
        .all();
      const heads = new Map<number, QueuedMessage>();
      for (const row of rows) {
        const message = toMessage(row);
        if (now >= message.expiresAt) {
          this.finish(message, "expired", "the target did not become idle in time");
          continue;
        }
        // Not yet due: waits without blocking later messages for the same target.
        if (message.notBefore !== undefined && now < message.notBefore) continue;
        // Arrival order, so the first seen per target is the oldest.
        if (!heads.has(message.targetSessionId)) heads.set(message.targetSessionId, message);
      }
      for (const message of heads.values()) await this.attempt(message);
    } finally {
      if (!this.hasQueued()) this.stop();
    }
  }

  private async attempt(message: QueuedMessage): Promise<void> {
    let readiness: TargetReadiness;
    try {
      readiness = await this.deps.check(message);
    } catch (err) {
      this.finish(message, "refused", err instanceof Error ? err.message : String(err));
      return;
    }
    if (readiness.state === "wait") return;
    if (readiness.state === "refuse") {
      this.finish(message, "refused", readiness.reason);
      return;
    }
    // Marked BEFORE typing, and only if still queued (a cancel may have landed during the
    // check). Re-read so an update() made meanwhile is the text that gets typed.
    const claimed = this.db
      .update(sessionMessages)
      .set({ status: "delivering" })
      .where(and(eq(sessionMessages.id, message.id), eq(sessionMessages.status, "queued")))
      .run().changes;
    if (claimed === 0) return;
    const current = this.get(message.id) ?? { ...message, status: "delivering" as const };
    let outcome: DeliverOutcome;
    try {
      outcome = await this.deps.deliver(current);
    } catch (err) {
      outcome = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.ok) this.finish(current, "delivered", undefined, "delivering");
    else if (outcome.retry) {
      // Nothing was typed: back in line.
      this.db
        .update(sessionMessages)
        .set({ status: "queued" })
        .where(and(eq(sessionMessages.id, message.id), eq(sessionMessages.status, "delivering")))
        .run();
      try {
        this.deps.onRetry?.(current);
      } catch (err) {
        this.deps.onError?.(err);
      }
    } else {
      this.finish(
        current,
        outcome.cancelled ? "cancelled" : "refused",
        outcome.reason,
        "delivering",
      );
    }
  }

  /** Moves a message from `from` to a final status; returns it, or undefined when it was
   * no longer in `from`. */
  private finish(
    message: QueuedMessage,
    status: MessageStatus,
    reason?: string,
    from: MessageStatus = "queued",
  ): QueuedMessage | undefined {
    const finishedAt = this.now();
    const changed = this.db
      .update(sessionMessages)
      .set({ status, finishedAt, ...(reason !== undefined ? { reason } : {}) })
      .where(and(eq(sessionMessages.id, message.id), eq(sessionMessages.status, from)))
      .run().changes;
    if (changed === 0) return undefined;
    const done: QueuedMessage = {
      ...message,
      status,
      finishedAt,
      ...(reason !== undefined ? { reason } : {}),
    };
    try {
      this.deps.onChange?.(done);
    } catch {
      // Auditing must never stop delivery.
    }
    return done;
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tickInBackground(), this.tickMs);
    this.timer.unref();
  }

  private prune(now: number): void {
    const final = notInArray(sessionMessages.status, OPEN_STATUSES);
    this.db
      .delete(sessionMessages)
      .where(and(final, lt(sessionMessages.finishedAt, now - FINISHED_RETAIN_MS)))
      .run();
    const left = this.db
      .select({ id: sessionMessages.id })
      .from(sessionMessages)
      .where(final)
      .orderBy(asc(sessionMessages.finishedAt), asc(sql`rowid`))
      .all();
    const excess = left.slice(0, Math.max(0, left.length - FINISHED_RETAIN_MAX));
    if (excess.length > 0) {
      this.db
        .delete(sessionMessages)
        .where(
          inArray(
            sessionMessages.id,
            excess.map((r) => r.id),
          ),
        )
        .run();
    }
  }
}

/**
 * A fixed-window limiter per key (the sending session), in memory. `take` returns false
 * when the key has used its allowance for the current window.
 */
export class WindowRateLimiter {
  private readonly windows = new Map<string, { startedAt: number; used: number }>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(key: string): boolean {
    const now = this.now();
    const current = this.windows.get(key);
    if (!current || now - current.startedAt >= this.windowMs) {
      this.windows.set(key, { startedAt: now, used: 1 });
      // Opportunistic cleanup so a long-lived primary does not keep dead keys.
      if (this.windows.size > 1024) {
        for (const [k, w] of this.windows) {
          if (now - w.startedAt >= this.windowMs) this.windows.delete(k);
        }
      }
      return true;
    }
    if (current.used >= this.max) return false;
    current.used += 1;
    return true;
  }
}

/** A sender's project name made safe for the provenance line: control and line-break
 * characters removed FIRST (so none can survive into the header), cut by code points. */
export function provenanceLabel(projectName: string): string {
  const clean = sanitizePromptText(projectName).replace(/\s+/g, " ").trim();
  return `project ${JSON.stringify([...clean].slice(0, 80).join("") || "?")}`;
}

/**
 * The text typed into the target. A human's own message is typed as written, with no
 * frame (it is not another session speaking). Every other source gets: a provenance header, the body with EVERY line quoted
 * (`> `), and an end line naming the sender. Quoting is what keeps a body from forging a
 * second "Message from session ..." header or an end line: whatever it contains, only
 * these lines start without the quote. Line breaks of every kind are normalised before
 * quoting, so U+2028 and friends cannot start an unquoted line either.
 */
export function frameMessage(
  message: Pick<QueuedMessage, "source" | "fromSessionId" | "fromLabel" | "text">,
): string {
  if (message.source === "human") return sanitizePromptText(message.text);
  const body = sanitizePromptText(message.text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  const who = message.fromSessionId === null ? "Mullion" : `session ${message.fromSessionId}`;
  const from = `${who}${message.fromLabel ? ` (${message.fromLabel})` : ""}`;
  return `Message from ${from}:\n${body}\n(end of message from ${who})`;
}
