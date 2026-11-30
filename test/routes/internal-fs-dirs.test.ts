import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { RemoteHostClient } from "../../src/services/remote-host-client.js";
import { seedAgentIdentity, clearAgentIdentity } from "../helpers/internal-routes.js";
import { agentAuth } from "../helpers/agent-identity.js";

// The agent's GET /internal/fs/dirs (the proxy target of the primary's
// GET /api/fs/dirs?hostId=…) and the RemoteHostClient method that calls it.

describe("GET /internal/fs/dirs (agent role)", () => {
  let dir: string;

  beforeAll(() => {
    process.env.MULLION_ROLE = "agent";
    seedAgentIdentity();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "internal-fs-dirs-")));
    fs.mkdirSync(path.join(dir, "child"));
    fs.writeFileSync(path.join(dir, "file.txt"), "x");
  });

  afterAll(() => {
    delete process.env.MULLION_ROLE;
    clearAgentIdentity();
    fs.rmSync(dir, { recursive: true, force: true });
    closeDb();
  });

  it("lists sub-directories anywhere on this host, not only under PROJECTS_ROOTS", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "GET",
      url: `/internal/fs/dirs?path=${encodeURIComponent(dir)}`,
      headers: agentAuth(app),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().directories).toEqual([{ name: "child", path: path.join(dir, "child") }]);
    await app.close();
  });

  it("maps a missing directory to 404 and a relative path to 400", async () => {
    const app = await buildApp();
    const missing = await app.inject({
      method: "GET",
      url: `/internal/fs/dirs?path=${encodeURIComponent("/definitely/not/here")}`,
      headers: agentAuth(app),
    });
    expect(missing.statusCode).toBe(404);
    const relative = await app.inject({
      method: "GET",
      url: "/internal/fs/dirs?path=relative",
      headers: agentAuth(app),
    });
    expect(relative.statusCode).toBe(400);
    await app.close();
  });

  it("requires the agent token", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "GET", url: "/internal/fs/dirs?path=%2F" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe("RemoteHostClient files.listDirectories", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requests /internal/fs/dirs with the path encoded and the hidden flag", async () => {
    const tunnel = await import("../../src/services/agent-channel-tunnel.js");
    const listing = { path: "/srv", parent: "/", directories: [], truncated: false };
    const spy = vi.spyOn(tunnel, "requestViaChannel").mockResolvedValue(listing);
    const client = new RemoteHostClient({
      hostId: "h1",
      resolveTransport: () => ({ kind: "channel", channel: {} as never }),
    });
    await expect(client.files.listDirectories("/srv/a b", true)).resolves.toEqual(listing);
    expect(spy).toHaveBeenCalledWith(
      "h1",
      expect.anything(),
      "/internal/fs/dirs?path=%2Fsrv%2Fa%20b&hidden=1",
      undefined,
      expect.any(Number),
    );
  });
});
