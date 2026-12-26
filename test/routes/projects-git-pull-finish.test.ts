import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import Fastify from "fastify";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { spyOnRemoteGit } from "../helpers/remote-git-spy.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { agentAuth, createInternalAgentEnv } from "../helpers/internal-routes.js";
import { cutOffRepo } from "../helpers/git-cut-off-pull.js";

const tmpDb = path.join(os.tmpdir(), `projects-git-pull-finish-${process.pid}.db`);

// POST .../git-pull with `finish: true` (#4549).
describe("finishing a cut-off pull over the API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let hostId: string;

  beforeAll(async () => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    app = await buildApp();
    const host = await seedHostResponse(app, { name: "finish-host", token: "t".repeat(24) });
    hostId = host.json().id as string;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  async function createProject(cwd: string, on?: string): Promise<number> {
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "finish", cwd, ...(on ? { hostId: on } : {}) },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as number;
  }

  const pull = (projectId: number, payload?: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: `/api/projects/${projectId}/git-pull`,
      ...(payload ? { payload } : {}),
    });

  it("lists the files first on a local project, then finishes once they are named", async () => {
    const repo = cutOffRepo();
    try {
      repo.halfPull();
      repo.write("a.txt", "");
      const projectId = await createProject(repo.clone);

      expect((await pull(projectId)).json()).toMatchObject({ reason: "interrupted" });
      const listed = await pull(projectId, { finish: true });
      expect(listed.json()).toMatchObject({ reason: "interrupted", files: ["a.txt"] });
      expect(repo.read("a.txt")).toBe("");

      const done = await pull(projectId, { finish: true, confirm: ["a.txt"] });
      expect(done.statusCode).toBe(200);
      expect(done.json()).toEqual({ pulled: true, branch: "main" });
      expect(repo.read("a.txt")).toBe("a2\n");
    } finally {
      repo.remove();
    }
  }, 30_000);

  it("forwards the finish action to a remote host, and a plain pull as before", async () => {
    const projectId = await createProject("/srv/remote", hostId);
    const finish = spyOnRemoteGit("finishPull").mockResolvedValue({ pulled: true });
    const plain = spyOnRemoteGit("pull").mockResolvedValue({ pulled: true });

    expect((await pull(projectId, { finish: true, confirm: ["x"] })).statusCode).toBe(200);
    expect(finish.mock.calls).toEqual([["/srv/remote", ["x"]]]);
    expect(plain).not.toHaveBeenCalled();

    expect((await pull(projectId, { finish: false })).statusCode).toBe(200);
    expect(plain).toHaveBeenCalledOnce();
  });

  it("says an agent without the action is too old, and pulls nothing there", async () => {
    const agent = Fastify();
    const pulls: unknown[] = [];
    agent.post("/internal/git-pull", async (req) => {
      pulls.push(req.body);
      return { pulled: true };
    });
    await agent.ready();
    try {
      connectTestChannel(app, agent, hostId);
      const projectId = await createProject("/srv/old", hostId);
      const res = await pull(projectId, { finish: true });
      expect(res.statusCode).toBe(501);
      expect(res.json()).toMatchObject({
        error: "unsupported",
        message: `Host ${hostId}'s Mullion is too old for this git operation`,
      });
      expect(pulls).toEqual([]);
    } finally {
      await agent.close();
    }
  });
});

describe("the agent's finish route (#4549)", () => {
  const agentEnv = createInternalAgentEnv();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let repo: ReturnType<typeof cutOffRepo>;

  beforeAll(async () => {
    agentEnv.setup();
    repo = cutOffRepo();
    process.env.PROJECTS_ROOTS = repo.root;
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
    closeDb();
    repo.remove();
    agentEnv.teardown();
  });

  const post = (cwd: string) =>
    app.inject({
      method: "POST",
      url: "/internal/git-pull-finish",
      headers: agentAuth(app),
      payload: { cwd, confirm: [] },
    });

  it("finishes a cut-off pull, within its projects roots only", async () => {
    repo.halfPull();
    expect((await post(os.tmpdir())).statusCode).toBe(400);
    expect((await post(repo.clone)).json()).toEqual({ pulled: true, branch: "main" });
  }, 30_000);
});
