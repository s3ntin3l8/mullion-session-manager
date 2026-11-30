import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { HostRequestError, RemoteHostClient } from "../../src/services/remote-host-client.js";
import { taskCiUnfixablePath } from "../../src/services/task-prompt.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import { agentAuth } from "../helpers/agent-identity.js";

// The agent's GET /internal/task-ci-unfixable (the proxy target of
// SessionBackend.readTaskCiUnfixable for a remote-hosted worker) and the
// RemoteHostClient method that calls it.
const HEAD = "e".repeat(40);

describe("GET /internal/task-ci-unfixable (agent role)", () => {
  beforeAll(() => {
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
  });

  afterAll(() => {
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    closeDb();
  });

  it("returns { content: null } (200, not 404) for an absent file", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/task-ci-unfixable?taskId=999&headSha=${HEAD}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ content: null });
    await app.close();
  });

  it("returns the worker's reason, a placeholder for an empty file, and keys by head", async () => {
    const app = await buildApp();
    const dir = path.dirname(app.pty.hookSocketPath);
    const withReason = taskCiUnfixablePath(dir, 7, HEAD);
    const empty = taskCiUnfixablePath(dir, 8, HEAD);
    fs.writeFileSync(withReason, "  upstream advisory, no patch \n");
    fs.writeFileSync(empty, "  \n");
    const get = (taskId: number, sha: string) =>
      app.inject({
        method: "GET",
        url: `/internal/task-ci-unfixable?taskId=${taskId}&headSha=${sha}`,
        headers: agentAuth(app),
      });

    expect((await get(7, HEAD)).json()).toEqual({ content: "upstream advisory, no patch" });
    expect((await get(8, HEAD)).json()).toEqual({ content: "(no reason given)" });
    // A declaration about one head is invisible for another.
    expect((await get(7, "f".repeat(40))).json()).toEqual({ content: null });

    fs.rmSync(withReason, { force: true });
    fs.rmSync(empty, { force: true });
    await app.close();
  });

  it("rejects a bad taskId or headSha with 400 and never accepts a path fragment", async () => {
    const app = await buildApp();
    for (const url of [
      `/internal/task-ci-unfixable?taskId=abc&headSha=${HEAD}`,
      `/internal/task-ci-unfixable?taskId=0&headSha=${HEAD}`,
      `/internal/task-ci-unfixable?taskId=-3&headSha=${HEAD}`,
      "/internal/task-ci-unfixable?taskId=1",
      "/internal/task-ci-unfixable?taskId=1&headSha=abc",
      `/internal/task-ci-unfixable?taskId=1&headSha=${"E".repeat(40)}`,
      `/internal/task-ci-unfixable?taskId=1&headSha=${encodeURIComponent("../../etc/passwd")}`,
      `/internal/task-ci-unfixable?taskId=1&headSha=${HEAD}/../x`,
    ]) {
      const res = await app.inject({ method: "GET", url, headers: agentAuth(app) });
      expect(res.statusCode, url).toBe(400);
    }
    await app.close();
  });

  it("requires the agent token", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/task-ci-unfixable?taskId=1&headSha=${HEAD}`,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe("RemoteHostClient.sessions.readTaskCiUnfixable", () => {
  afterEach(() => vi.restoreAllMocks());

  const client = () =>
    new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });

  it("GETs /internal/task-ci-unfixable and unwraps { content }", async () => {
    const tunnel = await import("../../src/services/agent-channel-tunnel.js");
    const spy = vi.spyOn(tunnel, "requestViaChannel").mockResolvedValue({ content: "outage" });
    await expect(client().sessions.readTaskCiUnfixable(7, HEAD)).resolves.toBe("outage");
    expect(spy).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      `/internal/task-ci-unfixable?taskId=7&headSha=${HEAD}`,
      undefined,
      expect.any(Number),
    );
  });

  it("resolves null for an absent file, and throws (not null) on a 404 from an old peer", async () => {
    const tunnel = await import("../../src/services/agent-channel-tunnel.js");
    vi.spyOn(tunnel, "requestViaChannel")
      .mockResolvedValueOnce({ content: null })
      .mockRejectedValueOnce(new HostRequestError("h1", 404, "nf"));
    await expect(client().sessions.readTaskCiUnfixable(7, HEAD)).resolves.toBeNull();
    await expect(client().sessions.readTaskCiUnfixable(7, HEAD)).rejects.toThrow(HostRequestError);
  });
});
