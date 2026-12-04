import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { eq } from "drizzle-orm";
import { previews, projects, sessions } from "../../src/db/schema.js";
import * as sessionBackendModule from "../../src/services/session-backend.js";
import * as hostGitModule from "../../src/services/host-git.js";
import {
  bindBranchPreview,
  getOrCreateProjectPreview,
  upsertBranchPreview,
} from "../../src/services/preview-registry.js";
import * as branchPreviewModule from "../../src/services/branch-preview.js";
import { deletePreviewWorktree } from "../../src/services/git-worktree.js";
import { trackLocalPreviewWorktree } from "../helpers/preview-worktree.js";
import { verifyPreviewToken } from "../../src/services/preview-auth.js";

const tmpDb = path.join(os.tmpdir(), `previews-test-${process.pid}.db`);

type App = Awaited<ReturnType<typeof buildApp>>;

const postPreview = (app: App, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/api/previews", payload });

/** The `branch` GET /api/previews/:slug reports. */
async function branchOf(app: App, slug: string) {
  return (await app.inject({ method: "GET", url: `/api/previews/${slug}` })).json().branch;
}

/** A new project's preview slug. */
async function projectPreviewSlug(app: App) {
  const projectId = await createProject(app);
  return (await postPreview(app, { kind: "project", projectId })).json().slug as string;
}

/** Stubs the branch-preview start to answer `feat/x` on port 4000 for `projectId`. */
function stubBranchPreview(projectId: number) {
  return vi.spyOn(branchPreviewModule, "getOrCreateBranchPreview").mockResolvedValue({
    slug: "b1",
    kind: "project",
    projectId,
    externalUrl: null,
    sessionId: 3,
    upstreamPort: 4000,
    createdAt: new Date(0),
    branch: "feat/x",
  });
}

async function createProject(app: App) {
  const res = await app.inject({
    method: "POST",
    url: "/api/projects",
    payload: {
      allowDuplicate: true,
      createDir: true,
      name: "with-dev-server",
      cwd: "/tmp/previews-test",
    },
  });
  return res.json().id as number;
}

describe("previews route (issue #28)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.PREVIEW_BASE_HOST = "preview.example.com";
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.PREVIEW_BASE_HOST;
  });

  // One app per test, as before (the DB file is shared by the describe).
  let app: App;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it("creates a project preview with a slug", async () => {
    const projectId = await createProject(app);

    const res = await postPreview(app, { kind: "project", projectId });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ kind: "project", projectId, externalUrl: null });
    expect(typeof body.slug).toBe("string");
    expect(body.slug.length).toBeGreaterThan(0);
  });

  it("upserts by projectId — reopening the same project's preview reuses its slug", async () => {
    const projectId = await createProject(app);

    const first = await postPreview(app, { kind: "project", projectId });
    const second = await postPreview(app, { kind: "project", projectId });
    expect(second.statusCode).toBe(201);
    expect(second.json().slug).toBe(first.json().slug);
  });

  describe("branch previews (#2016)", () => {
    afterEach(() => vi.restoreAllMocks());

    it("starts a branch preview when `branch` is given, and maps refusals to their code", async () => {
      const projectId = await createProject(app);
      const start = stubBranchPreview(projectId);
      const res = await postPreview(app, { kind: "project", projectId, branch: "feat/x" });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ slug: "b1", branch: "feat/x", upstreamPort: 4000 });
      expect(start.mock.calls[0].slice(1)).toEqual([projectId, "feat/x"]);

      start.mockRejectedValueOnce(
        new branchPreviewModule.BranchPreviewError("host_unsupported", "update the host"),
      );
      const refused = await postPreview(app, { kind: "project", projectId, branch: "feat/x" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        code: "host_unsupported",
        message: "update the host",
      });

      start.mockRejectedValueOnce(new Error("boom"));
      const crashed = await postPreview(app, { kind: "project", projectId, branch: "feat/x" });
      expect(crashed.statusCode).toBe(500);

      const empty = await postPreview(app, { kind: "project", projectId, branch: "" });
      expect(empty.statusCode).toBe(400);
    });

    it("reports a branch preview's own branch, never the checkout's", async () => {
      const projectId = await createProject(app);
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "vite", kind: "dock" })
        .returning()
        .all();
      const row = upsertBranchPreview(app, projectId, "feat/x");
      bindBranchPreview(app, row.slug, { sessionId: session.id, upstreamPort: 4100 });
      const live = vi.spyOn(sessionBackendModule, "resolveBackend");

      const res = await app.inject({ method: "GET", url: `/api/previews/${row.slug}` });
      expect(res.json()).toMatchObject({ branch: "feat/x", upstreamPort: 4100 });
      // Nothing to derive: no live-status round trip for a branch preview.
      expect(live).not.toHaveBeenCalled();
      expect(() => upsertBranchPreview(app, projectId, "")).toThrow();
    });
  });

  it("rate-limits creating previews like the PR preview route (30/min)", async () => {
    const projectId = await createProject(app);
    stubBranchPreview(projectId);
    const post = () => postPreview(app, { kind: "project", projectId, branch: "feat/x" });
    for (let i = 0; i < 30; i++) expect((await post()).statusCode).toBe(201);
    expect((await post()).statusCode).toBe(429);
    vi.restoreAllMocks();
  });

  it.each<[string, "POST" | "GET" | "DELETE", string, Record<string, unknown> | undefined, number]>(
    [
      [
        "404s creating a preview for an unknown projectId",
        "POST",
        "/api/previews",
        { kind: "project", projectId: 999999 },
        404,
      ],
      [
        "rejects a project preview missing projectId",
        "POST",
        "/api/previews",
        { kind: "project" },
        400,
      ],
      [
        "rejects a malformed external url",
        "POST",
        "/api/previews",
        { kind: "external", url: "not-a-url" },
        400,
      ],
      [
        "rejects a non-http(s) external url",
        "POST",
        "/api/previews",
        { kind: "external", url: "ftp://example.com" },
        400,
      ],
      ["404s resolving an unknown slug", "GET", "/api/previews/does-not-exist", undefined, 404],
      ["404s deleting an unknown slug", "DELETE", "/api/previews/does-not-exist", undefined, 404],
    ],
  )("%s", async (_title, method, url, payload, status) => {
    const res = await app.inject({ method, url, payload });
    expect(res.statusCode).toBe(status);
  });

  it("creates, resolves, and deletes an external preview", async () => {
    const created = await postPreview(app, { kind: "external", url: "https://example.com/path" });
    expect(created.statusCode).toBe(201);
    const { slug } = created.json();
    expect(created.json()).toMatchObject({
      kind: "external",
      externalUrl: "https://example.com/path",
      projectId: null,
    });

    const resolved = await app.inject({ method: "GET", url: `/api/previews/${slug}` });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ slug, kind: "external" });

    const deleted = await app.inject({ method: "DELETE", url: `/api/previews/${slug}` });
    expect(deleted.statusCode).toBe(204);

    const afterDelete = await app.inject({ method: "GET", url: `/api/previews/${slug}` });
    expect(afterDelete.statusCode).toBe(404);
  });

  it("lists all previews and leaves get/delete working (create -> list -> get/delete round trip)", async () => {
    const projectId = await createProject(app);

    const projectPreview = await postPreview(app, { kind: "project", projectId });
    const externalPreview = await postPreview(app, {
      kind: "external",
      url: "https://example.com/list-test",
    });

    const listed = await app.inject({ method: "GET", url: "/api/previews" });
    expect(listed.statusCode).toBe(200);
    const rows = listed.json();
    expect(Array.isArray(rows)).toBe(true);

    const slugs = rows.map((r: { slug: string }) => r.slug);
    expect(slugs).toContain(projectPreview.json().slug);
    expect(slugs).toContain(externalPreview.json().slug);

    // get/delete are unaffected by the new list route.
    const slug = externalPreview.json().slug;
    const resolved = await app.inject({ method: "GET", url: `/api/previews/${slug}` });
    expect(resolved.statusCode).toBe(200);
    const deleted = await app.inject({ method: "DELETE", url: `/api/previews/${slug}` });
    expect(deleted.statusCode).toBe(204);

    const afterDelete = await app.inject({ method: "GET", url: "/api/previews" });
    expect(afterDelete.json().map((r: { slug: string }) => r.slug)).not.toContain(slug);
  });

  describe("POST /api/previews/:slug/token (issue #383)", () => {
    it("mints a bootstrap token for a known slug", async () => {
      const slug = await projectPreviewSlug(app);

      const res = await app.inject({ method: "POST", url: `/api/previews/${slug}/token` });
      expect(res.statusCode).toBe(200);
      expect(typeof res.json().token).toBe("string");
      expect(res.json().token.length).toBeGreaterThan(0);
    });

    it("404s for an unknown slug", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/previews/does-not-exist/token",
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe("GET /api/previews/:slug/open (issue #1316)", () => {
    it("redirects to the preview root with no token when PREVIEW_AUTH_REQUIRED is off", async () => {
      const slug = await projectPreviewSlug(app);

      const res = await app.inject({ method: "GET", url: `/api/previews/${slug}/open` });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`http://preview-${slug}.preview.example.com/`);
    });

    it("404s for an unknown slug", async () => {
      const res = await app.inject({ method: "GET", url: "/api/previews/does-not-exist/open" });
      expect(res.statusCode).toBe(404);
    });
  });

  it("orders results newest first (desc by createdAt)", async () => {
    // Insert directly with explicit, well-separated createdAt values so the
    // ordering assertion doesn't depend on two real-time inserts landing in
    // different seconds (the column has second-level precision).
    const external = (name: string, createdAt: string) => ({
      slug: `${name}-preview`,
      kind: "external" as const,
      externalUrl: `https://example.com/${name}`,
      createdAt: new Date(createdAt),
    });
    app.db.insert(previews).values(external("older", "2020-01-01T00:00:00Z")).run();
    app.db.insert(previews).values(external("newer", "2021-01-01T00:00:00Z")).run();

    const listed = await app.inject({ method: "GET", url: "/api/previews" });
    expect(listed.statusCode).toBe(200);
    const slugs = listed.json().map((r: { slug: string }) => r.slug);
    expect(slugs.indexOf("newer-preview")).toBeLessThan(slugs.indexOf("older-preview"));
  });

  it("carries the project checkout's branch, and null for external or remote (A6)", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "previews-branch-"));
    fs.mkdirSync(path.join(cwd, ".git"));
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/feat/links\n");
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "branchy", cwd },
    });
    const projectId = created.json().id as number;

    const preview = await postPreview(app, { kind: "project", projectId });
    // Create responses skip the branch lookup (the pane only needs the slug).
    expect(preview.json().branch).toBeUndefined();
    const slug = preview.json().slug as string;

    expect(await branchOf(app, slug)).toBe("feat/links");

    const external = await postPreview(app, { kind: "external", url: "https://example.com/x" });
    expect(external.json().branch).toBeUndefined();

    const list = await app.inject({ method: "GET", url: "/api/previews" });
    const rows = list.json() as Array<{ slug: string; branch: string | null }>;
    expect(rows.find((r) => r.slug === slug)?.branch).toBe("feat/links");
    expect(rows.find((r) => r.slug === external.json().slug)?.branch).toBeNull();

    // A detached HEAD is not a branch a consumer could link to.
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), `${"a".repeat(40)}\n`);
    expect(await branchOf(app, slug)).toBeNull();

    // A remote-hosted project's cwd is not readable here.
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/feat/links\n");
    app.db.update(projects).set({ hostId: "remote-1" }).where(eq(projects.id, projectId)).run();
    expect(await branchOf(app, slug)).toBeNull();

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  describe("branch follows the session serving the preview (A7, #2007)", () => {
    afterEach(() => vi.restoreAllMocks());

    function fakeLiveStatus(liveStatus: (ids: string[]) => Promise<unknown>) {
      vi.spyOn(sessionBackendModule, "resolveBackend").mockReturnValue({
        liveStatus: vi.fn().mockImplementation(liveStatus),
      } as unknown as ReturnType<typeof sessionBackendModule.resolveBackend>);
    }

    // Answers for whichever session ids the route asks about.
    const fakeLive = (liveBranch: string | null) =>
      fakeLiveStatus(async (ids) => Object.fromEntries(ids.map((id) => [id, { liveBranch }])));

    async function setup(app: App) {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "previews-session-"));
      fs.mkdirSync(path.join(cwd, ".git"));
      fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main-checkout\n");
      const created = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, createDir: true, name: `sess-${Math.random()}`, cwd },
      });
      const projectId = created.json().id as number;
      const [session] = app.db
        .insert(sessions)
        .values({ projectId, command: "claude" })
        .returning()
        .all();
      return { cwd, projectId, sessionId: session.id };
    }

    it("prefers the bound session's live branch, then its worktree, then the checkout", async () => {
      const { cwd, projectId, sessionId } = await setup(app);
      fakeLive("feat/live");

      // Binding happens server-side (dev-server accept), not via the POST body.
      const bound = getOrCreateProjectPreview(app, projectId, sessionId);
      expect(bound.sessionId).toBe(sessionId);
      const slug = bound.slug;
      expect(await branchOf(app, slug)).toBe("feat/live");

      // No live branch yet: the session's tracked worktree wins over the checkout.
      vi.restoreAllMocks();
      fakeLiveStatus(async () => ({}));
      trackLocalPreviewWorktree(sessionId, {
        worktreePath: path.join(cwd, "wt"),
        branch: "feat/worktree",
        worktreeRefresh: false,
        parentCwd: cwd,
        projectId,
      });
      expect(await branchOf(app, slug)).toBe("feat/worktree");

      deletePreviewWorktree(sessionId);
      expect(await branchOf(app, slug)).toBe("main-checkout");

      // A throwing backend (unreachable host) degrades to the checkout.
      vi.restoreAllMocks();
      fakeLiveStatus(async () => {
        throw new Error("down");
      });
      expect(await branchOf(app, slug)).toBe("main-checkout");

      fs.rmSync(cwd, { recursive: true, force: true });
    });

    it("ignores a session of another project and unbinds when the session is deleted", async () => {
      const a = await setup(app);
      const b = await setup(app);
      fakeLive("feat/live");

      const res = getOrCreateProjectPreview(app, a.projectId, b.sessionId);
      expect(res.sessionId).toBeNull();
      expect(await branchOf(app, res.slug)).toBe("main-checkout");

      const bound = getOrCreateProjectPreview(app, a.projectId, a.sessionId);
      expect(bound.sessionId).toBe(a.sessionId);
      const list = await app.inject({ method: "GET", url: "/api/previews" });
      expect(
        (list.json() as Array<{ slug: string; branch: string }>).find((r) => r.slug === bound.slug)
          ?.branch,
      ).toBe("feat/live");
      app.db.delete(sessions).where(eq(sessions.id, a.sessionId)).run();
      const after = await app.inject({ method: "GET", url: `/api/previews/${bound.slug}` });
      expect(after.json().sessionId).toBeNull();

      fs.rmSync(a.cwd, { recursive: true, force: true });
      fs.rmSync(b.cwd, { recursive: true, force: true });
    });

    it("resolves a remote-hosted project's branch through the host client, null on failure", async () => {
      const { cwd, projectId } = await setup(app);
      app.db.update(projects).set({ hostId: "remote-1" }).where(eq(projects.id, projectId)).run();
      const slug = getOrCreateProjectPreview(app, projectId).slug;

      const spy = vi
        .spyOn(hostGitModule, "resolveHostGitBranch")
        .mockResolvedValue({ ok: true, value: "feat/remote" });
      expect(await branchOf(app, slug)).toBe("feat/remote");
      expect(spy).toHaveBeenCalledWith(expect.anything(), "remote-1", cwd);

      // A detached HEAD (7-char SHA from the agent) is not a branch.
      spy.mockResolvedValue({ ok: true, value: "abc1234" });
      // The SHA filter lives in resolveHostGitBranch itself, so exercise it too.
      spy.mockRestore();
      vi.spyOn(
        await import("../../src/services/remote-host-client.js"),
        "getRemoteHostClient",
      ).mockReturnValue({ git: { branch: async () => "abc1234" } } as never);
      expect(await branchOf(app, slug)).toBeNull();
      vi.restoreAllMocks();
      vi.spyOn(hostGitModule, "resolveHostGitBranch").mockResolvedValue({
        ok: false,
        reason: "unreachable",
        detail: "x",
      });
      expect(await branchOf(app, slug)).toBeNull();

      fs.rmSync(cwd, { recursive: true, force: true });
    });
  });
});

describe("GET /api/previews/:slug/open with PREVIEW_AUTH_REQUIRED=true (issue #1316)", () => {
  const localTmpDb = path.join(os.tmpdir(), `previews-open-auth-test-${process.pid}.db`);
  const TEST_AUTH_TOKEN = "test-previews-open-dashboard-token-0123456789";
  const DASHBOARD_AUTH_HEADERS = { authorization: `Bearer ${TEST_AUTH_TOKEN}` };

  beforeAll(() => {
    fs.rmSync(localTmpDb, { force: true });
    process.env.DATABASE_URL = `file:${localTmpDb}`;
    process.env.PREVIEW_BASE_HOST = "preview.example.com";
    process.env.PREVIEW_AUTH_REQUIRED = "true";
    process.env.MULLION_SESSION_SECRET = "test-previews-open-session-secret-0123456789"; // pragma: allowlist secret
    process.env.MULLION_AUTH_TOKEN = TEST_AUTH_TOKEN;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(localTmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.PREVIEW_BASE_HOST;
    delete process.env.PREVIEW_AUTH_REQUIRED;
    delete process.env.MULLION_SESSION_SECRET;
    delete process.env.MULLION_AUTH_TOKEN;
  });

  async function createAuthedProjectPreview(app: App) {
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        allowDuplicate: true,
        createDir: true,
        name: "open-route-test",
        cwd: "/tmp/previews-open-test",
      },
      headers: DASHBOARD_AUTH_HEADERS,
    });
    const projectId = created.json().id as number;
    const preview = await app.inject({
      method: "POST",
      url: "/api/previews",
      payload: { kind: "project", projectId },
      headers: DASHBOARD_AUTH_HEADERS,
    });
    return preview.json().slug as string;
  }

  it("401s an unauthenticated request the same as the JSON gate would, when PREVIEW_AUTH_DASHBOARD_URL is unset", async () => {
    // This route is exempted from src/plugins/auth.ts's generic /api/* gate
    // (issue #1316, addressing review feedback that a raw JSON 401 was a
    // dead end for a plain `<a href>` navigation) — but with no dashboard
    // URL configured to redirect to, there's truly nowhere else to send an
    // unauthenticated caller, so the handler itself falls back to the same
    // plain-JSON 401 that gate would have sent.
    const app = await buildApp();
    const slug = await createAuthedProjectPreview(app);

    const res = await app.inject({ method: "GET", url: `/api/previews/${slug}/open` });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("redirects an unauthenticated request to PREVIEW_AUTH_DASHBOARD_URL when configured (issue #1316)", async () => {
    process.env.PREVIEW_AUTH_DASHBOARD_URL = "https://dashboard.example.com";
    try {
      const app = await buildApp();
      const slug = await createAuthedProjectPreview(app);

      const res = await app.inject({ method: "GET", url: `/api/previews/${slug}/open` });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("https://dashboard.example.com");
      await app.close();
    } finally {
      delete process.env.PREVIEW_AUTH_DASHBOARD_URL;
    }
  });

  it("mints a fresh bootstrap token and redirects an authenticated session to the preview, token in the query string", async () => {
    const app = await buildApp();
    const slug = await createAuthedProjectPreview(app);

    const res = await app.inject({
      method: "GET",
      url: `/api/previews/${slug}/open`,
      headers: DASHBOARD_AUTH_HEADERS,
    });
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.origin).toBe(`http://preview-${slug}.preview.example.com`);
    const token = location.searchParams.get("__mullion_preview");
    expect(token).toBeTruthy();
    expect(verifyPreviewToken(app.config.MULLION_SESSION_SECRET, token ?? undefined, slug)).toBe(
      true,
    );
    await app.close();
  });

  it("404s for an unknown slug even when authenticated", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: "/api/previews/does-not-exist/open",
      headers: DASHBOARD_AUTH_HEADERS,
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("previews route with PREVIEW_BASE_HOST unset (default, feature opt-in)", () => {
  const localTmpDb = path.join(os.tmpdir(), `previews-disabled-test-${process.pid}.db`);

  beforeAll(() => {
    fs.rmSync(localTmpDb, { force: true });
    process.env.DATABASE_URL = `file:${localTmpDb}`;
    delete process.env.PREVIEW_BASE_HOST;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(localTmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  it("registers no preview routes", async () => {
    const app = await buildApp();
    const res = await postPreview(app, { kind: "external", url: "https://example.com" });
    expect(res.statusCode).toBe(404);

    const listRes = await app.inject({ method: "GET", url: "/api/previews" });
    expect(listRes.statusCode).toBe(404);

    await app.close();
  });
});
