import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockProjectsSpawn, useProjectsDb } from "../helpers/projects-routes.js";
import path from "node:path";
import fs from "node:fs";

import { base, checkout, addHost, useSameRepoCheckouts } from "../helpers/same-repo-checkouts.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("duplicate-prevention");

  // Issue #2231 — one project per repo: a checkout of a repo that already has
  // a project is attached to it instead of becoming a duplicate.
  describe("same-repo duplicate prevention (#2231)", () => {
    useSameRepoCheckouts();

    it("POST answers 409 DUPLICATE_PROJECT for the same origin, before creating any directory", async () => {
      const app = await buildApp();
      const first = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup", cwd: checkout("one") },
      });
      expect(first.statusCode).toBe(201);

      const missing = path.join(base, "not-yet", "x");
      const again = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup-2", cwd: checkout("two") },
      });
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({
        code: "DUPLICATE_PROJECT",
        existingProjectId: first.json().id,
        existingName: "dup",
      });

      // The duplicate check runs before the directory is validated/created.
      const noDir = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup", cwd: checkout("one"), createDir: true },
      });
      expect(noDir.statusCode).toBe(409);
      expect(fs.existsSync(missing)).toBe(false);
      await app.close();
    });

    it("POST does not treat two repos on one forge with different ports as duplicates", async () => {
      const app = await buildApp();
      const first = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          name: "gitea-a",
          cwd: checkout("ga", "ssh://git@gitea.local:2222/team/app.git"),
        },
      });
      const second = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          name: "gitea-b",
          cwd: checkout("gb", "ssh://git@gitea.local:2223/team/app.git"),
        },
      });
      expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
      // The same port is the same repo, and the 409 names the override.
      const third = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "gitea-c", cwd: checkout("gc", "ssh://git@gitea.local:2222/team/app") },
      });
      expect(third.statusCode).toBe(409);
      expect(third.json().message).toContain("allowDuplicate");
      expect(third.json().existingHostId).toBe("local");
      await app.close();
    });

    it("POST create for a remote hostId makes no discovery call (the check is local-only)", async () => {
      const app = await buildApp();
      const hostId = await addHost(app, "box-nonet");
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      try {
        const res = await app.inject({
          method: "POST",
          url: "/api/projects",
          payload: { name: "remote-nonet", cwd: "/srv/nonet", hostId },
        });
        expect(res.statusCode).toBe(201);
        expect(
          fetchSpy.mock.calls.filter((c) => String(c[0]).includes("/internal/discover")),
        ).toEqual([]);
      } finally {
        fetchSpy.mockRestore();
      }
      await app.close();
    });

    it("POST with allowDuplicate:true creates the second project", async () => {
      const app = await buildApp();
      await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup", cwd: checkout("one") },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup-2", cwd: checkout("two"), allowDuplicate: true },
      });
      expect(res.statusCode).toBe(201);
      await app.close();
    });

    it("POST 409s when the new cwd is mapped in another project's hostCwds", async () => {
      const app = await buildApp();
      const hostId = await addHost(app, "box-dup");
      const first = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          name: "mapped",
          cwd: checkout("solo", null),
          hostCwds: { [hostId]: "/srv/mapped" },
        },
      });
      expect(first.statusCode).toBe(201);
      const res = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "other", cwd: "/srv/mapped", hostId },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().existingProjectId).toBe(first.json().id);
      await app.close();
    });

    it("PATCH 409s when the new cwd duplicates another project, ignores itself, and allowDuplicate overrides", async () => {
      const app = await buildApp();
      const a = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "a", cwd: checkout("a") },
      });
      const b = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "b", cwd: checkout("b", "git@github.com:acme/other.git") },
      });
      expect(b.statusCode).toBe(201);
      const bId = b.json().id as number;

      // Re-saving its own cwd is not a duplicate of itself.
      const same = await app.inject({
        method: "PATCH",
        url: `/api/projects/${bId}`,
        payload: { name: "b2", cwd: checkout("b", "git@github.com:acme/other.git") },
      });
      expect(same.statusCode).toBe(200);

      const clash = await app.inject({
        method: "PATCH",
        url: `/api/projects/${bId}`,
        payload: { cwd: checkout("c") },
      });
      expect(clash.statusCode).toBe(409);
      expect(clash.json().message).toContain("save this change anyway");
      expect(clash.json()).toMatchObject({
        code: "DUPLICATE_PROJECT",
        existingProjectId: a.json().id,
      });

      const forced = await app.inject({
        method: "PATCH",
        url: `/api/projects/${bId}`,
        payload: { cwd: checkout("c"), allowDuplicate: true },
      });
      expect(forced.statusCode).toBe(200);

      // allowDuplicate alone is not a field to update.
      const only = await app.inject({
        method: "PATCH",
        url: `/api/projects/${bId}`,
        payload: { allowDuplicate: true },
      });
      expect(only.statusCode).toBe(400);
      await app.close();
    });

    it("PATCH 409s when a hostCwds entry is another project's path", async () => {
      const app = await buildApp();
      const hostId = await addHost(app, "box-patch");
      const a = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "a", cwd: checkout("pa", null), hostCwds: { [hostId]: "/srv/pa" } },
      });
      const b = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "b", cwd: checkout("pb", null) },
      });
      const res = await app.inject({
        method: "PATCH",
        url: `/api/projects/${b.json().id}`,
        payload: { hostCwds: { [hostId]: "/srv/pa" } },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().existingProjectId).toBe(a.json().id);
      await app.close();
    });

    it("discover reports matchedProject for an origin match and counts a hostCwds path as registered", async () => {
      const prev = process.env.PROJECTS_ROOTS;
      process.env.PROJECTS_ROOTS = base;
      const app = await buildApp();
      const existing = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "dup", cwd: checkout("home") },
      });
      checkout("clone"); // same origin, not registered
      checkout("unrelated", "git@github.com:acme/else.git");
      const hostId = await addHost(app, "box-disc");
      await app.inject({
        method: "POST",
        url: `/api/projects/${existing.json().id}/host-checkouts`,
        payload: { hostId, cwd: path.join(base, "unrelated") },
      });

      const res = await app.inject({ method: "GET", url: "/api/projects/discover" });
      const byName = Object.fromEntries(res.json().map((c: { name: string }) => [c.name, c]));
      expect(byName.clone.isRegistered).toBe(false);
      expect(byName.clone.matchedProject).toEqual({
        id: existing.json().id,
        name: "dup",
        hostId: "local",
        reason: "origin",
      });
      expect(byName.home.matchedProject.reason).toBe("path");
      expect(byName.unrelated.matchedProject).toBeUndefined();
      await app.close();
      if (prev === undefined) delete process.env.PROJECTS_ROOTS;
      else process.env.PROJECTS_ROOTS = prev;
    });
  });
});
