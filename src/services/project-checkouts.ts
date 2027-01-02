import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { hosts, projectCheckouts, projects } from "../db/schema.js";
import { MAX_HOST_CWDS } from "../shared/constants.js";
import { sameHostPath } from "../shared/host-path.js";
import type { HostCwdsMeta } from "../shared/types.js";

// A project's folders on hosts OTHER than its own (`projects.cwd` is the folder
// on `projects.hostId`): every read and write of `project_checkouts`.
//
// A row whose `cwd` is null is a host the user removed: auto-detect never adds
// it again, and it is no place to run anything. Only `meta.declined` shows it.

/** `app.db`, or a transaction on it. */
type Db = Pick<FastifyInstance["db"], "select" | "insert" | "update" | "delete">;
type Reader = Pick<FastifyInstance["db"], "select">;
type AppDb = Pick<FastifyInstance["db"], "transaction">;
type Row = typeof projectCheckouts.$inferSelect;
export type CheckoutSource = Row["addedBy"];

/** Host id -> folder. Null-prototype: the keys come from requests. */
export type HostFolders = Readonly<Record<string, string>>;

export interface ProjectCheckouts {
  folders: HostFolders;
  meta: HostCwdsMeta;
}

function toCheckouts(rows: Row[]): ProjectCheckouts {
  const folders = Object.create(null) as Record<string, string>;
  const meta: HostCwdsMeta = { auto: [], declined: [], managed: [] };
  for (const { hostId, cwd, addedBy } of rows) {
    if (cwd === null) meta.declined.push(hostId);
    else {
      Object.defineProperty(folders, hostId, { value: cwd, enumerable: true });
      // The column has no CHECK: an unknown value must not break every read.
      if (addedBy === "auto" || addedBy === "managed") meta[addedBy].push(hostId);
    }
  }
  return { folders, meta };
}

/** One project's folders on other hosts. */
export function getCheckouts(db: Reader, projectId: number): ProjectCheckouts {
  return toCheckouts(
    db.select().from(projectCheckouts).where(eq(projectCheckouts.projectId, projectId)).all(),
  );
}

/** Every project's folders, read at once: for a loop over projects. */
export function getAllCheckouts(db: Reader): (projectId: number) => ProjectCheckouts {
  const byProject = Map.groupBy(db.select().from(projectCheckouts).all(), (r) => r.projectId);
  return (projectId) => toCheckouts(byProject.get(projectId) ?? []);
}

/** The rows with `hostFolders` read for all of them at once, so that
 * `projectCwdOnHost` does not ask per project. */
export function withHostFolders<T extends { id: number }>(
  db: Reader,
  rows: T[],
): (T & { hostFolders: HostFolders })[] {
  const checkoutsOf = getAllCheckouts(db);
  return rows.map((row) => ({ ...row, hostFolders: checkoutsOf(row.id).folders }));
}

/** A project being created is on its own host, at a path nobody knows yet. Not
 * null: that means "not here" and would empty the placement preview. */
const PROJECT_PATH_UNKNOWN = "";

/** What `projectCwdOnHost` needs of a project. */
export interface LocatedProject {
  /** Absent only for a project that does not exist yet (the create preview),
   * which is on its own host and nowhere else. */
  id?: number;
  hostId: string;
  cwd?: string;
  /** Already read (`withHostFolders`). */
  hostFolders?: HostFolders;
}

/**
 * The project's folder ON a host, or null when it has none there. The one
 * answer to "may something of this project run on that host". Whether a host
 * without the folder is still a placement candidate is placement.ts's decision.
 */
export function projectCwdOnHost(
  db: Reader,
  project: LocatedProject,
  hostId: string,
): string | null {
  if (hostId === project.hostId) return project.cwd ?? PROJECT_PATH_UNKNOWN;
  if (project.hostFolders) return project.hostFolders[hostId] ?? null;
  if (project.id === undefined) return null;
  return getCheckouts(db, project.id).folders[hostId] ?? null;
}

function setRow(
  db: Db,
  projectId: number,
  hostId: string,
  cwd: string | null,
  addedBy: CheckoutSource,
): void {
  db.insert(projectCheckouts)
    .values({ projectId, hostId, cwd, addedBy })
    .onConflictDoUpdate({
      target: [projectCheckouts.projectId, projectCheckouts.hostId],
      set: { cwd, addedBy },
    })
    .run();
}

export type AddCheckoutResult =
  /** `cwd` is the folder the project has there now. */
  | { result: "added" | "exists" | "own-host"; cwd: string }
  | { result: "removed" | "limit" | "not-found" };

/**
 * Adds the project's folder on a host. What is stored by the time this runs
 * wins: a folder is never replaced (`exists`), and `auto` never adds a host the
 * user removed (`removed`); `user` and `managed` are explicit and do. A `user`
 * add of the folder already stored (also in another spelling) makes it theirs.
 */
export function addCheckout(
  db: AppDb,
  projectId: number,
  hostId: string,
  cwd: string,
  addedBy: CheckoutSource,
): AddCheckoutResult {
  return db.transaction((tx): AddCheckoutResult => {
    const project = tx.select().from(projects).where(eq(projects.id, projectId)).get();
    const host = tx.select({ id: hosts.id }).from(hosts).where(eq(hosts.id, hostId)).get();
    if (!project || !host) return { result: "not-found" };
    if (project.hostId === hostId) return { result: "own-host", cwd: project.cwd };
    const { folders, meta } = getCheckouts(tx, projectId);
    const stored = folders[hostId];
    if (stored !== undefined && !(addedBy === "user" && sameHostPath(stored, cwd))) {
      return { result: "exists", cwd: stored };
    }
    if (addedBy === "auto" && meta.declined.includes(hostId)) return { result: "removed" };
    if (stored === undefined && Object.keys(folders).length >= MAX_HOST_CWDS) {
      return { result: "limit" };
    }
    setRow(tx, projectId, hostId, stored ?? cwd, addedBy);
    return { result: "added", cwd: stored ?? cwd };
  });
}

/**
 * Stores the whole folder map a user saved; call it in the transaction that
 * writes the project. A host missing from the map counts as removed. Every
 * folder in it is now the user's, except an unchanged one Mullion cloned.
 *
 * Known edge: a folder added after the caller read the project is missing from
 * the posted map too, and so reads as removed. The dialog reads the project
 * again just before it saves, which leaves a moment.
 */
export function saveFolderMap(
  tx: Db,
  project: { id: number; hostId: string },
  map: Record<string, string>,
): void {
  const { folders, meta } = getCheckouts(tx, project.id);
  for (const hostId of Object.keys(folders)) {
    if (!Object.hasOwn(map, hostId)) setRow(tx, project.id, hostId, null, "user");
  }
  for (const [hostId, cwd] of Object.entries(map)) {
    if (hostId === project.hostId) continue;
    const keepsClone = folders[hostId] === cwd && meta.managed.includes(hostId);
    setRow(tx, project.id, hostId, cwd, keepsClone ? "managed" : "user");
  }
}

/**
 * Moves everything projects have on `fromId` to `toId`, the same machine under
 * a new id, in the caller's transaction. A folder already stored for `toId`
 * wins; for a project whose own host moves it becomes the project's `cwd`.
 * Returns the number of projects changed.
 */
export function moveCheckoutsToHost(tx: Db, fromId: string, toId: string): number {
  const at = (projectId: number, hostId: string) =>
    and(eq(projectCheckouts.projectId, projectId), eq(projectCheckouts.hostId, hostId));
  const owned = tx.select().from(projects).where(eq(projects.hostId, fromId)).all();
  for (const project of owned) {
    const cwd = projectCwdOnHost(tx, project, toId) ?? project.cwd;
    tx.update(projects).set({ hostId: toId, cwd }).where(eq(projects.id, project.id)).run();
    tx.delete(projectCheckouts).where(at(project.id, toId)).run();
  }
  const rows = tx
    .select({ projectId: projectCheckouts.projectId, hostId: projects.hostId, cwd: projects.cwd })
    .from(projectCheckouts)
    .innerJoin(projects, eq(projects.id, projectCheckouts.projectId))
    .where(eq(projectCheckouts.hostId, fromId))
    .all();
  for (const { projectId, ...project } of rows) {
    if (projectCwdOnHost(tx, { id: projectId, ...project }, toId) !== null) {
      tx.delete(projectCheckouts).where(at(projectId, fromId)).run();
    } else {
      tx.delete(projectCheckouts).where(at(projectId, toId)).run();
      tx.update(projectCheckouts).set({ hostId: toId }).where(at(projectId, fromId)).run();
    }
  }
  return owned.length + rows.length;
}

type MergeSide = { id: number; hostId: string; cwd: string };

/** The folders a project has after `duplicate` is merged into it: its own, and
 * the duplicate's for hosts it has none on. */
export function mergedFolders(db: Reader, survivor: MergeSide, duplicate: MergeSide): HostFolders {
  const merged = new Map([
    ...Object.entries(getCheckouts(db, duplicate.id).folders),
    ...Object.entries(getCheckouts(db, survivor.id).folders),
  ]);
  merged.delete(survivor.hostId);
  merged.set(duplicate.hostId, duplicate.cwd);
  return Object.fromEntries(merged);
}

/** Writes `mergedFolders` to the survivor; what it gains counts as the user's. */
export function mergeCheckouts(tx: Db, survivor: MergeSide, duplicate: MergeSide): void {
  const own = getCheckouts(tx, survivor.id).folders;
  for (const [hostId, cwd] of Object.entries(mergedFolders(tx, survivor, duplicate))) {
    if (own[hostId] === undefined || hostId === duplicate.hostId) {
      setRow(tx, survivor.id, hostId, cwd, "user");
    }
  }
}
