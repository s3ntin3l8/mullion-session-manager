// A remote-hosted project's git writes reach the agent over the channel, which
// forwards only the headers it is given: a JSON body sent without
// `content-type: application/json` is answered 415 by the agent's Fastify
// (the Pull button's failure this guards). The agent here keeps Fastify's
// default JSON parser, unlike the lenient stub in project-git-repair.test.ts.
import { describe, it, expect, vi } from "vitest";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";

vi.mock("node-pty", () => plainNodePtyMock());

const { buildApp } = await import("../../src/app.js");

describe("remote-hosted project git writes send a JSON content-type", () => {
  async function withRemoteProject(
    run: (ctx: {
      app: Awaited<ReturnType<typeof buildApp>>;
      projectId: number;
      bodies: Record<string, unknown[]>;
    }) => Promise<void>,
  ) {
    const Fastify = (await import("fastify")).default;
    const bodies: Record<string, unknown[]> = {};
    const agent = Fastify();
    for (const [route, reply] of [
      ["/internal/git-pull", { pulled: false, reason: "already-up-to-date" }],
      ["/internal/git-checkout", { ok: true }],
      ["/internal/git-rebase", { ok: true }],
    ] as const) {
      agent.post(route, async (req) => {
        (bodies[route] ??= []).push(req.body);
        return reply;
      });
    }
    // The guarded branch ops list the agent's worktrees first.
    agent.get("/internal/git-branches", async () => ({ branches: [], worktrees: [] }));
    await agent.ready();
    const app = await buildApp();
    try {
      const host = await seedHostResponse(app, { name: "ct-host", token: "t" });
      connectTestChannel(app, agent, host.json().id);
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name: "remote-ct", cwd: "/x", hostId: host.json().id },
      });
      await run({ app, projectId: project.json().id, bodies });
    } finally {
      await app.close();
      await agent.close();
    }
  }

  it("git-pull reaches the agent's handler with the body parsed", async () => {
    await withRemoteProject(async ({ app, projectId, bodies }) => {
      const res = await app.inject({ method: "POST", url: `/api/projects/${projectId}/git-pull` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ pulled: false, reason: "already-up-to-date" });
      expect(bodies["/internal/git-pull"]).toEqual([{ cwd: "/x" }]);
    });
  });

  it("git-checkout reaches the agent's handler with the body parsed", async () => {
    await withRemoteProject(async ({ app, projectId, bodies }) => {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/git-checkout`,
        payload: { branch: "feature" },
      });
      expect(res.statusCode).toBe(200);
      expect(bodies["/internal/git-checkout"]).toEqual([{ cwd: "/x", branch: "feature" }]);
    });
  });
});
