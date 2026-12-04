import { describe, it, expect, vi } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { mockProjectsSpawn, useProjectsDb } from "../helpers/projects-routes.js";

import { checkout, addHost, useSameRepoCheckouts } from "../helpers/same-repo-checkouts.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("checkouts");

  // Issue #2231 — one project per repo: a checkout of a repo that already has
  // a project is attached to it instead of becoming a duplicate.
  describe("same-repo duplicate prevention (#2231)", () => {
    useSameRepoCheckouts();

    it("POST /:id/host-checkouts attaches a path as operator-set and refuses bad input", async () => {
      const app = await buildApp();
      const hostId = await addHost(app, "box-attach");
      const p = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "att", cwd: checkout("att", null) },
      });
      const id = p.json().id as number;

      const ok = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/host-checkouts`,
        payload: { hostId, cwd: "/srv/att" },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().hostCwds).toEqual({ [hostId]: "/srv/att" });
      expect(ok.json().hostCwdsMeta.auto).toEqual([]);

      const own = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/host-checkouts`,
        payload: { hostId: "local", cwd: "/x" },
      });
      expect(own.statusCode).toBe(400);

      const unknown = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/host-checkouts`,
        payload: { hostId: "nope", cwd: "/x" },
      });
      expect(unknown.statusCode).toBe(400);

      const traversal = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/host-checkouts`,
        payload: { hostId, cwd: "/srv/../etc" },
      });
      expect(traversal.statusCode).toBe(400);

      // A different path already mapped for the host is not replaced.
      const mapped = await app.inject({
        method: "POST",
        url: `/api/projects/${id}/host-checkouts`,
        payload: { hostId, cwd: "/srv/att-2" },
      });
      expect(mapped.statusCode).toBe(409);
      expect(mapped.json().code).toBe("HOST_PATH_ALREADY_MAPPED");

      // A path that is another project's is refused, not attached twice.
      const other = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { name: "other", cwd: checkout("other", null) },
      });
      const owned = await app.inject({
        method: "POST",
        url: `/api/projects/${other.json().id}/host-checkouts`,
        payload: { hostId, cwd: "/srv/att" },
      });
      expect(owned.statusCode).toBe(409);
      expect(owned.json().code).toBe("DUPLICATE_PROJECT");

      const missing = await app.inject({
        method: "POST",
        url: "/api/projects/999999/host-checkouts",
        payload: { hostId, cwd: "/srv/nobody" },
      });
      expect(missing.statusCode).toBe(404);
      await app.close();
    });
  });
});
