import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import { PICKED_PORT_ENV_KEY } from "./session-env-keys.js";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { previews, projectPreviewTargets, projects, sessions } from "../db/schema.js";
import { resolveSessionHostId } from "./session-live-info.js";

// Never a decodable/encoded target (see schema.ts) — an opaque random slug,
// used verbatim as the "preview-<slug>" DNS label. crypto.randomUUID()'s
// 36-char hex+hyphen form fits well inside the 63-char DNS-label limit and
// never starts/ends with a hyphen, so it's always a valid label as-is —
// same generator host-registry.ts already uses for host ids.
function newSlug(): string {
  return crypto.randomUUID();
}

export interface PreviewSummary {
  slug: string;
  kind: "project" | "external" | "target";
  targetId?: string | null;
  projectId: number | null;
  externalUrl: string | null;
  /** The session serving this preview (issue #2007); null when unbound. */
  sessionId: number | null;
  /** A branch preview's dev-server port (issues #2016/#2018); null otherwise. */
  upstreamPort: number | null;
  createdAt: Date;
  /** A branch preview's own branch, set here from its row; for the
   * project-checkout preview it is derived by the route (the registry stays
   * a pure table view). */
  branch?: string | null;
  /** #3003 — a preview of a running service's port, opened from the Browser
   * pane's quick pick (`getOrCreatePortPreview`). It serves no branch of its
   * own, so it is never a branch preview. */
  portPreview?: true;
}

type PreviewRow = typeof previews.$inferSelect;

/** The `previews.branch` sentinel for the project-checkout preview (schema.ts). */
export const CHECKOUT_BRANCH = "";

/**
 * Holds for a `sessions` row that is not bound to a branch preview. Such a
 * session listens on a port Mullion picked for that one start, so it is never
 * the project's dev server (#4840). `port:` rows are port previews, not branches.
 */
export const notServingBranchPreview = sql`not exists (
  select 1 from ${previews}
  where ${previews.sessionId} = ${sessions.id} and ${previews.kind} = 'project'
    and ${previews.branch} <> ${CHECKOUT_BRANCH} and ${previews.branch} not like 'port:%'
)`;

/** One value of a session's `env` column, null when the column is not JSON: a
 * corrupt row must not fail the whole query (`parseEnvColumn` tolerates it). */
export function sessionEnvValue(key: string) {
  return sql<
    string | null
  >`case when json_valid(${sessions.env}) then json_extract(${sessions.env}, ${`$.${key}`}) end`;
}

/** As `notServingBranchPreview`, for a direct dock start on a port Mullion
 * picked (`MULLION_PICKED_PORT`, session-env-keys.ts). */
export const notOnPickedPort = sql`${sessionEnvValue(PICKED_PORT_ENV_KEY)} is null`;

/**
 * #3003 — the `previews.branch` key of a running service's port preview,
 * `port:<n>`. A colon cannot appear in a git ref name, so it never collides
 * with a branch preview's own branch.
 */
export function portPreviewBranch(port: number): string {
  return `port:${port}`;
}

/** Whether a `previews.branch` value is a port preview's key, not a branch. */
export function isPortPreviewBranch(branch: string | null | undefined): boolean {
  return typeof branch === "string" && /^port:\d{1,5}$/.test(branch);
}

/** Targetless conflict handling supports SQLite's partial project index.
 * A conflict may also be on the random slug: only accept an existing row
 * for this project/branch, otherwise retry with a fresh slug. */
export class PreviewSlugAllocationError extends Error {
  constructor() {
    super("Could not allocate a unique preview slug");
    this.name = "PreviewSlugAllocationError";
  }
}

function ensureProjectPreviewRow(
  app: FastifyInstance,
  projectId: number,
  branch: string,
): PreviewRow {
  for (let attempt = 0; attempt < 3; attempt++) {
    app.db
      .insert(previews)
      .values({ slug: newSlug(), kind: "project", projectId, branch })
      .onConflictDoNothing()
      .run();
    const row = app.db
      .select()
      .from(previews)
      .where(
        and(
          eq(previews.kind, "project"),
          eq(previews.projectId, projectId),
          eq(previews.branch, branch),
        ),
      )
      .get();
    if (row) return row;
  }
  throw new PreviewSlugAllocationError();
}

function toSummary(row: PreviewRow): PreviewSummary {
  return {
    slug: row.slug,
    kind: row.kind,
    ...(row.kind === "target" ? { targetId: row.targetId } : {}),
    projectId: row.projectId,
    externalUrl: row.externalUrl,
    sessionId: row.sessionId,
    upstreamPort: row.upstreamPort,
    createdAt: row.createdAt,
    ...(isPortPreviewBranch(row.branch)
      ? { portPreview: true as const }
      : row.branch !== CHECKOUT_BRANCH
        ? { branch: row.branch }
        : {}),
  };
}

export class UnknownProjectError extends Error {
  constructor(projectId: number) {
    super(`Unknown project ${projectId}`);
    this.name = "UnknownProjectError";
  }
}

/**
 * Idempotent by projectId: a project has at most one checkout preview row
 * (`branch = ''` — the `previews_project_id_branch_unique` index in
 * schema.ts enforces this),
 * so re-opening the same project's browser pane reuses its existing slug —
 * and therefore its existing "preview-<slug>" subdomain — rather than
 * minting a fresh one on every open.
 */
export function getOrCreateProjectPreview(
  app: FastifyInstance,
  projectId: number,
  sessionId?: number,
): PreviewSummary {
  const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
  if (!project) throw new UnknownProjectError(projectId);

  // An upsert, not select-then-insert: two concurrent opens of the same
  // brand-new project's browser pane must not race the
  // previews_project_id_branch_unique index — select-then-insert lets both sides
  // miss the not-yet-existing row and then have the loser's insert throw
  // (PR #43 review). onConflictDoNothing makes the losing insert a no-op
  // instead, so the helper always finds a row afterward regardless of
  // which side actually created it.
  let row = ensureProjectPreviewRow(app, projectId, CHECKOUT_BRANCH);

  // Issue #2007 — bind the session serving this preview. Only a session of
  // THIS project counts; anything else is ignored rather than rejected, since
  // the binding is a best-effort hint for the branch and must never fail the
  // dev-server accept that calls this.
  if (sessionId !== undefined) {
    const [session] = app.db
      .select({ projectId: sessions.projectId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .all();
    if (session?.projectId === projectId && !holdsOtherHostBinding(app, row, sessionId)) {
      app.db.update(previews).set({ sessionId }).where(eq(previews.slug, row.slug)).run();
      row = { ...row, sessionId };
    }
  }

  return toSummary(row);
}

/**
 * Whether the preview is already bound to a live session on a different host
 * than `sessionId`'s. The checkout preview is one row per project, so a later
 * accept from a session elsewhere must not repoint an open preview at another
 * machine: the preview keeps its original target until that session is gone.
 */
function holdsOtherHostBinding(app: FastifyInstance, row: PreviewRow, sessionId: number): boolean {
  if (row.sessionId === null || row.sessionId === sessionId) return false;
  const rows = app.db
    .select()
    .from(sessions)
    .where(inArray(sessions.id, [row.sessionId, sessionId]))
    .all();
  const current = rows.find((s) => s.id === row.sessionId);
  const incoming = rows.find((s) => s.id === sessionId);
  if (!current || !incoming || current.status !== "active") return false;
  return resolveSessionHostId(app, current) !== resolveSessionHostId(app, incoming);
}

/** The branch preview row for (project, branch), if one was ever created. */
export function findBranchPreview(
  app: FastifyInstance,
  projectId: number,
  branch: string,
): PreviewSummary | undefined {
  const [row] = app.db
    .select()
    .from(previews)
    .where(and(eq(previews.projectId, projectId), eq(previews.branch, branch)))
    .all();
  return row ? toSummary(row) : undefined;
}

/**
 * Issues #2016/#2018 — the (project, branch) preview row, created unbound if
 * missing. Same upsert shape as getOrCreateProjectPreview; the session and
 * port are bound separately (bindBranchPreview) once the dock session that
 * serves it exists. Callers own the project/branch validation
 * (services/branch-preview.ts).
 */
export function upsertBranchPreview(
  app: FastifyInstance,
  projectId: number,
  branch: string,
): PreviewSummary {
  if (branch === CHECKOUT_BRANCH) throw new Error("a branch preview needs a branch");
  return toSummary(ensureProjectPreviewRow(app, projectId, branch));
}

/**
 * #3003 — the preview of a running service's port (a Dock command's detected
 * dev server, a Compose service's published port), created on first pick and
 * reused after, one per (project, port). `sessionId` is the Dock session
 * serving it (its host is where the port is), or null for a Compose service,
 * which is only discovered on the project's own, local host. The caller
 * derives the port from its own live discovery, never from a request.
 */
export function getOrCreatePortPreview(
  app: FastifyInstance,
  projectId: number,
  port: number,
  sessionId: number | null,
): PreviewSummary {
  const row = ensureProjectPreviewRow(app, projectId, portPreviewBranch(port));
  if (row.upstreamPort === port && row.sessionId === sessionId) return toSummary(row);
  const [bound] = app.db
    .update(previews)
    .set({ upstreamPort: port, sessionId })
    .where(eq(previews.slug, row.slug))
    .returning()
    .all();
  return toSummary(bound);
}

export function bindBranchPreview(
  app: FastifyInstance,
  slug: string,
  binding: { sessionId: number; upstreamPort: number },
): PreviewSummary | undefined {
  const [row] = app.db
    .update(previews)
    .set(binding)
    .where(eq(previews.slug, slug))
    .returning()
    .all();
  return row ? toSummary(row) : undefined;
}

/**
 * Every port a branch preview currently holds on `hostId` — what a new one on
 * that host must avoid. A port belongs to the host of the session bound to
 * the preview, so the same number on two hosts is no conflict. A row with no
 * bound session holds nothing on any host. Not a full cross-session
 * inventory: only ports Mullion itself handed to branch previews.
 */
export function listUpstreamPorts(app: FastifyInstance, hostId: string): Set<number> {
  const rows = app.db
    .select({
      port: previews.upstreamPort,
      sessionProjectId: sessions.projectId,
      sessionHostId: sessions.hostId,
    })
    .from(previews)
    .innerJoin(sessions, eq(sessions.id, previews.sessionId))
    .where(isNotNull(previews.upstreamPort))
    .all();
  const ports = new Set<number>();
  for (const r of rows) {
    if (r.port === null) continue;
    const owner = resolveSessionHostId(app, {
      projectId: r.sessionProjectId,
      hostId: r.sessionHostId,
    });
    if (owner === hostId) ports.add(r.port);
  }
  return ports;
}

// One row per registered URL (see schema.ts) — unlike the project case above,
// re-submitting the same URL isn't deduplicated, since there's no natural
// unique key for "external" rows to upsert against (the same URL could
// legitimately back two independent panes with independent lifecycles).
export function createExternalPreview(app: FastifyInstance, url: string): PreviewSummary {
  const [created] = app.db
    .insert(previews)
    .values({ slug: newSlug(), kind: "external", externalUrl: url })
    .returning()
    .all();
  return toSummary(created);
}

export function getPreviewBySlug(app: FastifyInstance, slug: string): PreviewSummary | undefined {
  const [row] = app.db.select().from(previews).where(eq(previews.slug, slug)).all();
  return row ? toSummary(row) : undefined;
}

export function deletePreviewBySlug(app: FastifyInstance, slug: string): boolean {
  const deleted = app.db.delete(previews).where(eq(previews.slug, slug)).returning().all();
  return deleted.length > 0;
}

// Previews are host-global (no session/user scoping column exists on the
// table — see schema.ts), so this lists every preview registered on the
// host, newest first.
export function listPreviews(app: FastifyInstance): PreviewSummary[] {
  const rows = app.db.select().from(previews).orderBy(desc(previews.createdAt)).all();
  return rows.map(toSummary);
}

/** A configured target has its own stable origin, independent of branch slugs. */
export function getOrCreateTargetPreview(
  app: FastifyInstance,
  projectId: number,
  targetId: string,
): PreviewSummary {
  app.db
    .insert(previews)
    .values({ slug: newSlug(), kind: "target", projectId, targetId })
    .onConflictDoNothing({ target: previews.targetId })
    .run();
  const [row] = app.db.select().from(previews).where(eq(previews.targetId, targetId)).all();
  return toSummary(row);
}

export type PreviewTargetRow = typeof projectPreviewTargets.$inferSelect;

/** One configured preview target by id, or undefined. */
export function getPreviewTarget(
  app: FastifyInstance,
  targetId: string,
): PreviewTargetRow | undefined {
  return app.db
    .select()
    .from(projectPreviewTargets)
    .where(eq(projectPreviewTargets.id, targetId))
    .get();
}

/** The project's dev server URL plus its configured targets in order; undefined for an unknown project. */
export function readProjectPreviewTargets(
  app: FastifyInstance,
  projectId: number,
): { devServerUrl: string | null; targets: PreviewTargetRow[] } | undefined {
  const project = app.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) return undefined;
  return {
    devServerUrl: project.devServerUrl,
    targets: app.db
      .select()
      .from(projectPreviewTargets)
      .where(eq(projectPreviewTargets.projectId, projectId))
      .orderBy(asc(projectPreviewTargets.order))
      .all(),
  };
}

export interface PreviewTargetInput {
  id: string;
  name: string;
  destination: string;
  connectionOrigin: "project" | "primary";
}

/** Replace a project's targets and dev server URL in one transaction. */
export function saveProjectPreviewTargets(
  app: FastifyInstance,
  projectId: number,
  devServerUrl: string | null,
  targets: PreviewTargetInput[],
): void {
  const ids = new Set(targets.map((target) => target.id));
  app.db.transaction((tx) => {
    tx.update(projects).set({ devServerUrl }).where(eq(projects.id, projectId)).run();
    const old = tx
      .select()
      .from(projectPreviewTargets)
      .where(eq(projectPreviewTargets.projectId, projectId))
      .all();
    // Update in place: retained target IDs keep their existing preview slugs.
    old
      .filter((target) => !ids.has(target.id))
      .forEach((target) =>
        tx.delete(projectPreviewTargets).where(eq(projectPreviewTargets.id, target.id)).run(),
      );
    targets.forEach((target, order) =>
      tx
        .insert(projectPreviewTargets)
        .values({ ...target, projectId, order })
        .onConflictDoUpdate({ target: projectPreviewTargets.id, set: { ...target, order } })
        .run(),
    );
  });
}
