import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type * as OpencodeStorage from "../../src/services/opencode-storage.js";
import type * as TempStorage from "../../src/services/temp-storage.js";

// The turbo cache is exercised for real (a temp project on disk); every other
// source a cleanup touches is mocked so nothing here reaches the host.
vi.mock("../../src/services/docker-storage.js", () => ({
  DOCKER_TIMEOUT_ERROR: "Docker command timed out",
  inspectDockerStorage: async () => ({ available: false }),
  pruneDockerStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/temp-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TempStorage>()),
  pruneTempStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/opencode-storage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpencodeStorage>()),
  pruneOpencodeStorage: async () => ({ output: "", reclaimedBytes: 0 }),
}));
vi.mock("../../src/services/dev-worktrees.js", () => ({
  DEV_WORKTREE_DIRS: [".wt", ".worktrees", ".claude/worktrees"],
  inspectDevWorktrees: async () => ({ available: true, candidates: [], totalBytes: 0 }),
  pruneDevWorktrees: async () => ({ output: "", reclaimedBytes: 0 }),
}));

import { projects } from "../../src/db/schema.js";
import type { CleanupJob, CleanupStatus } from "../../src/services/disk-cleanup-job.js";
import type { CacheStorageStatus } from "../../src/shared/types.js";
import { buildTestApp } from "../helpers/app.js";

type App = Awaited<ReturnType<typeof buildTestApp>>;

const DAY = 24 * 60 * 60 * 1000;
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "turbo-cache-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function entry(cacheDir: string, name: string, bytes: number, ageMs: number) {
  await fs.mkdir(cacheDir, { recursive: true });
  const file = path.join(cacheDir, name);
  await fs.writeFile(file, Buffer.alloc(bytes, 1));
  const when = new Date(Date.now() - ageMs);
  await fs.utimes(file, when, when);
  return file;
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

async function optIn(app: App, ids: string[], turboMaxAgeDays?: number) {
  await app.inject({
    method: "PATCH",
    url: "/api/settings",
    payload: {
      diskCleanup: {
        cacheDirs: ids,
        ...(turboMaxAgeDays === undefined ? {} : { turboMaxAgeDays }),
      },
    },
  });
}

async function cleanup(app: App, cacheDirs: string[]) {
  const res = await app.inject({
    method: "POST",
    url: "/api/storage/cleanup",
    payload: { mode: "aggressive", cacheDirs },
  });
  expect(res.statusCode).toBe(202);
  await vi.waitFor(async () => {
    const current = (
      await app.inject({ method: "GET", url: "/api/storage/cleanup" })
    ).json<CleanupStatus>();
    expect(current.state).toBe("done");
  });
  return (await app.inject({ method: "GET", url: "/api/storage/cleanup" })).json<CleanupJob>();
}

describe("the Turborepo cache as a project-local build cache", () => {
  it("reports the bytes for a project and for a .wt worktree", async () => {
    const app = await buildTestApp();
    app.db.insert(projects).values({ name: "proj", cwd: root }).run();
    const main = path.join(root, ".turbo", "cache");
    const wt = path.join(root, ".wt", "feat", ".turbo", "cache");
    await entry(main, "a.tar.zst", 4096, 0);
    await entry(wt, "b.tar.zst", 8192, 0);
    const other = path.join(root, ".worktrees", "alt", ".turbo", "cache");
    await entry(other, "c.tar.zst", 2048, 0);

    const res = await app.inject({ method: "GET", url: "/api/storage/caches?refresh=1" });
    const turbo = res.json<CacheStorageStatus>().caches.find((c) => c.id === "turbo");
    expect(turbo).toMatchObject({ label: "Turborepo cache", exists: true, permanent: false });
    expect(turbo?.breakdown?.map((b) => [b.project, b.path]).sort()).toEqual(
      [
        ["proj", wt],
        ["proj", main],
        ["proj", other],
      ].sort(),
    );
    expect(turbo?.totalBytes).toBe(turbo?.breakdown?.reduce((n, b) => n + b.totalBytes, 0));
    expect(turbo?.totalBytes).toBeGreaterThanOrEqual(4096 + 8192);
    // Every entry is brand new, so the saved 7-day limit would free nothing.
    expect(turbo?.bytes).toBe(0);
  });

  it("estimates what each age limit would free, not the whole directory", async () => {
    const app = await buildTestApp();
    app.db.insert(projects).values({ name: "proj", cwd: root }).run();
    const main = path.join(root, ".turbo", "cache");
    await entry(main, "old.tar.zst", 64 * 1024, 30 * DAY);
    await entry(main, "week.tar.zst", 64 * 1024, 8 * DAY);
    await entry(main, "fresh.tar.zst", 64 * 1024, 2 * DAY);
    await entry(main, "building.tar.zst", 64 * 1024, 60 * 1000);
    await optIn(app, ["turbo"], 10);

    const res = await app.inject({ method: "GET", url: "/api/storage/caches?refresh=1" });
    const turbo = res.json<CacheStorageStatus>().caches.find((c) => c.id === "turbo")!;
    const at = (days: number) => turbo.byAge?.find((a) => a.maxAgeDays === days)?.bytes ?? -1;
    // The saved limit (10) is reported alongside the offered ones.
    expect(turbo.byAge?.map((a) => a.maxAgeDays)).toEqual([0, 1, 3, 7, 10, 14, 30, 90]);
    expect(turbo.bytes).toBe(at(10));
    expect(turbo.breakdown?.[0]?.bytes).toBe(at(10));
    // Each step frees one more 64 KiB entry; the in-use one is never counted.
    expect(at(90)).toBe(0);
    expect(at(14)).toBeGreaterThanOrEqual(64 * 1024);
    expect(at(7)).toBeGreaterThan(at(14));
    expect(at(1)).toBeGreaterThan(at(7));
    expect(at(0)).toBe(at(1));
    expect(turbo.totalBytes).toBeGreaterThan(at(0));
  });

  it("prunes by age: an old entry goes, a fresh one stays, in the project and its worktree", async () => {
    const app = await buildTestApp();
    app.db.insert(projects).values({ name: "proj", cwd: root }).run();
    const main = path.join(root, ".turbo", "cache");
    const wt = path.join(root, ".wt", "feat", ".turbo", "cache");
    const oldMain = await entry(main, "old.tar.zst", 100, 8 * DAY);
    const freshMain = await entry(main, "fresh.tar.zst", 100, 1 * DAY);
    const oldWt = await entry(wt, "old.tar.zst", 100, 30 * DAY);
    const recent = await entry(wt, "building.tar.zst", 100, 60 * 1000);
    await optIn(app, ["turbo"], 7);

    const job = await cleanup(app, ["turbo"]);
    expect(job.steps.find((s) => s.source === "caches")?.state).toBe("done");
    expect(await exists(oldMain)).toBe(false);
    expect(await exists(oldWt)).toBe(false);
    expect(await exists(freshMain)).toBe(true);
    expect(await exists(recent)).toBe(true);
  });

  it("clear all empties the cache but keeps .turbo, the in-use entry and the project's files", async () => {
    const app = await buildTestApp();
    app.db.insert(projects).values({ name: "proj", cwd: root }).run();
    const main = path.join(root, ".turbo", "cache");
    const fresh = await entry(main, "fresh.tar.zst", 100, 60 * 60 * 1000);
    const building = await entry(main, "building.tar.zst", 100, 1000);
    const daemon = path.join(root, ".turbo", "daemon", "turbod.log");
    await fs.mkdir(path.dirname(daemon), { recursive: true });
    await fs.writeFile(daemon, "log");
    const source = path.join(root, "index.ts");
    await fs.writeFile(source, "export {};");
    await optIn(app, ["turbo"], 0);

    await cleanup(app, ["turbo"]);
    expect(await exists(fresh)).toBe(false);
    expect(await exists(building)).toBe(true); // modified within the grace window
    expect(await exists(main)).toBe(true);
    expect(await exists(daemon)).toBe(true);
    expect(await exists(source)).toBe(true);
  });

  it("never touches a directory that is not a project", async () => {
    const app = await buildTestApp();
    const stranger = await entry(
      path.join(root, "stranger", ".turbo", "cache"),
      "old.tar.zst",
      100,
      90 * DAY,
    );
    await optIn(app, ["turbo"], 0);

    await cleanup(app, ["turbo"]);
    expect(await exists(stranger)).toBe(true);
    const res = await app.inject({ method: "GET", url: "/api/storage/caches?refresh=1" });
    const turbo = res.json<CacheStorageStatus>().caches.find((c) => c.id === "turbo");
    expect(turbo).toMatchObject({ exists: false, bytes: 0 });
  });

  it("does nothing unless the id is both stored and requested", async () => {
    const app = await buildTestApp();
    app.db.insert(projects).values({ name: "proj", cwd: root }).run();
    const old = await entry(path.join(root, ".turbo", "cache"), "old.tar.zst", 100, 90 * DAY);

    await optIn(app, []);
    await cleanup(app, ["turbo"]); // requested, not opted in
    expect(await exists(old)).toBe(true);

    await optIn(app, ["turbo"]);
    await cleanup(app, []); // opted in, not requested
    expect(await exists(old)).toBe(true);

    // An unknown id is dropped from the stored settings, not persisted.
    await optIn(app, ["turbo", "../../etc"]);
    const stored = await app.inject({ method: "GET", url: "/api/settings" });
    expect(stored.json().diskCleanup.cacheDirs).toEqual(["turbo"]);

    await cleanup(app, ["turbo"]);
    expect(await exists(old)).toBe(false);
  });
});
