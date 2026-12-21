import { describe, it, expect, afterAll } from "vitest";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { HOST_NOTHING_TO_UPDATE } from "../../src/routes/hosts.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Issue #4016 — PATCH /api/hosts/:id's `maxConcurrentTasks`.
describe("PATCH /api/hosts/:id maxConcurrentTasks (#4016)", () => {
  afterAll(() => {
    closeDb();
  });

  const patch = (app: Awaited<ReturnType<typeof buildApp>>, id: string, payload: unknown) =>
    app.inject({ method: "PATCH", url: `/api/hosts/${id}`, payload: payload as object });

  const listed = async (app: Awaited<ReturnType<typeof buildApp>>, id: string) => {
    const res = await app.inject({ method: "GET", url: "/api/hosts" });
    return (res.json() as { id: string; maxConcurrentTasks: number | null }[]).find(
      (h) => h.id === id,
    );
  };

  it("sets, changes and clears the cap, and the list returns it", async () => {
    const app = await buildApp();
    const { id } = (await seedHostResponse(app, { name: "capped", token: "t" })).json();
    expect(await listed(app, id)).toMatchObject({ maxConcurrentTasks: null });

    const set = await patch(app, id, { maxConcurrentTasks: 2 });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ maxConcurrentTasks: 2 });
    expect(await listed(app, id)).toMatchObject({ maxConcurrentTasks: 2 });

    expect((await patch(app, id, { maxConcurrentTasks: 5 })).json()).toMatchObject({
      maxConcurrentTasks: 5,
    });
    // It does not disturb the other fields it is sent next to.
    expect((await patch(app, id, { name: "renamed" })).json()).toMatchObject({
      name: "renamed",
      maxConcurrentTasks: 5,
    });

    const cleared = await patch(app, id, { maxConcurrentTasks: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ maxConcurrentTasks: null });
    expect(await listed(app, id)).toMatchObject({ maxConcurrentTasks: null });
    await app.close();
  });

  it("refuses 0, negative and non-integer values", async () => {
    const app = await buildApp();
    const { id } = (await seedHostResponse(app, { name: "strict", token: "t" })).json();
    for (const bad of [0, -1, 1.5, "two", "2", true, false, []]) {
      const res = await patch(app, id, { maxConcurrentTasks: bad });
      expect(res.statusCode).toBe(400);
    }
    expect(await listed(app, id)).toMatchObject({ maxConcurrentTasks: null });
    await app.close();
  });

  it("names the field when a PATCH carries nothing to set", async () => {
    const app = await buildApp();
    const { id } = (await seedHostResponse(app, { name: "typo", token: "t" })).json();
    const res = await patch(app, id, { maxConcurrent: 2 });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe(HOST_NOTHING_TO_UPDATE);
    expect(HOST_NOTHING_TO_UPDATE).toContain("maxConcurrentTasks");
    await app.close();
  });

  it("lets the local host be capped, but still not renamed", async () => {
    const app = await buildApp();
    expect((await patch(app, "local", { maxConcurrentTasks: 3 })).json()).toMatchObject({
      maxConcurrentTasks: 3,
    });
    expect((await patch(app, "local", { maxConcurrentTasks: null, name: "x" })).statusCode).toBe(
      400,
    );
    expect((await patch(app, "local", { maxConcurrentTasks: null })).statusCode).toBe(200);
    await app.close();
  });
});
