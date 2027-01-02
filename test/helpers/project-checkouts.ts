import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { hosts, projectCheckouts, projects } from "../../src/db/schema.js";

type Folders = Record<string, string>;
/** Which hosts of the map were auto-detected or cloned, and which were removed. */
type Notes = { auto?: string[]; managed?: string[]; declined?: string[] };

/** Replaces the project's folders on other hosts, whatever was stored before.
 * A host the test did not add is registered: the table needs its row. */
export function setHostCwds(
  app: Pick<FastifyInstance, "db">,
  projectId: number,
  folders: Folders | null | undefined,
  notes: Notes = {},
): void {
  const addedBy = (hostId: string) =>
    notes.managed?.includes(hostId) ? "managed" : notes.auto?.includes(hostId) ? "auto" : "user";
  const rows = [
    ...Object.entries(folders ?? {}).map(([hostId, cwd]) => ({ hostId, cwd })),
    ...(notes.declined ?? []).map((hostId) => ({ hostId, cwd: null })),
  ].map((row) => ({ projectId, addedBy: addedBy(row.hostId), ...row }) as const);
  app.db.delete(projectCheckouts).where(eq(projectCheckouts.projectId, projectId)).run();
  for (const row of rows) {
    app.db
      .insert(hosts)
      .values({ id: row.hostId, name: row.hostId, approvedAt: new Date() })
      .onConflictDoNothing()
      .run();
    app.db.insert(projectCheckouts).values(row).run();
  }
}

export type NewProject = typeof projects.$inferInsert & {
  hostCwds?: Folders | null;
  hostCwdsMeta?: Notes;
};

/** Inserts a project with its folders on other hosts; returns `[row]`. */
export function insertProject(
  app: Pick<FastifyInstance, "db">,
  values: NewProject,
): [typeof projects.$inferSelect] {
  const { hostCwds, hostCwdsMeta, ...columns } = values;
  const row = app.db.insert(projects).values(columns).returning().get();
  setHostCwds(app, row.id, hostCwds, hostCwdsMeta);
  return [row];
}
