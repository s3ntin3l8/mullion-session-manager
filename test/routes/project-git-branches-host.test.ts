import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { eq, ne } from "drizzle-orm";
import { hosts, projects } from "../../src/db/schema.js";
import { seedHostResponse } from "../helpers/hosts.js";

// Issue #3620 — GET /api/projects/:id/git-branches?hostId=<host> lists the
// project's checkout on THAT host (the Dock's "Run on" another host), through
// the host's agent; the project's own host's local branches are not what that
// host can check out. The agent is scripted at the HTTP level.
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");

const tmpDb = path.join(os.tmpdir(), `git-branches-host-${process.pid}.db`);
const REMOTE_CWD = "/Users/dev/proj";
const MAC_REFS = {
  branches: [{ name: "mac-only", isCurrent: true }],
  worktrees: [{ path: REMOTE_CWD, branch: "mac-only", isMain: true }],
  remoteBranches: ["origin/main"],
  defaultBranch: "origin/main",
};

describe("GET /api/projects/:id/git-branches?hostId (#3620)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let agentUrls: string[];
  let localCwd: string;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    app.db.delete(projects).run();
    app.db.delete(hosts).where(ne(hosts.id, "local")).run();
    fs.rmSync(localCwd, { recursive: true, force: true });
  });

  async function setup() {
    localCwd = fs.mkdtempSync(path.join(os.tmpdir(), "git-branches-host-"));
    const hostRes = await seedHostResponse(app, {
      name: "macbook",
      baseUrl: "http://agent.invalid:1",
      token: "t",
    });
    const hostId = hostRes.json().id as string;
    const [row] = app.db
      .insert(projects)
      .values({ name: `p-${Math.random()}`, cwd: localCwd })
      .returning()
      .all();
    app.db
      .update(projects)
      .set({ hostCwds: JSON.stringify({ [hostId]: REMOTE_CWD }) })
      .where(eq(projects.id, row.id))
      .run();
    agentUrls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        agentUrls.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/internal/git-branches") {
          return new Response(JSON.stringify(MAC_REFS), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }),
    );
    return { projectId: row.id, hostId };
  }

  it("lists the branches of the project's checkout on that host", async () => {
    const { projectId, hostId } = await setup();
    const res = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/git-branches?hostId=${hostId}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(MAC_REFS);
    expect(agentUrls).toEqual([`/internal/git-branches?cwd=${encodeURIComponent(REMOTE_CWD)}`]);
  });

  it("refuses a host the project has no checkout on", async () => {
    const { projectId } = await setup();
    const res = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/git-branches?hostId=nowhere`,
    });
    expect(res.statusCode).toBe(400);
    expect(agentUrls).toEqual([]);
  });

  it("refuses hostId together with sessionId", async () => {
    const { projectId, hostId } = await setup();
    const res = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/git-branches?hostId=${hostId}&sessionId=1`,
    });
    expect(res.statusCode).toBe(400);
  });

  it("treats the project's own host as no hostId (its own checkout, locally)", async () => {
    const { projectId } = await setup();
    const res = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/git-branches?hostId=local`,
    });
    // Not a git repo locally: the same 204 as without hostId; no agent call.
    expect(res.statusCode).toBe(204);
    expect(agentUrls).toEqual([]);
  });
});
