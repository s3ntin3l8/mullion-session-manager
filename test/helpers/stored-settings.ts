import fs from "node:fs";
import Database from "better-sqlite3";
import { vi } from "vitest";
import type { FastifyInstance } from "fastify";

// The MULLION_TASK_* variables are copied into the settings once per database
// (#4986). A suite that builds several apps with different variables deletes the
// settings row between them; one that keeps its app uses these. No static `src/`
// import, for the same reason as in tasks-routes-harness.ts.

/** Puts the settings back to what a first start with this app's variables stores. */
export async function resetSettings(app: FastifyInstance): Promise<void> {
  const { settings } = await import("../../src/db/schema.js");
  const { upgradeStoredSettings } = await import("../../src/services/settings-upgrade.js");
  app.db.delete(settings).run();
  upgradeStoredSettings(app.db, app.log, app.config);
}

/** Stores Task Master settings, without the side effects of a PATCH. */
export async function storeTaskMaster(
  app: FastifyInstance,
  taskMaster: Record<string, unknown>,
): Promise<void> {
  const { settings } = await import("../../src/db/schema.js");
  const { deepMerge, getStoredSettings } = await import("../../src/services/settings.js");
  const data = JSON.stringify(deepMerge(getStoredSettings(app.db), { taskMaster }));
  app.db.update(settings).set({ data }).run();
}

/** A claim limit for this test. Unlike the setting it can be 0: nothing starts. */
export async function limitClaims(maxConcurrent: number): Promise<void> {
  const config = await import("../../src/services/task-config.js");
  vi.spyOn(config, "resolveTaskMasterConfig").mockRestore();
  const real = config.resolveTaskMasterConfig;
  vi.spyOn(config, "resolveTaskMasterConfig").mockImplementation((app) => ({
    ...real(app),
    maxConcurrent,
  }));
}

/** For a suite that changes BROWSER_ENABLED, DEVICE_EMULATOR_GPU or PROJECTS_ROOTS
 * between apps on one database: these are copied into this machine's host row
 * once too (#4988), so the next app copies them again. Call it before buildApp(). */
export function forgetHostSettings(): void {
  const file = process.env.DATABASE_URL!.replace(/^file:/, "");
  if (!fs.existsSync(file)) return;
  const db = new Database(file);
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'hosts'").get();
  if (table) db.prepare("UPDATE hosts SET settings = NULL").run();
  db.close();
}
