// Issue #3976 — idempotency for `sessions.spawn_child`. A caller that retries
// a spawn after its connection dropped (the child may already exist) passes the
// same `requestId`; the first child's result is replayed instead of a second
// child being created. In memory only: it does not survive a server restart.

/** The slice of a control-socket reply the ledger reads (kept structural so
 * this service does not import from a plugin). */
export interface LedgerReply {
  ok: boolean;
  status?: number;
  result?: unknown;
  sessionId?: number;
  reused?: boolean;
}

export const SPAWN_REQUEST_TTL_MS = 10 * 60 * 1000;
export const SPAWN_REQUEST_ID_MAX = 128;

interface Entry {
  /** What the id was first used for; a retry must match it. */
  command: unknown;
  initialPrompt: unknown;
  /** Settles with the first create's reply, whether a retry awaits it or not. */
  pending: Promise<LedgerReply>;
  /** Set once the create settled to something worth replaying. */
  expiresAt?: number;
}

export type SpawnRequestOutcome<R extends LedgerReply = LedgerReply> =
  { kind: "reply"; reply: R } | { kind: "mismatch" };

/** A create that must not be repeated: it succeeded, or it may have (the
 * outcome is unknown and names the kept session). Any other failure created
 * nothing, so the retry runs fresh. */
function isRemembered(reply: LedgerReply): boolean {
  return reply.ok || (reply.status === 503 && reply.sessionId !== undefined);
}

function replayed<R extends LedgerReply>(reply: R): R {
  if (reply.ok) {
    const result =
      typeof reply.result === "object" && reply.result !== null
        ? { ...(reply.result as Record<string, unknown>), reused: true }
        : reply.result;
    return { ...reply, result };
  }
  // Only a remembered failure (the outcome-unknown 503) is a replay; a failure
  // handed to a concurrent waiter was forgotten and a later retry runs fresh.
  return isRemembered(reply) ? { ...reply, reused: true } : reply;
}

export class SpawnRequestLedger {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs = SPAWN_REQUEST_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `create` once per (parent, requestId); see the module comment. */
  async run<R extends LedgerReply>(
    parentId: string,
    requestId: string,
    fingerprint: { command: unknown; initialPrompt: unknown },
    create: () => Promise<R>,
  ): Promise<SpawnRequestOutcome<R>> {
    this.sweep();
    const key = `${parentId}\u0000${requestId}`;
    const existing = this.entries.get(key);
    if (existing) {
      if (
        existing.command !== fingerprint.command ||
        existing.initialPrompt !== fingerprint.initialPrompt
      ) {
        return { kind: "mismatch" };
      }
      return { kind: "reply", reply: replayed((await existing.pending) as R) };
    }
    const entry: Entry = {
      command: fingerprint.command,
      initialPrompt: fingerprint.initialPrompt,
      pending: create(),
    };
    this.entries.set(key, entry);
    let reply: R;
    try {
      reply = (await entry.pending) as R;
    } catch (err) {
      this.entries.delete(key);
      throw err;
    }
    if (isRemembered(reply)) entry.expiresAt = this.now() + this.ttlMs;
    else this.entries.delete(key);
    return { kind: "reply", reply };
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

const ledgers = new WeakMap<object, SpawnRequestLedger>();

/** The ledger of one app instance (a test app never sees another's ids). */
export function spawnRequestLedger(app: object): SpawnRequestLedger {
  let ledger = ledgers.get(app);
  if (!ledger) {
    ledger = new SpawnRequestLedger();
    ledgers.set(app, ledger);
  }
  return ledger;
}
