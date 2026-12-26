import crypto from "node:crypto";
import { freshBudget } from "./task-budget.js";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { devices, hosts, sessions, tasks, TASK_STATUSES } from "../db/schema.js";
import type { IosSimulator, SimulatorCatalog } from "./ios-simulators.js";

export { TASK_STATUSES };

/**
 * Insert demo task rows in one transaction (all or nothing: a throw on fixture
 * N, e.g. the unique (project_id, issue_number) index, leaves none behind).
 * `valuesFor` builds each row's insert values.
 */
export function insertDemoTasks(
  app: FastifyInstance,
  valuesFor: Array<Record<string, unknown>>,
): Array<typeof tasks.$inferSelect> {
  return app.db.transaction((tx) =>
    valuesFor.map((values) =>
      tx
        .insert(tasks)
        .values(values as typeof tasks.$inferInsert)
        .returning()
        .get(),
    ),
  );
}

/**
 * Give a demo task a running worker whose setup recipe failed (the
 * tasks-setup-failed scene). False when either row is missing.
 */
export function attachDemoFailedSetup(
  app: FastifyInstance,
  taskId: number,
  sessionId: number,
): boolean {
  return app.db.transaction((tx) => {
    const task = tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).get();
    const session = tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    if (!task || !session) return false;
    tx.update(sessions).set({ setupStatus: "failed" }).where(eq(sessions.id, sessionId)).run();
    // Stamped with the server's own clock, not the seed's fixed one: the task
    // watcher reads the budget from it and would fail the task, ending the session.
    const now = new Date();
    tx.update(tasks)
      .set({ sessionId, claimedAt: now, startedAt: now, ...freshBudget(now) })
      .where(eq(tasks.id, taskId))
      .run();
    return true;
  });
}

/**
 * Hold a demo task's review at the reviewer's usage limit (the
 * tasks-reviewer-limited scene): an ended Codex review session, named as the
 * held one. False when the task is missing.
 */
export function attachDemoLimitedReviewer(
  app: FastifyInstance,
  taskId: number,
  resetAt: Date,
): boolean {
  return app.db.transaction((tx) => {
    const task = tx.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) return false;
    const session = tx
      .insert(sessions)
      .values({
        projectId: task.projectId,
        command: "codex",
        cwd: "/tmp",
        name: `Task #${taskId} · review`,
        status: "killed",
        taskId,
      })
      .returning({ id: sessions.id })
      .get();
    tx.update(tasks)
      .set({
        reviewSessionId: session.id,
        reviewProviderLimitedSessionId: session.id,
        reviewProviderResetAt: resetAt,
      })
      .where(eq(tasks.id, taskId))
      .run();
    return true;
  });
}

// The Android virtual devices the demo's local host lists (`GET /api/avds`),
// so the Devices view's "Create an emulator" form has an existing AVD to pick
// (#3749). The first is the one the seeded emulator row runs. Names only: the
// demo has no Android SDK, and nothing here can create or boot one.
export const DEMO_AVDS: string[] = ["Pixel_8_API_35", "Pixel_6a_API_34", "Medium_Tablet_API_35"];

// Settings → Devices fixtures. The demo has no adb and no Xcode, so the local
// host answers `GET /api/simulators` (and its catalog) from these when
// MULLION_DEMO is set (services/device-host.ts), and the seed inserts the rows
// that name them. Timestamps are fixed so a baseline never moves with the clock.
export const DEMO_SIMULATORS: IosSimulator[] = [
  {
    udid: "6D1F3A52-8C47-4E0B-9A31-5B7E2C4D9F10",
    name: "iPhone 16 Pro",
    runtime: "iOS 18.2",
    state: "Booted",
    deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro",
    lastBootedAt: "2026-09-30T08:12:00Z",
  },
  {
    udid: "A83B7C19-2D5E-4F60-8B14-0E9D6A3C7F21",
    name: "iPad Pro 13-inch (M4)",
    runtime: "iOS 18.2",
    state: "Shutdown",
    deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M4-8GB",
    lastBootedAt: "2026-09-24T15:40:00Z",
  },
  {
    udid: "C4E92D08-7A13-4B5C-9E67-1F8A3D5B2C32",
    name: "iPhone 16",
    runtime: "iOS 18.2",
    state: "Shutdown",
    deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
  },
  {
    udid: "E1A5F6B3-9C28-4D71-A053-7B2E8C4F6D43",
    name: "iPhone SE (3rd generation)",
    runtime: "iOS 17.5",
    state: "Shutdown",
    deviceTypeId: "com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation",
  },
];

export const DEMO_SIMULATOR_CATALOG: SimulatorCatalog = {
  deviceTypes: [
    { id: "com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro", name: "iPhone 16 Pro" },
    { id: "com.apple.CoreSimulator.SimDeviceType.iPhone-16", name: "iPhone 16" },
    {
      id: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M4-8GB",
      name: "iPad Pro 13-inch (M4)",
    },
  ],
  runtimes: [
    { id: "com.apple.CoreSimulator.SimRuntime.iOS-18-2", name: "iOS 18.2" },
    { id: "com.apple.CoreSimulator.SimRuntime.iOS-17-5", name: "iOS 17.5" },
  ],
};

/** Inserts demo device rows (an emulator, a phone, a simulator) in one transaction. */
export function insertDemoDevices(
  app: FastifyInstance,
  valuesFor: Array<typeof devices.$inferInsert>,
): Array<typeof devices.$inferSelect> {
  return app.db.transaction((tx) =>
    valuesFor.map((values) => tx.insert(devices).values(values).returning().get()),
  );
}

// A second execution host for the demo (#3660), so the multi-host UI renders
// (the Task Details Host picker and placement preview, host chips). Paired
// (it holds a machine identity) and approved, but it has never connected:
// a host is reached only over the outbound channel it dials itself (#3619),
// so this one stays "pending" and nothing ever tries to reach it. The id and
// timestamp are fixed so a baseline never moves between runs.
export const DEMO_REMOTE_HOST = {
  id: "5f0c7a2e-3b1d-4c8e-9a6f-2d4b8e1c7a90",
  name: "mac-mini",
  platform: "darwin",
} as const;

/** Inserts the demo's remote host row. */
export function insertDemoRemoteHost(app: FastifyInstance): typeof hosts.$inferSelect {
  const createdAt = new Date("2026-09-20T09:00:00Z");
  return app.db
    .insert(hosts)
    .values({
      ...DEMO_REMOTE_HOST,
      origin: "manual",
      // A random secret nobody holds: the row reads as paired, not "needs
      // re-pair", but no agent can ever present it.
      machineCredentialEnc: app.encryption.encryptString(crypto.randomBytes(32).toString("hex")),
      approvedAt: createdAt,
      createdAt,
    })
    .returning()
    .get();
}
