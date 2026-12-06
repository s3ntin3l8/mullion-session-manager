import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt, isNotNull, isNull, lt, or } from "drizzle-orm";
import { hostPairings } from "../db/schema.js";
import { timingSafeTokenMatch } from "./crypto-utils.js";
import {
  createPairedHost,
  getHostRow,
  LOCAL_HOST_ID,
  reissuePairedIdentity,
  rePairHost,
  type HostRegistration,
  type RegisterAgentInput,
} from "./host-registry.js";

// Issue #2449 / epic #2230 — one-time EXECUTION-HOST pairing, modeled on
// bridge-registry.ts's pairing: a 10-minute single-use code, looked up by its
// SHA-256 (the code itself is never stored; it is 256 random bits, so a hash
// equality lookup leaks nothing a timing scan would protect), and the code
// consumed in the same transaction that creates the host and its machine
// identity (#2568). This grants
// execution permission only; it never shares an SSH key (that is the separate
// agent-bridge pairing). Headless Ansible enrollment (routes/enrollment.ts)
// is untouched and converges on the same identity.

// The pairing code's two policy windows live in their own module: the host
// registry reads the retry window too, and it used to import THIS module for
// the sake of one constant — an import cycle between two services with
// nothing else to do with each other (issue #2414). Re-exported here, so
// every existing importer keeps its path.
import { HOST_PAIRING_RETRY_WINDOW_MS, HOST_PAIRING_TTL_MS } from "./host-pairing-policy.js";
import type { HostPairingState } from "../shared/types.js";
export type { HostPairingState } from "../shared/types.js";
export { HOST_PAIRING_RETRY_WINDOW_MS, HOST_PAIRING_TTL_MS };

export interface IssuedHostPairing {
  id: string;
  code: string;
  expiresAt: Date;
}

export interface HostPairingRecord {
  id: string;
  label: string | null;
  state: HostPairingState;
  expiresAt: Date;
  createdAt: Date;
  hostId: string | null;
  mintedByTokenId: string | null;
}

export type PairingRow = typeof hostPairings.$inferSelect;

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Drops the lookup hash of every code that can no longer be redeemed or retried,
 * and the audit rows older than a day. Cheap; called when issuing and listing. */
function cleanupHostPairings(app: FastifyInstance): void {
  const now = new Date();
  const retryCutoff = new Date(now.getTime() - HOST_PAIRING_RETRY_WINDOW_MS);
  app.db
    .update(hostPairings)
    .set({ codeHash: null })
    .where(
      and(
        isNotNull(hostPairings.codeHash),
        or(
          and(isNull(hostPairings.redeemedAt), lt(hostPairings.expiresAt, now)),
          and(isNotNull(hostPairings.redeemedAt), lt(hostPairings.redeemedAt, retryCutoff)),
        ),
      ),
    )
    .run();
  app.db
    .delete(hostPairings)
    .where(
      and(
        isNull(hostPairings.redeemedAt),
        lt(hostPairings.expiresAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
      ),
    )
    .run();
}

export function issueHostPairingCode(
  app: FastifyInstance,
  opts: {
    label?: string;
    hostId?: string;
    mintedByTokenId?: string | null;
    requireApproval?: boolean;
  } = {},
): IssuedHostPairing {
  cleanupHostPairings(app);
  const id = crypto.randomUUID();
  const code = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + HOST_PAIRING_TTL_MS);
  app.db
    .insert(hostPairings)
    .values({
      id,
      codeHash: sha256Hex(code),
      expiresAt,
      label: opts.label?.trim() || null,
      targetHostId: opts.hostId ?? null,
      mintedByTokenId: opts.mintedByTokenId ?? null,
      requireApproval: opts.requireApproval ?? false,
    })
    .run();
  return { id, code, expiresAt };
}

function stateOf(row: PairingRow): HostPairingState {
  if (row.redeemedAt) return "paired";
  if (row.revokedAt) return "revoked";
  return row.expiresAt.getTime() <= Date.now() ? "expired" : "pending";
}

export function listHostPairings(app: FastifyInstance): HostPairingRecord[] {
  cleanupHostPairings(app);
  return app.db
    .select()
    .from(hostPairings)
    .orderBy(desc(hostPairings.createdAt))
    .limit(50)
    .all()
    .map((row) => ({
      id: row.id,
      label: row.label,
      state: stateOf(row),
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      hostId: row.redeemedHostId ?? row.targetHostId,
      mintedByTokenId: row.mintedByTokenId,
    }));
}

/** Cancels a pending code. False when it is unknown or already redeemed
 * (a paired host is revoked through /api/hosts/:id/revoke instead). */
export function revokeHostPairing(app: FastifyInstance, id: string): boolean {
  const updated = app.db
    .update(hostPairings)
    .set({ revokedAt: new Date(), codeHash: null })
    .where(and(eq(hostPairings.id, id), isNull(hostPairings.redeemedAt)))
    .returning()
    .all();
  return updated.length > 0;
}

export type RedeemHostPairingInput = Pick<
  RegisterAgentInput,
  "hostname" | "name" | "platform" | "capabilities" | "machineFingerprint"
> & { requestId: string };

/**
 * Redeems a code for a host identity and machine credential. Null on any
 * failure (unknown, expired, revoked, replayed) — the route answers a uniform
 * 401 so the response never says which.
 *
 * Replay: a second redeem of an already-consumed code is refused UNLESS it
 * carries the same `requestId` within the retry window and the host has not
 * yet renewed — i.e. the Helper never saw the first response. That retry
 * re-issues the credential for the SAME host, so an interrupted setup cannot
 * create a duplicate identity. A retry after the window is refused; the host
 * row stays and is reported as `unclaimed` (host-registry.ts) so the operator
 * can revoke or remove it.
 */
export function redeemHostPairingCode(
  app: FastifyInstance,
  presentedCode: string,
  input: RedeemHostPairingInput,
  peer: string | null = null,
): HostRegistration | null {
  const now = new Date();
  const matched = findLivePairing(app, presentedCode, now);
  if (matched === undefined) return null;
  const requestHash = sha256Hex(input.requestId);

  if (matched.redeemedAt) {
    // Retry path: same request id, host still intact and not yet renewed.
    if (matched.redeemedAt.getTime() <= now.getTime() - HOST_PAIRING_RETRY_WINDOW_MS) return null;
    const prior = matched.redeemRequestHash;
    if (!prior || !matched.redeemedHostId || !timingSafeTokenMatch(requestHash, prior)) return null;
    return app.db.transaction(() => reissuePairedIdentity(app, matched.redeemedHostId!, peer));
  }
  // A code past its expiry that was somehow still selected (clock edge) is dead.
  if (matched.expiresAt.getTime() <= now.getTime()) return null;

  return consumeHostPairing(app, matched, requestHash, input, peer);
}

/**
 * Whether a redeem carrying this code and request id would be processed: the
 * code is unredeemed, unexpired and unrevoked, or it is a same-request retry of
 * a redeemed one inside its retry window. A cheap hash lookup that changes
 * nothing, so the route can let a legitimate redeem through its failure limiter.
 */
export function pairingRedeemWouldProceed(
  app: FastifyInstance,
  presentedCode: string,
  requestId: string,
): boolean {
  const now = new Date();
  const matched = findLivePairing(app, presentedCode, now);
  if (matched === undefined) return false;
  if (!matched.redeemedAt) return matched.expiresAt.getTime() > now.getTime();
  const prior = matched.redeemRequestHash;
  return (
    !!prior &&
    !!matched.redeemedHostId &&
    matched.redeemedAt.getTime() > now.getTime() - HOST_PAIRING_RETRY_WINDOW_MS &&
    timingSafeTokenMatch(sha256Hex(requestId), prior)
  );
}

function findLivePairing(
  app: FastifyInstance,
  presentedCode: string,
  now: Date,
): PairingRow | undefined {
  return app.db
    .select()
    .from(hostPairings)
    .where(
      and(
        eq(hostPairings.codeHash, sha256Hex(presentedCode)),
        isNull(hostPairings.revokedAt),
        or(
          gt(hostPairings.expiresAt, now),
          gt(hostPairings.redeemedAt, new Date(now.getTime() - HOST_PAIRING_RETRY_WINDOW_MS)),
        ),
      ),
    )
    .get();
}

/**
 * Consumes a pending pairing row and creates its host in one transaction. The
 * `redeemedAt IS NULL` guard on the UPDATE is what makes the consume atomic:
 * of two callers holding the same unredeemed row, only one sees a row come
 * back. Exported so a test can drive both callers in one tick.
 */
export function consumeHostPairing(
  app: FastifyInstance,
  pairing: PairingRow,
  requestHash: string,
  input: RedeemHostPairingInput,
  peer: string | null = null,
): HostRegistration | null {
  return app.db.transaction((tx) => {
    if (pairing.targetHostId) {
      const target = getHostRow(app, pairing.targetHostId);
      if (!target || target.id === LOCAL_HOST_ID) return null;
    }
    const claimed = tx
      .update(hostPairings)
      .set({ redeemedAt: new Date(), redeemRequestHash: requestHash })
      .where(
        and(
          eq(hostPairings.id, pairing.id),
          isNull(hostPairings.redeemedAt),
          isNull(hostPairings.revokedAt),
        ),
      )
      .returning()
      .all();
    if (claimed.length === 0) return null;
    const pairingInput = {
      hostname: input.hostname,
      name: input.name ?? pairing.label ?? undefined,
      platform: input.platform,
      machineFingerprint: input.machineFingerprint,
      capabilities: input.capabilities,
    };
    const registration = claimed[0].targetHostId
      ? rePairHost(app, claimed[0].targetHostId, pairingInput, peer)
      : createPairedHost(app, pairingInput, peer, { approved: !claimed[0].requireApproval });
    if (!registration) return null;
    tx.update(hostPairings)
      .set({ redeemedHostId: registration.hostId })
      .where(eq(hostPairings.id, pairing.id))
      .run();
    return registration;
  });
}
