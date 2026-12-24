// #4226 — settings.taskBoard.savedViews through PATCH /api/settings.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { settings as settingsTable } from "../../src/db/schema.js";

const tmpDb = path.join(os.tmpdir(), `settings-views-test-${process.pid}.db`);

type App = Awaited<ReturnType<typeof buildApp>>;
const view = (over: Record<string, unknown> = {}) => ({
  id: "v1",
  name: "Docs",
  filters: { types: ["docs"], somethingNewer: true },
  groupBy: "epic",
  hideDone: true,
  ...over,
});
const save = (app: App, savedViews: unknown) =>
  app.inject({ method: "PATCH", url: "/api/settings", payload: { taskBoard: { savedViews } } });
const stored = async (app: App) =>
  (await app.inject({ method: "GET", url: "/api/settings" })).json().taskBoard.savedViews;

describe("saved task views", () => {
  let app: App;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });
  beforeEach(() => {
    app.db.delete(settingsTable).run();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("saves a list as given, with the name trimmed, and survives other patches", async () => {
    expect((await save(app, [view({ name: "  Docs  " })])).statusCode).toBe(200);
    await app.inject({ method: "PATCH", url: "/api/settings", payload: { theme: "light" } });
    expect(await stored(app)).toEqual([view()]);
    expect((await save(app, [])).statusCode).toBe(200);
    expect(await stored(app)).toEqual([]);
  });

  it("keeps a view's sort, and leaves a view without one as it was", async () => {
    const views = [view({ sortBy: "issue", sortDir: "oldest" }), view({ id: "v2", name: "Old" })];
    expect((await save(app, views)).statusCode).toBe(200);
    expect(await stored(app)).toEqual(views);
  });

  it("reads settings stored before views existed as having none", async () => {
    app.db
      .insert(settingsTable)
      .values({ id: 1, data: JSON.stringify({ theme: "light" }) })
      .run();
    expect(await stored(app)).toEqual([]);
  });

  const many = Array.from({ length: 31 }, (_, i) => view({ id: `v${i}`, name: `n${i}` }));
  it.each([
    ["31 views", many],
    ["an empty name", [view({ name: "   " })]],
    ["a long name", [view({ name: "x".repeat(41) })]],
    ["duplicate names ignoring case", [view(), view({ id: "v2", name: " docs " })]],
    ["duplicate ids", [view(), view({ name: "Other" })]],
    ["no id", [view({ id: "" })]],
    ["filters over 10 KB", [view({ filters: { text: "x".repeat(10 * 1024) } })]],
    ["filters that are not an object", [view({ filters: [] })]],
    ["an unknown grouping", [view({ groupBy: "host" })]],
    ["a non-boolean hideDone", [view({ hideDone: "yes" })]],
    ["an unknown sort", [view({ sortBy: "title" })]],
    ["an unknown sort direction", [view({ sortDir: "up" })]],
    ["an entry that is not an object", [null]],
    ["a list that is not a list", {}],
  ])("refuses %s and keeps what was stored", async (_label, savedViews) => {
    await save(app, [view()]);
    expect((await save(app, savedViews)).statusCode).toBe(400);
    expect(await stored(app)).toEqual([view()]);
  });

  it("refuses a taskBoard that is not an object, and accepts 30 views", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/api/settings",
      payload: { taskBoard: null },
    });
    expect(res.statusCode).toBe(400);
    expect((await save(app, many.slice(0, 30))).statusCode).toBe(200);
    expect(await stored(app)).toHaveLength(30);
  });

  it("drops only the bad entries of a damaged stored list", async () => {
    app.db
      .insert(settingsTable)
      .values({ id: 1, data: JSON.stringify({ taskBoard: { savedViews: [view(), 7] } }) })
      .run();
    expect(await stored(app)).toEqual([view()]);
  });
});
