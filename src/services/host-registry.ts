import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import { eq, and, desc, gte, inArray, isNotNull, isNull, ne, notInArray, or } from "drizzle-orm";
import {
  devices,
  hostIdentityEvents,
  hostPairings,
  hosts,
  projects,
  sessions,
  sessionUsage,
  tasks,
  sessionHandoffs,
} from "../db/schema.js";
import { forgetHostWarnings } from "./host-warn-throttle.js";
import { timingSafeTokenMatch } from "./crypto-utils.js";
import { MACHINE_FINGERPRINT_RE } from "./machine-fingerprint.js";
import { parseHostCwds, serializeHostCwds } from "./host-cwds.js";
import { parseHostCwdsMeta, serializeHostCwdsMeta } from "./host-cwds-meta.js";
// Used only inside listHosts (call time). The constant lives in its own
// module because the pairing flow needs it too, and importing host-pairing.ts
// from here was an import cycle between two services with nothing else to do
// with each other (issue #2414).
import { HOST_PAIRING_RETRY_WINDOW_MS } from "./host-pairing-policy.js";
// LOCAL_HOST_ID now physically lives in src/shared/constants.ts
// (re-exported by the frontend too, from the same file — see
// frontend/src/api.ts's own re-export). Re-exported below so every existing
// backend importer of this module keeps working unchanged. Runtime VALUE,
// not type-only, so this is a plain import.
import { LOCAL_HOST_ID, type HostIdentityEventKind, type HostRole } from "../shared/constants.js";
import type { HostRecentIdentityReplacement } from "../shared/types.js";
export type { HostRecentIdentityReplacement } from "../shared/types.js";

export { LOCAL_HOST_ID };

// Never includes a credential — see listHosts/toSummary below. `id`
// is the stable identifier every project.hostId and session-backend lookup
// keys off; `local` is seeded by the migration and is the only host id
// that resolves to the in-process PtyManager (session-backend.ts) rather
// than a RemoteHostClient.
export interface HostSummary {
  id: string;
  name: string;
  isLocal: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
  // Issue #245 / roadmap 7.1 — "manual" (legacy hand-added rows, including
  // every pre-#245 row, which has origin === null in the DB) vs "enrolled"
  // (created via the pairing flow in createPairedHost, or historically via the
  // removed MULLION_ENROLLMENT_SECRET path; #3535).
  origin: "manual" | "enrolled";
  // Issue #1721 / roadmap 8.7 — the host's own reported platform
  // ("darwin" | "linux" | "win32" | …), free-form and informational, same
  // non-enforced posture as hosts.agentMetadata and bridges.platform. Null
  // for a host that never reported one (a manually-added host, or an agent
  // build that predates the field) — a legitimate state, not a defect. A
  // host added by hand never enrolls, so it is filled from its capacity
  // report by the heartbeat sweep instead (fillHostPlatformIfUnset).
  platform: string | null;
  // Issue #1725 / roadmap 8.11 — whether this host is PARKED: it takes no
  // new work (the placement policy stops choosing it), but nothing about it
  // is torn down and it stays usable for manual placement. False for every
  // host as of this migration, so nothing changes until an operator parks
  // one.
  drained: boolean;
  // Issue #2239 — what the host is for: "main" (`local` only), "worker" or
  // "burst". Burst hosts stay out of automatic placement.
  role: HostRole;
  // Issue #4016 — the per-host cap on Task Master workers; null = no limit.
  maxConcurrentTasks: number | null;
  // Issue #4205 — null = the default share.
  backgroundCpuPercent: number | null;
  backgroundMemoryPercent: number | null;
  backgroundCpuBorrowPercent: number | null;
  // Issue #2568 — whether the host has a live machine credential (a
  // persistent identity), and whether an operator revoked it. Never the
  // credential itself.
  hasMachineIdentity: boolean;
  // Issue #3091 — the identity is also unrevoked and unexpired, so the agent
  // connects out and the host's address may be cleared.
  hasLiveMachineIdentity: boolean;
  machineIdentityRevoked: boolean;
  // Issue #2449 — created by redeeming a one-time pairing code (vs headless
  // enrollment or a manual add). Set by listHosts; pairing success is separate
  // from transport reachability, which the heartbeat reports.
  paired: boolean;
  // Issue #2597 — paired, but the Helper never took delivery: the retry window
  // has passed, the credential was never renewed and no channel ever
  // connected. Distinct from a healthy outbound-only host (which connects a
  // channel). Set by listHosts.
  unclaimed: boolean;
  // Issue #3619 — a remote host with no machine credential at all: an old
  // manual-token or legacy-agent row written before pairing was the only way
  // in. It cannot connect until it is re-paired. Derived on read (see
  // needsRepair below), so it clears the moment the host is re-paired. A
  // REVOKED identity is not this: it keeps its own "revoked" display.
  needsRepair: boolean;
  // Issue #3441 — when this host was approved for execution (null = awaiting
  // approval; `local` is always approved by construction).
  approvedAt: Date | null;
  approvalPending: boolean;
}

export interface UpdateHostInput {
  name?: string;
  /**
   * Issue #1725 / roadmap 8.11 — park this host (it takes no new work) or
   * un-park it. It is a flag, not an action: nothing is terminated, and the
   * host stays usable for manual placement.
   */
  drained?: boolean;
  /** Issue #2239 — "worker" or "burst"; the route refuses "main" and any role change on `local`. */
  role?: HostRole;
  /** Issue #4016 — cap on Task Master workers on this host; null clears it. */
  maxConcurrentTasks?: number | null;
  backgroundCpuPercent?: number | null;
  backgroundMemoryPercent?: number | null;
  backgroundCpuBorrowPercent?: number | null;
}

export class UnknownHostError extends Error {
  constructor(hostId: string) {
    super(`Unknown host ${hostId}`);
    this.name = "UnknownHostError";
  }
}

export class HostHasProjectsError extends Error {
  constructor(
    hostId: string,
    public readonly projectCount: number,
  ) {
    super(`Host ${hostId} still has ${projectCount} project(s)`);
    this.name = "HostHasProjectsError";
  }
}

type HostRow = typeof hosts.$inferSelect;

/**
 * Issue #3091 — whether a host holds a machine identity that is still usable:
 * a credential is present, was not revoked, and has not expired (an identity
 * with no recorded expiry counts as expired, as renewal treats it). One rule
 * for renewal and the grace-slot check, so they cannot drift apart.
 */
export function hasLiveMachineIdentity(
  row: Pick<
    HostRow,
    "machineCredentialEnc" | "machineCredentialRevokedAt" | "machineCredentialExpiresAt"
  >,
): boolean {
  return (
    row.machineCredentialEnc !== null &&
    row.machineCredentialRevokedAt === null &&
    row.machineCredentialExpiresAt !== null &&
    row.machineCredentialExpiresAt.getTime() > Date.now()
  );
}

/**
 * Issue #3619 — whether a host row needs re-pairing: a remote host with no
 * machine credential at all. Such a row was written before pairing was the
 * only way in (an old manual-token or legacy-agent host); nothing it holds
 * can authenticate, so it cannot connect until it is re-paired.
 *
 * Derived on read, never stored, so it clears the moment the host is
 * re-paired. A REVOKED identity (revokeMachineIdentity nulls the credential
 * but stamps machineCredentialRevokedAt) is a deliberate operator act with its
 * own "revoked" display, not this flag.
 */
export function needsRepair(
  row: Pick<HostRow, "id" | "machineCredentialEnc" | "machineCredentialRevokedAt">,
): boolean {
  return (
    row.id !== LOCAL_HOST_ID &&
    row.machineCredentialEnc === null &&
    row.machineCredentialRevokedAt === null
  );
}

export function isHostApproved(row: Pick<HostRow, "id" | "approvedAt">): boolean {
  return row.id === LOCAL_HOST_ID || row.approvedAt !== null;
}

export function isHostIdApproved(app: FastifyInstance, hostId: string): boolean {
  if (hostId === LOCAL_HOST_ID || !app.db) return true;
  const row = getHostRow(app, hostId);
  return row !== undefined && isHostApproved(row);
}

export function approveHost(
  app: FastifyInstance,
  id: string,
): "approved" | "already_approved" | "not_found" {
  const row = getHostRow(app, id);
  if (!row) return "not_found";
  if (isHostApproved(row)) return "already_approved";
  const updated = app.db
    .update(hosts)
    .set({ approvedAt: new Date() })
    .where(and(eq(hosts.id, id), isNull(hosts.approvedAt)))
    .returning({ id: hosts.id })
    .all();
  return updated.length > 0 ? "approved" : "already_approved";
}

function toSummary(row: HostRow): HostSummary {
  return {
    id: row.id,
    name: row.name,
    isLocal: row.id === LOCAL_HOST_ID,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    origin: row.origin === "enrolled" ? "enrolled" : "manual",
    platform: row.platform,
    drained: row.drained,
    role: row.role,
    maxConcurrentTasks: row.maxConcurrentTasks,
    backgroundCpuPercent: row.backgroundCpuPercent,
    backgroundMemoryPercent: row.backgroundMemoryPercent,
    backgroundCpuBorrowPercent: row.backgroundCpuBorrowPercent,
    hasMachineIdentity: row.machineCredentialEnc !== null,
    hasLiveMachineIdentity: hasLiveMachineIdentity(row),
    machineIdentityRevoked: row.machineCredentialRevokedAt !== null,
    paired: false,
    unclaimed: false,
    needsRepair: needsRepair(row),
    approvedAt: row.approvedAt,
    approvalPending: !isHostApproved(row),
  };
}

export function listHosts(app: FastifyInstance): HostSummary[] {
  const redeemedAtByHost = new Map<string, Date | null>(
    app.db
      .select({ id: hostPairings.redeemedHostId, redeemedAt: hostPairings.redeemedAt })
      .from(hostPairings)
      .where(isNotNull(hostPairings.redeemedHostId))
      .all()
      .map((r) => [r.id!, r.redeemedAt] as const),
  );
  const retryCutoff = Date.now() - HOST_PAIRING_RETRY_WINDOW_MS;
  return app.db
    .select()
    .from(hosts)
    .all()
    .map((row) => {
      const paired = redeemedAtByHost.has(row.id);
      const redeemedAt = redeemedAtByHost.get(row.id) ?? null;
      const unclaimed =
        paired &&
        redeemedAt !== null &&
        redeemedAt.getTime() <= retryCutoff &&
        row.machineCredentialEnc !== null &&
        row.machineCredentialRevokedAt === null &&
        row.machineCredentialRotatedAt === null &&
        row.channelFirstConnectedAt === null;
      return { ...toSummary(row), paired, unclaimed };
    });
}

/** Records that a host's outbound channel completed its handshake (first time only). */
export function markChannelConnected(app: FastifyInstance, hostId: string): void {
  app.db
    .update(hosts)
    .set({ channelFirstConnectedAt: new Date() })
    .where(and(eq(hosts.id, hostId), isNull(hosts.channelFirstConnectedAt)))
    .run();
}

function reportedHostname(row: HostRow): string | null {
  if (!row.agentMetadata) return null;
  try {
    const meta: unknown = JSON.parse(row.agentMetadata);
    const hostname = (meta as { hostname?: unknown } | null)?.hostname;
    return typeof hostname === "string" && hostname.trim() !== "" ? hostname.trim() : null;
  } catch {
    return null;
  }
}

function reportedFingerprint(row: HostRow): string | null {
  if (!row.agentMetadata) return null;
  try {
    const meta: unknown = JSON.parse(row.agentMetadata);
    const fp = (meta as { machineFingerprint?: unknown } | null)?.machineFingerprint;
    return typeof fp === "string" && MACHINE_FINGERPRINT_RE.test(fp) ? fp : null;
  } catch {
    return null;
  }
}

/** The `agent_metadata` JSON for a self-report. A report that omits the
 * fingerprint (an older agent, or an OS id it could not read) keeps the one
 * already stored rather than erasing it. */
function buildAgentMetadata(
  input: Pick<RegisterAgentInput, "hostname" | "capabilities" | "machineFingerprint">,
  existing?: HostRow,
): string {
  const machineFingerprint =
    input.machineFingerprint ?? (existing ? reportedFingerprint(existing) : null) ?? undefined;
  return JSON.stringify({
    hostname: input.hostname,
    capabilities: input.capabilities ?? null,
    ...(machineFingerprint ? { machineFingerprint } : {}),
  });
}

/** Hosts with an active session, including sessions inheriting their project's host. */
export function activeSessionHostIds(app: FastifyInstance): Set<string> {
  // A session runs on its own host when it has one, else its project's.
  const busy = new Set<string>();
  const active = app.db
    .select({ sessionHost: sessions.hostId, projectHost: projects.hostId })
    .from(sessions)
    .leftJoin(projects, eq(sessions.projectId, projects.id))
    .where(eq(sessions.status, "active"))
    .all();
  for (const a of active) {
    const id = a.sessionHost ?? a.projectHost;
    if (id) busy.add(id);
  }

  return busy;
}

export type DuplicateReason = "hostname" | "machine";

/**
 * Issue #3181 — the same match as `findPossibleDuplicates`, saying which rule
 * flagged each older row. Two rules, both needing an OLDER row that is offline
 * with no active session:
 *
 * - `hostname`: as described above (identity-less rows only).
 * - `machine`: both rows report the same machine fingerprint and the same
 *   platform. A re-paired machine always comes back with a new identity, so
 *   unlike the hostname rule this matches rows WITH a machine credential — the
 *   old one is exactly the row to flag. A fingerprint reported by more than one
 *   ONLINE host (a cloned VM image shares its machine id) flags nothing: it
 *   says nothing about which host is the previous identity.
 *
 * A match is a hint: nothing is merged or moved until the operator adopts.
 */
export function findPossibleDuplicateMatches(
  app: FastifyInstance,
  healthOf: (hostId: string) => string,
  busy: ReadonlySet<string> = activeSessionHostIds(app),
): Map<string, { id: string; reason: DuplicateReason }[]> {
  const enrolled = app.db
    .select()
    .from(hosts)
    .where(eq(hosts.origin, "enrolled"))
    .all()
    .filter((r) => r.id !== LOCAL_HOST_ID);
  const result = new Map<string, { id: string; reason: DuplicateReason }[]>();
  if (enrolled.length < 2) return result;

  const onlinePerFingerprint = new Map<string, number>();
  for (const row of enrolled) {
    const fp = reportedFingerprint(row);
    if (fp !== null && healthOf(row.id) === "online") {
      onlinePerFingerprint.set(fp, (onlinePerFingerprint.get(fp) ?? 0) + 1);
    }
  }

  const stale = enrolled.filter((r) => healthOf(r.id) === "offline" && !busy.has(r.id));
  for (const newer of enrolled) {
    const hostname = reportedHostname(newer);
    const fingerprint = reportedFingerprint(newer);
    const cloned = fingerprint !== null && (onlinePerFingerprint.get(fingerprint) ?? 0) > 1;
    const matches: { id: string; reason: DuplicateReason }[] = [];
    for (const old of stale) {
      if (old.id === newer.id || old.createdAt.getTime() >= newer.createdAt.getTime()) continue;
      if (
        fingerprint !== null &&
        !cloned &&
        newer.platform !== null &&
        old.platform === newer.platform &&
        reportedFingerprint(old) === fingerprint
      ) {
        matches.push({ id: old.id, reason: "machine" });
      } else if (
        hostname !== null &&
        old.machineCredentialEnc === null &&
        reportedHostname(old) === hostname
      ) {
        matches.push({ id: old.id, reason: "hostname" });
      }
    }
    if (matches.length > 0) result.set(newer.id, matches);
  }
  return result;
}

/** Internal use only (session-backend.ts, remote-host-client.ts) — includes
 * the encrypted credentials. Never send this row shape back over the API. */
export function getHostRow(app: Pick<FastifyInstance, "db">, id: string): HostRow | undefined {
  const [row] = app.db.select().from(hosts).where(eq(hosts.id, id)).all();
  return row;
}

/**
 * `text` with every registered host's name taken out, for text that leaves
 * Mullion (a GitHub comment can be public). "Local", the primary's default
 * name, says nothing about the machine and stays.
 */
export function withoutHostNames(app: FastifyInstance, text: string): string {
  const names = app.db
    .select({ id: hosts.id, name: hosts.name })
    .from(hosts)
    .all()
    .filter((h) => h.name.trim() !== "" && !(h.id === LOCAL_HOST_ID && h.name === "Local"))
    // Longest first, so "mac" does not break up "mac mini".
    .sort((a, b) => b.name.length - a.name.length)
    .map((h) => h.name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  if (names.length === 0) return text;
  const word = "[\\p{L}\\p{N}_-]";
  return text.replace(
    new RegExp(`(?<!${word})(?:[Hh]ost )?(?:${names.join("|")})(?!${word})`, "gu"),
    "a host",
  );
}

export function updateHost(
  app: FastifyInstance,
  id: string,
  input: UpdateHostInput,
): HostSummary | undefined {
  const updated = app.db
    .update(hosts)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      // Issue #1725 — parking a host changes nothing but the flag: no
      // session is killed, no worktree removed, no agent contacted.
      ...(input.drained !== undefined ? { drained: input.drained } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.maxConcurrentTasks !== undefined
        ? { maxConcurrentTasks: input.maxConcurrentTasks }
        : {}),
      ...(input.backgroundCpuPercent !== undefined
        ? { backgroundCpuPercent: input.backgroundCpuPercent }
        : {}),
      ...(input.backgroundMemoryPercent !== undefined
        ? { backgroundMemoryPercent: input.backgroundMemoryPercent }
        : {}),
      ...(input.backgroundCpuBorrowPercent !== undefined
        ? { backgroundCpuBorrowPercent: input.backgroundCpuBorrowPercent }
        : {}),
    })
    .where(eq(hosts.id, id))
    .returning()
    .all();
  return updated.length > 0 ? toSummary(updated[0]) : undefined;
}

function countProjectsForHost(app: FastifyInstance, hostId: string): number {
  return app.db.select().from(projects).where(eq(projects.hostId, hostId)).all().length;
}

/**
 * Delete a host row. Refuses to delete `local` (the primary is always a
 * host to itself). Refuses a remote host that still owns projects unless
 * `cascade` is true, in which case the caller (routes/hosts.ts) is
 * responsible for having already best-effort-terminated every live session
 * on it — this function only ever touches DB rows, never app.pty or a
 * RemoteHostClient, to keep this module free of a session-backend.ts
 * dependency.
 */
export function deleteHost(app: FastifyInstance, id: string, opts: { cascade?: boolean } = {}) {
  if (id === LOCAL_HOST_ID) {
    throw new Error("cannot delete the local host");
  }
  const projectCount = countProjectsForHost(app, id);
  if (projectCount > 0 && !opts.cascade) {
    throw new HostHasProjectsError(id, projectCount);
  }
  app.db.transaction((tx) => {
    tx.delete(hostIdentityEvents).where(eq(hostIdentityEvents.hostId, id)).run();
    const deleted = tx.delete(hosts).where(eq(hosts.id, id)).returning().all();
    if (deleted.length === 0) throw new UnknownHostError(id);

    // Mappings are JSON rather than foreign keys, including declined hosts
    // that have no cwd entry. Remove those references atomically with the host.
    relocateHostMappings(tx, id, null);
    // A task's host choice (Task Details → Host) names the host by id too. A
    // stale one would make the task's claim refuse "no such host" forever;
    // clearing it returns the task to the usual placement.
    tx.update(tasks).set({ hostOverride: null }).where(eq(tasks.hostOverride, id)).run();
    // Issue #3721 — a session placed on this host from a project that lives
    // elsewhere still names it (`sessions.host_id` is not a real foreign
    // key). It cannot be running anywhere the primary can reach any more:
    // record it as killed, keeping the row as history.
    const orphaned = tx
      .update(sessions)
      .set({ status: "killed" })
      .where(and(eq(sessions.hostId, id), eq(sessions.status, "active")))
      .returning({ id: sessions.id })
      .all();
    // Issue #4177 — nobody saw these end, so their rounds get no end time.
    tx.update(sessionUsage)
      .set({ endedAt: null })
      .where(
        inArray(
          sessionUsage.sessionId,
          orphaned.map((row) => row.id),
        ),
      )
      .run();
  });
  // The unreachable-host log throttle keys by host id; a removed host never
  // recovers, so nothing else would ever clear its entries.
  forgetHostWarnings(id);
}

type HostTx = Parameters<Parameters<FastifyInstance["db"]["transaction"]>[0]>[0];

/**
 * Moves (`toId` set) or prunes (`toId` null) every JSON reference to `fromId`
 * in `projects.host_cwds` and `projects.host_cwds_meta` (all three lists), and,
 * when moving, repoints `projects.host_id`. Shared by host delete (prune) and
 * adopt (move) so neither can leave an id behind in the meta lists. Must run
 * inside the caller's transaction.
 *
 * A move never overwrites: if the project already has a path for `toId`, that
 * path wins and `fromId`'s is dropped. A project whose own host is `fromId`
 * becomes `toId`'s; its `cwd` is the path it had there, unless `toId` already
 * had an entry, whose path then becomes the `cwd` (the own host is never in the
 * map). Returns the number of projects changed.
 */
function relocateHostMappings(tx: HostTx, fromId: string, toId: string | null): number {
  const rows = tx
    .select({
      id: projects.id,
      hostId: projects.hostId,
      cwd: projects.cwd,
      hostCwds: projects.hostCwds,
      hostCwdsMeta: projects.hostCwdsMeta,
    })
    .from(projects)
    .where(
      or(
        eq(projects.hostId, fromId),
        isNotNull(projects.hostCwds),
        isNotNull(projects.hostCwdsMeta),
      ),
    )
    .all();
  let changed = 0;
  for (const project of rows) {
    const map = parseHostCwds(project.hostCwds);
    const meta = parseHostCwdsMeta(project.hostCwdsMeta);
    const ownedByFrom = toId !== null && project.hostId === fromId;
    const hasMapping = Object.hasOwn(map, fromId);
    const hasMeta =
      meta.auto.includes(fromId) || meta.declined.includes(fromId) || meta.managed.includes(fromId);
    if (!hasMapping && !hasMeta && !ownedByFrom) continue;

    // A Map, not an object keyed by host id: the ids are caller-supplied, so a
    // plain-object write by id is a property-injection sink.
    const nextMap = new Map<string, string>();
    for (const [hostId, cwd] of Object.entries(map)) {
      if (hostId !== fromId) nextMap.set(hostId, cwd);
    }
    let cwd = project.cwd;
    const ownerAfter = ownedByFrom ? toId : project.hostId;
    if (toId !== null) {
      if (nextMap.has(toId)) {
        // toId already has a path for this project: it wins.
        if (ownerAfter === toId) {
          cwd = nextMap.get(toId) as string;
          nextMap.delete(toId);
        }
      } else if (hasMapping && ownerAfter !== toId) {
        nextMap.set(toId, Object.entries(map).find(([h]) => h === fromId)?.[1] as string);
      }
    }
    const swap = (list: string[]): string[] => {
      const out = list.filter((h) => h !== fromId);
      if (toId !== null && list.includes(fromId) && !out.includes(toId)) out.push(toId);
      return out;
    };
    let declined = swap(meta.declined);
    // An entry exists for toId now, so it is not declined.
    if (toId !== null && (nextMap.has(toId) || ownerAfter === toId)) {
      declined = declined.filter((h) => h !== toId);
    }
    tx.update(projects)
      .set({
        hostCwds: serializeHostCwds(nextMap),
        hostCwdsMeta: serializeHostCwdsMeta({
          auto: swap(meta.auto),
          declined,
          managed: swap(meta.managed),
        }),
        ...(ownedByFrom ? { hostId: toId, cwd } : {}),
      })
      .where(eq(projects.id, project.id))
      .run();
    changed++;
  }
  return changed;
}

export type AdoptHostResult = { projectsMoved: number };

export class AdoptNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdoptNotAllowedError";
  }
}

/**
 * Issue #3181 — the operator confirms that `oldId` was a previous identity of
 * `newId`: everything that referred to the old host moves to the new one, and
 * the old row is deleted. Atomic. Refused unless `findPossibleDuplicates`
 * (passed in as `matches`, computed with the live heartbeat verdicts) flags
 * `oldId` for `newId`: the old row is older, offline and has no active session,
 * and a fingerprint shared by several online hosts (a cloned image) is never
 * flagged, so it is never adoptable.
 */
export function adoptHost(
  app: FastifyInstance,
  newId: string,
  oldId: string,
  matches: ReadonlyMap<string, { id: string; reason: DuplicateReason }[]>,
): AdoptHostResult {
  if (newId === LOCAL_HOST_ID || oldId === LOCAL_HOST_ID) {
    throw new AdoptNotAllowedError("the local host cannot take part in an adoption");
  }
  if (!getHostRow(app, newId)) throw new UnknownHostError(newId);
  if (!getHostRow(app, oldId)) throw new UnknownHostError(oldId);
  const match = matches.get(newId)?.find((m) => m.id === oldId);
  if (!match) {
    throw new AdoptNotAllowedError(`${oldId} is not a possible previous identity of ${newId}`);
  }
  let projectsMoved = 0;
  app.db.transaction((tx) => {
    projectsMoved = relocateHostMappings(tx, oldId, newId);
    // Not foreign keys (or not enforced): a task's host choice, historical
    // sessions placed there, and any emulator rows follow the machine.
    tx.update(tasks).set({ hostOverride: newId }).where(eq(tasks.hostOverride, oldId)).run();
    tx.update(sessions).set({ hostId: newId }).where(eq(sessions.hostId, oldId)).run();
    tx.update(devices).set({ hostId: newId }).where(eq(devices.hostId, oldId)).run();
    // Issue #4152 — an unsettled handoff's leftovers are on the same machine.
    tx.update(sessionHandoffs)
      .set({ hostId: newId })
      .where(eq(sessionHandoffs.hostId, oldId))
      .run();
    tx.delete(hostIdentityEvents).where(eq(hostIdentityEvents.hostId, oldId)).run();
    const deleted = tx.delete(hosts).where(eq(hosts.id, oldId)).returning().all();
    if (deleted.length === 0) throw new UnknownHostError(oldId);
  });
  forgetHostWarnings(oldId);
  return { projectsMoved };
}

// Issue #245 / roadmap 7.1 — agent-initiated registration & rotation.
// Session secrets live for this long before an agent must renew (at ~50%
// of this, per agent-enrollment.ts) — #157's own stated default.
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface HostRegistration {
  hostId: string;
  // Issue #3618/#3619 — authenticates nothing inbound: its expiry paces the
  // agent's renewal and its id authenticates the agent's deregister call. The
  // session secret that used to come with it (signing material for inbound
  // requests) is gone, together with its column.
  sessionId: string;
  expiresAt: Date;
  // Issue #2568 — the machine credential, present only on the responses that
  // hand one out: a first registration by an agent that asked for one, and
  // every credential-authenticated renewal (which rotates it). The agent
  // persists it; the primary keeps it only encrypted.
  machineCredential?: string;
}

export interface RegisterAgentInput {
  hostname: string;
  name?: string;
  capabilities?: unknown;
  // Issue #1721 / roadmap 8.7 — the agent's own platform
  // ("darwin" | "linux" | "win32" | …), reported free-form. Optional: an
  // agent build that predates the field simply does not send it, and the
  // column stays null. Never a gate — nothing branches on it (see
  // bridges.platform's own posture).
  platform?: string;
  // Issue #3181 — sha256 hex of the machine's OS id (see machine-fingerprint.ts).
  // A hint for recognising a re-paired machine, never an identity: nothing
  // authenticates with it and nothing acts on a match without the operator.
  machineFingerprint?: string;
  // Issue #2568 — set by an agent that persists a machine identity. An agent
  // that predates it (or any manual caller) leaves it unset and is served the
  // legacy way: no credential is issued.
  wantsMachineCredential?: boolean;
}

// Issue #2568 — a machine credential slides: each use pushes expiry out by
// this much, so an agent that is merely offline for a while keeps its
// identity, while one abandoned for a quarter stops being accepted.
const MACHINE_CREDENTIAL_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// How long the PREVIOUS credential stays acceptable after a rotation, for an
// agent whose response was lost. Matches the session TTL: the agent renews at
// ~12 h, so a lost response is retried well inside it.
const MACHINE_CREDENTIAL_GRACE_MS = SESSION_TTL_MS;

// The session id is generated with real entropy and stored encrypted, like
// every credential on the row. Overwrites any prior session unconditionally:
// registration and renewal are the same operation here, just reached via
// different auth paths (see routes/enrollment.ts).
function issueSession(app: FastifyInstance, hostId: string): HostRegistration {
  const sessionId = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  app.db
    .update(hosts)
    .set({
      sessionIdEnc: app.encryption.encryptString(sessionId),
      sessionExpiresAt: expiresAt,
    })
    .where(eq(hosts.id, hostId))
    .run();
  return { hostId, sessionId, expiresAt };
}

/**
 * Issue #2449 — creates the host row for a redeemed pairing code, with its
 * session and machine credential. Always a machine identity (a paired agent
 * persists one by definition). The row stays "pending" for the heartbeat until
 * the outbound channel lands. The caller wraps this in the transaction that
 * consumes the code.
 */
export function createPairedHost(
  app: FastifyInstance,
  input: Omit<RegisterAgentInput, "wantsMachineCredential">,
  peer: string | null = null,
  opts?: { approved?: boolean },
): HostRegistration {
  const id = crypto.randomUUID();
  app.db
    .insert(hosts)
    .values({
      id,
      name: input.name?.trim() || input.hostname,
      origin: "enrolled",
      agentMetadata: buildAgentMetadata(input),
      platform: input.platform ?? null,
      approvedAt: opts?.approved !== false ? new Date() : null,
    })
    .run();
  recordHostIdentityEvent(app, id, "paired", peer);
  return { ...issueSession(app, id), machineCredential: issueMachineCredential(app, id) };
}

/**
 * Issue #3438 — re-pairs an existing host in place from a host-bound pairing
 * code. Issues a fresh session and machine credential, clears any revocation,
 * and drops the displaced credential immediately (no grace slot) so the old
 * agent is rejected on its next renewal. Preserves the operator-configured
 * host name. Returns null if the host no longer exists or is local.
 */
export function rePairHost(
  app: FastifyInstance,
  hostId: string,
  input: Omit<RegisterAgentInput, "wantsMachineCredential">,
  peer: string | null = null,
): HostRegistration | null {
  const row = getHostRow(app, hostId);
  if (!row || row.id === LOCAL_HOST_ID) return null;
  const hadLiveIdentity = hasLiveMachineIdentity(row);
  app.db
    .update(hosts)
    .set({
      agentMetadata: buildAgentMetadata(input, row),
      ...(input.platform ? { platform: input.platform } : {}),
    })
    .where(eq(hosts.id, hostId))
    .run();
  recordHostIdentityEvent(app, hostId, "paired", peer);
  if (hadLiveIdentity) {
    recordHostIdentityEvent(app, hostId, "replaced", peer);
  }
  return {
    ...issueSession(app, hostId),
    machineCredential: issueMachineCredential(app, hostId, { noGrace: true }),
  };
}

/**
 * Issue #2449 — a retried pairing redeem whose response was lost: the host
 * already exists, so hand the Helper a fresh session and credential for the
 * SAME identity. Refuses a revoked, unknown or already-renewed identity (the
 * Helper evidently received the first response and is using it).
 */
export function reissuePairedIdentity(
  app: FastifyInstance,
  hostId: string,
  peer: string | null = null,
): HostRegistration | null {
  const row = getHostRow(app, hostId);
  if (!row || row.id === LOCAL_HOST_ID || row.machineCredentialRevokedAt) return null;
  if (!row.machineCredentialEnc || row.machineCredentialRotatedAt) return null;
  // Overwrite rather than rotate: the credential the Helper never received is
  // simply discarded, no grace slot, so any number of lost responses converge.
  const credential = crypto.randomBytes(32).toString("hex");
  app.db
    .update(hosts)
    .set({
      machineCredentialEnc: app.encryption.encryptString(credential),
      machineCredentialExpiresAt: new Date(Date.now() + MACHINE_CREDENTIAL_TTL_MS),
    })
    .where(eq(hosts.id, hostId))
    .run();
  recordHostIdentityEvent(app, hostId, "paired", peer);
  return { ...issueSession(app, hostId), machineCredential: credential };
}

/**
 * Issue #2568 — a fresh machine credential for a host: the first one (a
 * pairing) or a replacement on re-pair. Returned in plaintext exactly once; stored
 * encrypted. A live previous credential moves to the grace slot (see below).
 */
function issueMachineCredential(
  app: FastifyInstance,
  hostId: string,
  opts: { noGrace?: boolean } = {},
): string {
  const credential = crypto.randomBytes(32).toString("hex");
  // A still-live credential keeps its grace slot, so an agent whose
  // credential was replaced converges onto the new one at its next renewal
  // instead of being 401-ed permanently. Re-pairing (noGrace) is an explicit
  // operator action that must disconnect the old agent immediately.
  //
  // No path reaches here with a live credential any more: the per-host token
  // claim is gone (#3617), a pairing creates a fresh row and a re-pair passes
  // noGrace. So the grace copy and the rotation stamp below
  // are always written empty from here; #3507 moved the `replaced` event to
  // `rePairHost`, where a live identity is replaced in place. The grace slot
  // itself is untouched by this — a renewal rotates the credential and keeps
  // the previous one valid (see renewMachineCredential).
  const existing = getHostRow(app, hostId);
  const prevEnc =
    !opts.noGrace && existing && hasLiveMachineIdentity(existing)
      ? existing.machineCredentialEnc
      : null;
  // An expired credential is already dead (renewMachineCredential rejects the
  // row), so it must not be revived into the grace slot.
  const replacesLive = prevEnc !== null;
  app.db
    .update(hosts)
    .set({
      machineCredentialEnc: app.encryption.encryptString(credential),
      machineCredentialPrevEnc: prevEnc,
      machineCredentialRotatedAt: replacesLive ? new Date() : null,
      machineCredentialExpiresAt: new Date(Date.now() + MACHINE_CREDENTIAL_TTL_MS),
      machineCredentialRevokedAt: null,
    })
    .where(eq(hosts.id, hostId))
    .run();
  return credential;
}

function safeMatch(app: FastifyInstance, presented: string, enc: string | null): boolean {
  if (!enc) return false;
  try {
    // Both sides are server-minted 64-char hex (see crypto-utils.ts).
    return timingSafeTokenMatch(presented, app.encryption.decryptString(enc));
  } catch (err) {
    app.log.warn({ err }, "[host-registry] machine credential failed to decrypt; non-match");
    return false;
  }
}

/**
 * Issue #2568 — re-registration with a stored identity. Matched by host id;
 * on success issues a fresh session and rotates the credential, returning the
 * new one.
 *
 * Presenting the CURRENT credential rotates it: the old one becomes the
 * previous credential, accepted for a grace period. Presenting the PREVIOUS
 * credential means the agent never saw the rotation's response: the already
 * -issued current credential is returned again (not rotated further), so the
 * retry converges instead of chasing its own tail. Null on any mismatch — an
 * unknown host, a revoked or expired credential — and the caller 401s.
 */
export function renewMachineCredential(
  app: FastifyInstance,
  hostId: string,
  presented: string,
  input: Pick<
    RegisterAgentInput,
    "hostname" | "name" | "platform" | "capabilities" | "machineFingerprint"
  >,
): HostRegistration | null {
  const row = getHostRow(app, hostId);
  if (!row || row.id === LOCAL_HOST_ID || !hasLiveMachineIdentity(row)) return null;
  // hasLiveMachineIdentity proved the credential is present.
  if (!row.machineCredentialEnc) return null;
  // Evaluate both so timing does not reveal which slot matched.
  const isCurrent = safeMatch(app, presented, row.machineCredentialEnc);
  const prevLive =
    row.machineCredentialRotatedAt !== null &&
    Date.now() - row.machineCredentialRotatedAt.getTime() < MACHINE_CREDENTIAL_GRACE_MS;
  const isPrev = safeMatch(app, presented, prevLive ? row.machineCredentialPrevEnc : null);
  if (!isCurrent && !isPrev) return null;

  const selfReport = {
    agentMetadata: buildAgentMetadata(input, row),
    ...(input.platform ? { platform: input.platform } : {}),
  };
  const expiresAt = new Date(Date.now() + MACHINE_CREDENTIAL_TTL_MS);
  let credential: string;
  if (isCurrent) {
    credential = crypto.randomBytes(32).toString("hex");
    app.db
      .update(hosts)
      .set({
        ...selfReport,
        machineCredentialEnc: app.encryption.encryptString(credential),
        machineCredentialPrevEnc: row.machineCredentialEnc,
        machineCredentialRotatedAt: new Date(),
        machineCredentialExpiresAt: expiresAt,
      })
      .where(eq(hosts.id, hostId))
      .run();
  } else {
    credential = app.encryption.decryptString(row.machineCredentialEnc);
    app.db
      .update(hosts)
      // Slide the grace window: a stale holder that keeps presenting stays valid.
      .set({
        ...selfReport,
        machineCredentialRotatedAt: new Date(),
        machineCredentialExpiresAt: expiresAt,
      })
      .where(eq(hosts.id, hostId))
      .run();
    // Info, not warn: a lost renewal response produces the same line legitimately.
    app.log.info({ hostId }, "[host-registry] renewal accepted via the grace credential");
  }
  return { ...issueSession(app, hostId), machineCredential: credential };
}

export type MachineCredentialCheck = "ok" | "revoked" | "invalid";

/**
 * Issue #2450 — read-only check of a presented machine credential, for the
 * outbound agent channel's handshake. Unlike renewMachineCredential it never
 * rotates or slides anything: a connection that drops and redials must not
 * churn the credential. Accepts the current credential and a still-graced
 * previous one; "revoked" is reported separately so the agent can stop
 * retrying a dead identity at full rate.
 */
export function checkMachineCredential(
  app: FastifyInstance,
  hostId: string,
  presented: string,
): MachineCredentialCheck {
  const row = getHostRow(app, hostId);
  if (!row || row.id === LOCAL_HOST_ID) return "invalid";
  if (row.machineCredentialRevokedAt) return "revoked";
  if (!row.machineCredentialEnc) return "invalid";
  if (!row.machineCredentialExpiresAt || row.machineCredentialExpiresAt.getTime() <= Date.now()) {
    return "invalid";
  }
  const isCurrent = safeMatch(app, presented, row.machineCredentialEnc);
  const prevLive =
    row.machineCredentialRotatedAt !== null &&
    Date.now() - row.machineCredentialRotatedAt.getTime() < MACHINE_CREDENTIAL_GRACE_MS;
  const isPrev = safeMatch(app, presented, prevLive ? row.machineCredentialPrevEnc : null);
  return isCurrent || isPrev ? "ok" : "invalid";
}

/**
 * Issue #2568 — final revocation of a host's machine identity. Drops the
 * credential, its grace copy and the live session, and marks the row revoked.
 * The agent gets 401 on its next renewal; re-pairing is the way back.
 * Returns false for an unknown host.
 */
export function revokeMachineIdentity(
  app: FastifyInstance,
  hostId: string,
  peer: string | null = null,
): boolean {
  const now = new Date();
  const revoked = app.db.transaction((tx) => {
    const updated = tx
      .update(hosts)
      .set({
        machineCredentialEnc: null,
        machineCredentialPrevEnc: null,
        machineCredentialRotatedAt: null,
        machineCredentialExpiresAt: null,
        machineCredentialRevokedAt: now,
        sessionIdEnc: null,
        sessionExpiresAt: null,
      })
      .where(and(eq(hosts.id, hostId), ne(hosts.id, LOCAL_HOST_ID)))
      .returning()
      .all();
    if (updated.length === 0) return false;
    // Invalidate any pending host-bound re-pair codes issued before this
    // revoke so a pre-existing bearer code cannot re-arm a revoked host.
    tx.update(hostPairings)
      .set({ revokedAt: now, codeHash: null })
      .where(
        and(
          eq(hostPairings.targetHostId, hostId),
          isNull(hostPairings.redeemedAt),
          isNull(hostPairings.revokedAt),
        ),
      )
      .run();
    return true;
  });
  if (!revoked) return false;
  recordHostIdentityEvent(app, hostId, "revoked", peer);
  return true;
}

const IDENTITY_REPLACEMENT_WINDOW_MS = 30 * 86_400_000;
const IDENTITY_EVENTS_MAX = 100;
// Null-host events (pre-host `code_minted` audit rows) are shared fleet-wide
// rather than per-host, so a single automation run over >100 hosts would evict
// its own audit trail under the per-host 100 cap.
const NULL_HOST_IDENTITY_EVENTS_MAX = 1000;

export interface HostIdentityEventSummary {
  id: number;
  hostId: string | null;
  kind: HostIdentityEventKind;
  at: string;
  peer: string | null;
  label: string | null;
  acknowledgedAt: string | null;
}

/**
 * Issue #3435 — appends one host identity lifecycle event. Never stores any
 * credential, token, or code.
 */
export function recordHostIdentityEvent(
  app: FastifyInstance,
  hostId: string | null,
  kind: HostIdentityEventKind,
  peer: string | null = null,
  label: string | null = null,
): void {
  app.db
    .insert(hostIdentityEvents)
    .values({
      hostId,
      kind,
      at: new Date(),
      peer: peer || null,
      label: label || null,
    })
    .run();
  if (hostId === null) {
    const keepSubquery = app.db
      .select({ id: hostIdentityEvents.id })
      .from(hostIdentityEvents)
      .where(isNull(hostIdentityEvents.hostId))
      .orderBy(desc(hostIdentityEvents.at), desc(hostIdentityEvents.id))
      .limit(NULL_HOST_IDENTITY_EVENTS_MAX);
    app.db
      .delete(hostIdentityEvents)
      .where(
        and(isNull(hostIdentityEvents.hostId), notInArray(hostIdentityEvents.id, keepSubquery)),
      )
      .run();
    return;
  }
  // Keep at most IDENTITY_EVENTS_MAX rows per host so the table stays bounded,
  // while preserving unacknowledged `replaced` events so the replacement alert
  // cannot be silently evicted by subsequent activity.
  const keepSubquery = app.db
    .select({ id: hostIdentityEvents.id })
    .from(hostIdentityEvents)
    .where(eq(hostIdentityEvents.hostId, hostId))
    .orderBy(desc(hostIdentityEvents.at), desc(hostIdentityEvents.id))
    .limit(IDENTITY_EVENTS_MAX);
  app.db
    .delete(hostIdentityEvents)
    .where(
      and(
        eq(hostIdentityEvents.hostId, hostId),
        notInArray(hostIdentityEvents.id, keepSubquery),
        or(ne(hostIdentityEvents.kind, "replaced"), isNotNull(hostIdentityEvents.acknowledgedAt)),
      ),
    )
    .run();
}

/**
 * Issue #3435 — returns the host's identity events, newest first, capped at 100.
 */
export function listHostIdentityEvents(
  app: FastifyInstance,
  hostId: string,
): HostIdentityEventSummary[] {
  const rows = app.db
    .select()
    .from(hostIdentityEvents)
    .where(eq(hostIdentityEvents.hostId, hostId))
    .orderBy(desc(hostIdentityEvents.at), desc(hostIdentityEvents.id))
    .limit(IDENTITY_EVENTS_MAX)
    .all();
  return rows.map((row) => ({
    id: row.id,
    hostId: row.hostId,
    kind: row.kind,
    at: row.at.toISOString(),
    peer: row.peer ?? null,
    label: row.label ?? null,
    acknowledgedAt: row.acknowledgedAt ? row.acknowledgedAt.toISOString() : null,
  }));
}

/**
 * Issue #3435 — newest unacknowledged `replaced` event within 30 days per host.
 */
export function listRecentIdentityReplacements(
  app: FastifyInstance,
): Map<string, HostRecentIdentityReplacement> {
  const cutoff = new Date(Date.now() - IDENTITY_REPLACEMENT_WINDOW_MS);
  const rows = app.db
    .select()
    .from(hostIdentityEvents)
    .where(
      and(
        isNotNull(hostIdentityEvents.hostId),
        eq(hostIdentityEvents.kind, "replaced"),
        isNull(hostIdentityEvents.acknowledgedAt),
        gte(hostIdentityEvents.at, cutoff),
      ),
    )
    .orderBy(desc(hostIdentityEvents.at), desc(hostIdentityEvents.id))
    .all();
  const byHost = new Map<string, HostRecentIdentityReplacement>();
  for (const row of rows) {
    if (!row.hostId) continue;
    if (!byHost.has(row.hostId)) {
      byHost.set(row.hostId, {
        id: row.id,
        at: row.at.toISOString(),
        peer: row.peer ?? null,
      });
    }
  }
  return byHost;
}

/**
 * Issue #3441 — newest enrollment/pairing peer address for each host awaiting
 * approval, read from `host_identity_events`.
 */
export function listPendingEnrollmentPeers(app: FastifyInstance): Map<string, string | null> {
  const pendingRows = app.db
    .select({ id: hosts.id })
    .from(hosts)
    .where(and(ne(hosts.id, LOCAL_HOST_ID), isNull(hosts.approvedAt)))
    .all();
  const byHost = new Map<string, string | null>();
  if (pendingRows.length === 0) return byHost;
  const ids = pendingRows.map((r) => r.id);
  const events = app.db
    .select()
    .from(hostIdentityEvents)
    .where(
      and(
        inArray(hostIdentityEvents.hostId, ids),
        or(eq(hostIdentityEvents.kind, "enrolled"), eq(hostIdentityEvents.kind, "paired")),
      ),
    )
    .orderBy(desc(hostIdentityEvents.at), desc(hostIdentityEvents.id))
    .all();
  for (const ev of events) {
    if (!ev.hostId || byHost.has(ev.hostId)) continue;
    byHost.set(ev.hostId, ev.peer ?? null);
  }
  return byHost;
}

/**
 * Issue #3435 — marks all open `replaced` events for a host as acknowledged.
 */
export function acknowledgeHostIdentityReplacements(app: FastifyInstance, hostId: string): void {
  app.db
    .update(hostIdentityEvents)
    .set({ acknowledgedAt: new Date() })
    .where(
      and(
        eq(hostIdentityEvents.hostId, hostId),
        eq(hostIdentityEvents.kind, "replaced"),
        isNull(hostIdentityEvents.acknowledgedAt),
      ),
    )
    .run();
}

// Shared by rotateSession (below) and verifyHostSession — the read-only
// "does this hostId+sessionId match a live, unexpired session" check, with
// no side effects. Returns null on any mismatch (unknown hostId, no session
// on that row, a stale/wrong session id, or a session id that matches but
// has already expired — the TTL must actually bound a leaked credential,
// not just be advisory).
function findLiveSession(
  app: FastifyInstance,
  hostId: string,
  presentedSessionId: string,
): HostRow | null {
  const row = getHostRow(app, hostId);
  if (!row || !row.sessionIdEnc) return null;
  const decrypted = app.encryption.decryptString(row.sessionIdEnc);
  // Issue #1059 — both sides are fixed-length (server-issued sessionId vs
  // inbound bearer) — see crypto-utils.ts for the full constraint.
  if (!timingSafeTokenMatch(presentedSessionId, decrypted)) return null;
  if (!row.sessionExpiresAt || row.sessionExpiresAt.getTime() <= Date.now()) return null;
  return row;
}

/**
 * Records an agent's self-report on an EXISTING row, without touching its
 * session credential (issue #1721 / roadmap 8.7).
 *
 * The renewal path (routes/enrollment.ts) re-presents the agent's current
 * session id to get a fresh secret before its TTL expires; it used to
 * ignore the registration body's self-report entirely, which meant the
 * platform could never be refreshed on a host that was already enrolled.
 * This is the seam that lets it be: the self-report is informational
 * state, so it is written on its own, independently of the credential
 * rotation.
 *
 * A field the caller does NOT supply is left exactly as it was — an
 * older agent build that reports no platform must not ERASE the platform a
 * newer build recorded earlier.
 */
export function recordHostSelfReport(
  app: FastifyInstance,
  hostId: string,
  report: { platform?: string },
): void {
  const patch: { platform?: string } = {};
  if (report.platform !== undefined && report.platform !== "") patch.platform = report.platform;
  if (Object.keys(patch).length === 0) return;
  app.db.update(hosts).set(patch).where(eq(hosts.id, hostId)).run();
}

/** What a reported platform must look like to be stored: `process.platform`
 * values are short lowercase tokens ("linux", "darwin", "win32", "freebsd"). */
const REPORTED_PLATFORM = /^[a-z0-9_-]{1,32}$/;

/**
 * Fills `hosts.platform` from a capacity report, for a host that never
 * enrolled (a host added by hand has no session, so `recordHostSelfReport`
 * never runs for it and its platform stayed NULL even though every heartbeat
 * sweep receives it).
 *
 * Only an EMPTY platform (null, or the empty string the registry treats as
 * "unreported") is filled: an enrolled agent's own self-report stays
 * authoritative, and a later report never rewrites it. The value comes from a
 * REMOTE host, so anything that is not a short lowercase token is ignored.
 * Returns whether the row was changed.
 */
export function fillHostPlatformIfUnset(
  app: FastifyInstance,
  hostId: string,
  platform: unknown,
): boolean {
  if (typeof platform !== "string" || !REPORTED_PLATFORM.test(platform)) return false;
  const result = app.db
    .update(hosts)
    .set({ platform })
    .where(and(eq(hosts.id, hostId), or(isNull(hosts.platform), eq(hosts.platform, ""))))
    .run();
  return result.changes > 0;
}

/**
 * D2 — renewal. The agent re-authenticates with its own CURRENT session id
 * (not the bootstrap token) to get a fresh secret before TTL expiry. Returns
 * null on any mismatch — the caller (routes/enrollment.ts) responds 401, and
 * the agent's own retry logic (agent-enrollment.ts) treats that as a rejected
 * identity and stops until it is re-paired; a transient failure makes it
 * re-register with the machine identity it still holds.
 */
export function rotateSession(
  app: FastifyInstance,
  hostId: string,
  presentedSessionId: string,
): HostRegistration | null {
  const row = findLiveSession(app, hostId, presentedSessionId);
  if (!row) return null;
  return issueSession(app, hostId);
}

/**
 * Issue #248 / roadmap 7.3 — the read-only counterpart to rotateSession,
 * used by the deregister endpoint. A deregister call only needs to prove
 * "I hold this host's current session," never to mint a new one — issuing a
 * fresh session on a call whose whole point is "I'm shutting down" would be
 * pointless and would just leave a credential nothing will ever use.
 */
export function verifyHostSession(
  app: FastifyInstance,
  hostId: string,
  presentedSessionId: string,
): boolean {
  return findLiveSession(app, hostId, presentedSessionId) !== null;
}

/**
 * Issue #248 / roadmap 7.3 (Hermes review, PR #530) — revokes a host's
 * session credential outright, called on deregister after verifyHostSession
 * confirms the caller holds it. This is free: a self-registered agent holds a
 * machine identity and re-establishes a brand-new session from it on its very
 * next boot (agent-enrollment.ts), so nothing depends on the outgoing session
 * staying valid. Without this, a session that just told the primary "I'm going
 * away" would otherwise remain a valid inbound Bearer credential for up to its
 * full 24h TTL.
 *
 * Note this makes POST /api/internal/deregister non-idempotent: a second
 * call with the same (now-cleared) sessionId 401s via verifyHostSession
 * rather than repeating the prior 204 (independent review, PR #530). Not a
 * problem today — agent-enrollment.ts's callDeregister is a single
 * best-effort fetch with no retry — but worth remembering if retry logic
 * is ever added there, so a retried-but-actually-successful deregister
 * doesn't get logged as a failure.
 */
export function clearHostSession(app: FastifyInstance, hostId: string): void {
  app.db
    .update(hosts)
    .set({ sessionIdEnc: null, sessionExpiresAt: null })
    .where(eq(hosts.id, hostId))
    .run();
}

/** Every project row on a host. */
export function listHostProjects(app: FastifyInstance, hostId: string) {
  return app.db.select().from(projects).where(eq(projects.hostId, hostId)).all();
}

/** Every session row of a project. */
export function listProjectSessions(app: FastifyInstance, projectId: number) {
  return app.db.select().from(sessions).where(eq(sessions.projectId, projectId)).all();
}

/** Every session row recorded as placed on this host, whatever its project. */
export function listSessionsPlacedOnHost(app: FastifyInstance, hostId: string) {
  return app.db.select().from(sessions).where(eq(sessions.hostId, hostId)).all();
}

/** Delete project rows (their sessions go with them via ON DELETE CASCADE). */
export function deleteProjectRows(app: FastifyInstance, projectIds: number[]): void {
  for (const id of projectIds) {
    app.db.delete(projects).where(eq(projects.id, id)).run();
  }
}
