import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resetGitHubConnectionForTests } from "../../src/services/github-connection.js";
import { resetGitHubApiBaseForTests, setGitHubApiBase } from "../../src/services/github-fetch.js";
import { githubRequest } from "../../src/services/github-request.js";
import { buildTestApp } from "../helpers/app.js";

vi.mock("../../src/services/system-stats.js", () => ({
  sampleSystemStats: vi.fn(async () => ({
    sampledAt: new Date().toISOString(),
    cpu: { logicalCores: 4, loadAverage1m: 1 },
    memory: { totalBytes: 100, freeBytes: 50, severity: "normal" },
    filesystems: [],
  })),
}));

// Drops the connection while `down`, otherwise answers with `status`.
let down = true;
let status = 200;
let server: Server;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (down) return void req.socket.destroy();
    res.writeHead(status, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  resetGitHubApiBaseForTests();
  resetGitHubConnectionForTests();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// POSTs are never retried, so each call is exactly one attempt.
const post = () => githubRequest("tok", "owner", "repo", "POST", "/issues", {});

describe("GET /api/system-stats GitHub reachability", () => {
  it("reports when requests began failing, and null once GitHub answers", async () => {
    const app = await buildTestApp();
    setGitHubApiBase(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    resetGitHubConnectionForTests({ now: () => 1_000_000 });
    const github = async () => (await app.inject("/api/system-stats")).json().github;

    expect(await github()).toEqual({ unreachableSince: null });

    // The stats sample is cached by now; the outage still shows at once.
    await expect(post()).rejects.toThrow("Could not reach GitHub");
    expect(await github()).toEqual({ unreachableSince: 1_000_000 });

    // An error response still means GitHub was reached.
    down = false;
    status = 500;
    await post().catch(() => {});
    expect(await github()).toEqual({ unreachableSince: null });
  });
});
