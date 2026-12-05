import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import type * as BrowserCookiesService from "../../src/services/browser-cookies.js";
import { seedHostResponse } from "../helpers/hosts.js";

// The route layer only needs to exercise validation/wiring — the actual
// host-file reading and encrypt-at-rest behavior are covered by
// test/services/browser-cookie-import.test.ts and
// test/services/browser-cookies.test.ts respectively, so
// importCookieProfile is mocked here to isolate this from real file I/O.
vi.mock("../../src/services/browser-cookies.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BrowserCookiesService>();
  return { ...actual, importCookieProfile: vi.fn() };
});

const { buildApp } = await import("../../src/app.js");
const { browserCookies } = await import("../../src/db/schema.js");
const { importCookieProfile } = await import("../../src/services/browser-cookies.js");

const work = { browser: "chrome", profilePath: "/tmp/Cookies", label: "work" };

describe("browser cookies route (issue #184)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    process.env.DB_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64url");
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    delete process.env.DB_ENCRYPTION_KEY;
  });

  async function createProject() {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    return res.json().id as number;
  }

  const list = (projectId: number | string) =>
    app.inject({ method: "GET", url: `/api/projects/${projectId}/browser-cookies` });
  const importCookies = (projectId: number, payload: object) =>
    app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/browser-cookies/import`,
      payload,
    });
  const remove = (projectId: number, id: number | string) =>
    app.inject({ method: "DELETE", url: `/api/projects/${projectId}/browser-cookies/${id}` });

  describe("GET /api/projects/:projectId/browser-cookies", () => {
    for (const [title, id, status] of [
      ["404s for an unknown project", 999999, 404],
      ["400s for a non-integer project id", "not-a-number", 400],
    ] as const) {
      it(title, async () => {
        expect((await list(id)).statusCode).toBe(status);
      });
    }

    it("returns an empty array when nothing has been imported", async () => {
      const res = await list(await createProject());
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });
  });

  describe("POST /api/projects/:projectId/browser-cookies/import", () => {
    for (const [title, payload, known, status] of [
      [
        "400s on a missing required field",
        { browser: "chrome", profilePath: "/tmp/Cookies" },
        true,
        400,
      ],
      ["400s on an invalid browser value", { ...work, browser: "safari" }, true, 400],
      ["404s for an unknown project", work, false, 404],
    ] as const) {
      it(title, async () => {
        const projectId = known ? await createProject() : 999999;
        expect((await importCookies(projectId, payload)).statusCode).toBe(status);
      });
    }

    it("imports successfully and returns the profile summary", async () => {
      const projectId = await createProject();
      vi.mocked(importCookieProfile).mockReturnValue({
        id: 1,
        projectId,
        label: "work",
        browser: "chrome",
        cookieCount: 5,
        importedAt: new Date(),
      });

      const res = await importCookies(projectId, work);
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ label: "work", browser: "chrome", cookieCount: 5 });
      // Asserting on the full FastifyInstance arg (rather than
      // expect.anything()) makes vitest's diff machinery choke trying to
      // traverse its internals (sockets etc.) on any mismatch — only the
      // args that matter here are checked.
      expect(importCookieProfile).toHaveBeenCalledWith(expect.anything(), projectId, work);
    });

    it("returns 400 with the error message when the import itself fails (e.g. profile not found)", async () => {
      const projectId = await createProject();
      vi.mocked(importCookieProfile).mockImplementation(() => {
        throw new Error("Cookie database not found: /tmp/nope");
      });

      const res = await importCookies(projectId, {
        browser: "firefox",
        profilePath: "/tmp/nope",
        label: "work",
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("not found");
    });
  });

  describe("DELETE /api/projects/:projectId/browser-cookies/:id", () => {
    for (const [title, id, status] of [
      ["400s for a non-integer id", "not-a-number", 400],
      ["404s when the profile doesn't exist", 999999, 404],
    ] as const) {
      it(title, async () => {
        expect((await remove(await createProject(), id)).statusCode).toBe(status);
      });
    }

    it("deletes an existing profile", async () => {
      const projectId = await createProject();
      // importCookieProfile is mocked in this file (see the vi.mock factory
      // above) and doesn't touch the DB, so a real row is inserted directly
      // — the route's DELETE handler itself goes through the real,
      // unmocked deleteCookieProfile/DB path.
      const [row] = app.db
        .insert(browserCookies)
        .values({
          projectId,
          label: "work",
          browser: "chrome",
          cookiesEnc: "enc:x",
          cookieCount: 0,
        })
        .returning()
        .all();

      expect((await remove(projectId, row.id)).statusCode).toBe(204);
      expect((await list(projectId)).json()).toEqual([]);
    });
  });

  // Issue #522 — list/upload/delete are primary-only DB operations and
  // never needed a remote-hosted project's agent at all (RemoteHostClient
  // dispatch for them has been removed); import is the one operation that
  // genuinely can't run against a remote host's filesystem from here and
  // 400s instead. None of this file's other describe blocks exercise a
  // project with hostId set, which is exactly why the old (dead, always-500)
  // RemoteHostClient dispatch went unnoticed.
  describe("a remote-hosted project (hostId set)", () => {
    async function createRemoteProject() {
      // baseUrl is never actually dialed by any of these routes anymore —
      // list/upload/delete run locally, and import 400s before reaching
      // RemoteHostClient at all. Any well-formed http(s) URL is enough to
      // satisfy /api/hosts' own validation.
      const hostRes = await seedHostResponse(app, {
        name: "remote",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const hostId = hostRes.json().id as string;
      const projectRes = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-project", cwd: "/tmp", hostId },
      });
      return projectRes.json().id as number;
    }

    it("list still runs locally, returning this primary's own (empty) DB state", async () => {
      const res = await list(await createRemoteProject());
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
    });

    it("import 400s, pointing at Upload, instead of proxying to the agent", async () => {
      const res = await importCookies(await createRemoteProject(), work);
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/use Upload instead/);
    });

    it("delete still runs locally, 404ing for an unknown profile id", async () => {
      expect((await remove(await createRemoteProject(), 999999)).statusCode).toBe(404);
    });
  });
});
