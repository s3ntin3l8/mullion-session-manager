import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" — see mock-pty.ts's header comment for
// the empirically confirmed hoisting/ordering failure mode.
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import {
  mockProjectsSpawn,
  useProjectsDb,
  useBlockSessionsDir,
} from "../helpers/projects-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { gitEnv } from "../../src/services/git-env.js";

import { buildTestApp } from "../helpers/app.js";

// Session creation spawns a real OS process (systemd-run) via PtyManager;
// only `systemd-run` is faked — see mockProjectsSpawn's doc comment in
// test/helpers/projects-routes.ts for why nothing broader is.
vi.mock("node-pty", () => plainNodePtyMock());
vi.mock("node:child_process", async (orig) => mockProjectsSpawn(await orig()));

const { buildApp } = await import("../../src/app.js");

describe("projects route", () => {
  useProjectsDb("webhooks");

  // #490b — enableWebhooks only ever covers the projects that exist when
  // it's called; these cover the immediate-registration paths that close
  // the "project added afterward" gap without waiting for the periodic
  // reconciler (webhook-reconciler.test.ts covers that backstop).
  describe("webhook registration on project create/update/delete (#490b)", () => {
    // Issue #525 — this block builds/closes twice as many apps per test as
    // the rest of the file (the beforeEach DB reset below, plus each test's
    // own), all against the SAME hooks.sock (test/setup.ts sets
    // SESSIONS_DIR once per worker). An unclosed app here — e.g. a thrown
    // assertion between `buildApp()` and `app.close()` — used to leak a
    // live listener that every *later* buildApp() in the whole file
    // (unrelated describe blocks included) would then fail against with a
    // misleading SocketAlreadyListeningError. Giving this block its own
    // SESSIONS_DIR contains that failure mode to this block; the apps
    // below (closed unconditionally by buildTestApp()) stop it from
    // leaking at all.
    useBlockSessionsDir();

    function jsonRes(status: number, body: unknown) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }

    async function githubRepo(owner: string, repo: string): Promise<string> {
      const { execFileSync } = await import("node:child_process");
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-wiring-test-repo-"));
      execFileSync("git", ["init", "-b", "main"], { cwd, stdio: "pipe", env: gitEnv() });
      execFileSync("git", ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`], {
        cwd,
        stdio: "pipe",
        env: gitEnv(),
      });
      fs.writeFileSync(path.join(cwd, "a.txt"), "a");
      execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe", env: gitEnv() });
      execFileSync("git", ["commit", "-m", "initial", "--no-verify"], {
        cwd,
        stdio: "pipe",
        env: gitEnv(),
      });
      return cwd;
    }

    async function enableWebhooksDirect(app: Awaited<ReturnType<typeof buildApp>>): Promise<void> {
      const { integrations } = await import("../../src/db/schema.js");
      const { GITHUB_PROVIDER, setPat } = await import("../../src/services/github-integration.js");
      const { eq: eqOp } = await import("drizzle-orm");
      const savedFetch = globalThis.fetch;
      globalThis.fetch = (async () => jsonRes(200, { login: "octocat" })) as typeof fetch;
      await setPat(app, "ghp_wiring_token");
      globalThis.fetch = savedFetch;
      app.db
        .update(integrations)
        .set({
          webhookEnabled: true,
          webhookSecretEnc: app.encryption.encryptString("wiring-secret"),
        })
        .where(eqOp(integrations.provider, GITHUB_PROVIDER))
        .run();
    }

    let originalFetch: typeof fetch;

    beforeEach(async () => {
      originalFetch = globalThis.fetch;
      process.env.MULLION_WEBHOOK_BASE_URL = "https://hooks.example.com";
      // Each test builds its own app against the SAME shared DATABASE_URL
      // this file's useProjectsDb() set up — without an explicit reset, an
      // earlier test's `integrations.webhookEnabled=true` (and any
      // projects/registrations it created) would leak into the next one.
      const { integrations, webhookRegistrations, projects } =
        await import("../../src/db/schema.js");
      const { GITHUB_PROVIDER } = await import("../../src/services/github-integration.js");
      const { eq: eqOp } = await import("drizzle-orm");
      // Not tracked via buildTestApp(): this app must be fully closed
      // before the test body's own app call runs (same hooks.sock,
      // same SESSIONS_DIR — see the describe-level comment above), not
      // merely closed *eventually*. try/finally still guarantees the close
      // runs even if one of the deletes below throws.
      const app = await buildApp();
      try {
        app.db.delete(integrations).where(eqOp(integrations.provider, GITHUB_PROVIDER)).run();
        app.db.delete(webhookRegistrations).run();
        app.db.delete(projects).run();
      } finally {
        await app.close();
      }
    });

    afterEach(async () => {
      globalThis.fetch = originalFetch;
      delete process.env.MULLION_WEBHOOK_BASE_URL;
    });

    it("registers a webhook for a project created while webhooks are enabled", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const cwd = await githubRepo("acme", "wiring-create");

      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/hooks") && (!init || init.method === undefined)) {
          return Promise.resolve(jsonRes(200, []));
        }
        return Promise.resolve(jsonRes(201, { id: 321 }));
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "wiring-create", cwd },
      });
      expect(created.statusCode).toBe(201);
      const projectId = created.json().id as number;

      const { webhookRegistrations } = await import("../../src/db/schema.js");
      const { eq: eqOp } = await import("drizzle-orm");
      const [row] = app.db
        .select()
        .from(webhookRegistrations)
        .where(eqOp(webhookRegistrations.projectId, projectId))
        .all();
      expect(row).toMatchObject({ owner: "acme", repo: "wiring-create", hookId: 321 });

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("does not attempt registration when webhooks are disabled (default)", async () => {
      const app = await buildTestApp();
      const cwd = await githubRepo("acme", "wiring-disabled");
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "wiring-disabled", cwd },
      });
      expect(created.statusCode).toBe(201);
      expect(fetchMock).not.toHaveBeenCalled();

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("re-registers when a project's cwd is updated to a different repo", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const originalCwd = await githubRepo("acme", "wiring-before");
      const newCwd = await githubRepo("acme", "wiring-after");

      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/hooks") && (!init || init.method === undefined)) {
          return Promise.resolve(jsonRes(200, []));
        }
        return Promise.resolve(jsonRes(201, { id: 555 }));
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "wiring-patch", cwd: originalCwd },
      });
      const projectId = created.json().id as number;
      fetchMock.mockClear();

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { createDir: true, cwd: newCwd },
      });
      expect(patched.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalled();

      const { webhookRegistrations } = await import("../../src/db/schema.js");
      const { eq: eqOp } = await import("drizzle-orm");
      const [row] = app.db
        .select()
        .from(webhookRegistrations)
        .where(eqOp(webhookRegistrations.projectId, projectId))
        .all();
      expect(row).toMatchObject({ owner: "acme", repo: "wiring-after" });

      fs.rmSync(originalCwd, { recursive: true, force: true });
      fs.rmSync(newCwd, { recursive: true, force: true });
    });

    // Hermes review, PR #511 — a cwd change used to register the new
    // repo's hook but never tear down the previous repo's, leaving it live
    // on GitHub and delivering events for a repo this project no longer
    // tracks.
    it("unregisters the previous repo's hook when a project's cwd changes to a different repo", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const originalCwd = await githubRepo("acme", "wiring-move-before");
      const newCwd = await githubRepo("acme", "wiring-move-after");

      const calls: { url: string; method?: string }[] = [];
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method });
        if (String(url).includes("wiring-move-before")) {
          if (init?.method === "DELETE")
            return Promise.resolve(new Response(null, { status: 204 }));
          // GET existing hooks (registration and unregistration both call
          // this) reports the hook created below as still live on GitHub.
          if (!init || init.method === undefined) {
            return Promise.resolve(
              jsonRes(200, [
                {
                  id: 901,
                  active: true,
                  config: { url: "https://hooks.example.com/api/webhooks/github" },
                },
              ]),
            );
          }
          return Promise.resolve(jsonRes(200, { id: 901 })); // PATCH (already exists)
        }
        if (String(url).includes("wiring-move-after")) {
          if (!init || init.method === undefined) return Promise.resolve(jsonRes(200, []));
          return Promise.resolve(jsonRes(201, { id: 902 }));
        }
        return Promise.resolve(jsonRes(200, []));
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "wiring-move", cwd: originalCwd },
      });
      const projectId = created.json().id as number;

      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { createDir: true, cwd: newCwd },
      });
      expect(patched.statusCode).toBe(200);

      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "DELETE",
          url: expect.stringContaining("wiring-move-before/hooks/901"),
        }),
      );

      const { webhookRegistrations } = await import("../../src/db/schema.js");
      const { eq: eqOp } = await import("drizzle-orm");
      const [row] = app.db
        .select()
        .from(webhookRegistrations)
        .where(eqOp(webhookRegistrations.projectId, projectId))
        .all();
      expect(row).toMatchObject({ owner: "acme", repo: "wiring-move-after", hookId: 902 });

      fs.rmSync(originalCwd, { recursive: true, force: true });
      fs.rmSync(newCwd, { recursive: true, force: true });
    });

    it("unregisters the hook when a project with a registered webhook is deleted", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const cwd = await githubRepo("acme", "wiring-delete");

      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/hooks") && (!init || init.method === undefined)) {
          return Promise.resolve(jsonRes(200, []));
        }
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        return Promise.resolve(jsonRes(201, { id: 777 }));
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { createDir: true, allowDuplicate: true, name: "wiring-delete", cwd },
      });
      const projectId = created.json().id as number;
      fetchMock.mockClear();
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        // The unregister path's own getExistingHooks call.
        return Promise.resolve(
          jsonRes(200, [
            {
              id: 777,
              active: true,
              config: { url: "https://hooks.example.com/api/webhooks/github" },
            },
          ]),
        );
      });

      const deleted = await app.inject({ method: "DELETE", url: `/api/projects/${projectId}` });
      expect(deleted.statusCode).toBe(204);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/hooks/777"),
        expect.objectContaining({ method: "DELETE" }),
      );

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("#2251 — keeps the shared hook when another project on the same repo remains", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const cwdA = await githubRepo("acme", "wiring-shared");
      const cwdB = await githubRepo("Acme", "Wiring-Shared"); // case differs

      const calls: Array<{ url: string; method?: string }> = [];
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method });
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        if (String(url).endsWith("/hooks") && (!init || init.method === undefined)) {
          return Promise.resolve(
            jsonRes(200, [
              {
                id: 555,
                active: true,
                config: { url: "https://hooks.example.com/api/webhooks/github" },
              },
            ]),
          );
        }
        return Promise.resolve(jsonRes(201, { id: 555 }));
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const a = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "wiring-shared-a", cwd: cwdA },
      });
      const b = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "wiring-shared-b", cwd: cwdB },
      });
      const idA = a.json().id as number;
      const idB = b.json().id as number;
      calls.length = 0;

      // Deleting one of two projects on the repo leaves the hook alone.
      const first = await app.inject({ method: "DELETE", url: `/api/projects/${idB}` });
      expect(first.statusCode).toBe(204);
      expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

      const { webhookRegistrations } = await import("../../src/db/schema.js");
      const { eq: eqOp } = await import("drizzle-orm");
      const survivor = app.db
        .select()
        .from(webhookRegistrations)
        .where(eqOp(webhookRegistrations.projectId, idA))
        .get();
      expect(survivor?.hookId).toBe(555);

      // The last project on the repo takes the hook down as before.
      const second = await app.inject({ method: "DELETE", url: `/api/projects/${idA}` });
      expect(second.statusCode).toBe(204);
      expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/hooks/555"))).toBe(true);

      fs.rmSync(cwdA, { recursive: true, force: true });
      fs.rmSync(cwdB, { recursive: true, force: true });
    });

    it("#2251 — keeps the hook while another project's host stays unresolvable, even past the import deferral window", async () => {
      const app = await buildTestApp();
      await enableWebhooksDirect(app);
      const cwdA = await githubRepo("acme", "wiring-ghost-a");
      const cwdB = await githubRepo("acme", "wiring-ghost-b");

      const calls: Array<{ url: string; method?: string }> = [];
      globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        // The dead remote host never answers.
        if (String(url).startsWith("http://127.0.0.1:1")) {
          return Promise.reject(new TypeError("fetch failed"));
        }
        calls.push({ url: String(url), method: init?.method });
        if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
        if (String(url).endsWith("/hooks") && (!init || init.method === undefined)) {
          return Promise.resolve(
            jsonRes(200, [
              {
                id: 600,
                active: true,
                config: { url: "https://hooks.example.com/api/webhooks/github" },
              },
            ]),
          );
        }
        return Promise.resolve(jsonRes(201, { id: 600 }));
      }) as unknown as typeof fetch;

      const a = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "wiring-ghost-a", cwd: cwdA },
      });
      const b = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: "wiring-ghost-b", cwd: cwdB },
      });
      // A project on a registered-but-dead remote host: its repo can't be resolved.
      const { hosts, projects: projectsTable } = await import("../../src/db/schema.js");
      app.db.insert(hosts).values({ id: "ghost-host", name: "ghost" }).run();
      app.db
        .insert(projectsTable)
        .values({ name: "ghost", cwd: "/nonexistent/ghost", hostId: "ghost-host" })
        .run();
      calls.length = 0;

      const { MAX_UNRESOLVED_MS, resetRepoKeyCache } =
        await import("../../src/services/repo-key.js");
      resetRepoKeyCache();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        // Inside the window: the unresolvable project may share the hook.
        const first = await app.inject({ method: "DELETE", url: `/api/projects/${a.json().id}` });
        expect(first.statusCode).toBe(204);
        // Past the window the import path stops deferring, but the delete guard must not.
        vi.setSystemTime(Date.now() + MAX_UNRESOLVED_MS + 60_000);
        const second = await app.inject({ method: "DELETE", url: `/api/projects/${b.json().id}` });
        expect(second.statusCode).toBe(204);
      } finally {
        vi.useRealTimers();
      }

      expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

      fs.rmSync(cwdA, { recursive: true, force: true });
      fs.rmSync(cwdB, { recursive: true, force: true });
    });
  });
});
