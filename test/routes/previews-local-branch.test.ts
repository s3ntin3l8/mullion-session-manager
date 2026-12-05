// Must come before any import that could load "node-pty"/"node:child_process"
// — see mock-pty.ts's header comment.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  appWithGitProject,
  lastSystemdRun,
  mockSpawnModule,
  setupSessionsRouteLifecycle,
} from "../helpers/sessions-routes.js";
import { POST } from "../helpers/inject.js";
import { describe, expect, it, vi, afterAll, beforeAll } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { execFileSync, spawn as spawnChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
import { gitEnv } from "../../src/services/git-env.js";

// Issue #3555 — "Preview this branch" for a LOCAL project, end to end through
// POST /api/previews with the REAL createSessionRecord (its reserved-env-key
// check included): only the process spawn is faked, the same way as the
// sessions-route suites. Before the fix the allocated port travelled as
// `env.PORT`, a reserved key, so the create was refused and the route
// answered 502 start_failed ("reserved-env-key: PORT").
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));

setupSessionsRouteLifecycle("previews-local-branch");

// The preview routes only exist with a preview base host configured.
beforeAll(() => {
  process.env.PREVIEW_BASE_HOST = "preview.example.com";
});
afterAll(() => {
  delete process.env.PREVIEW_BASE_HOST;
});

describe("POST /api/previews with a branch, local project (#3555)", () => {
  it("starts the dev server with the allocated PORT in its environment", async () => {
    // A repo with a `feat/x` branch and a dock whose preview control reads $PORT.
    const { app, cwd, projectId } = await appWithGitProject();
    execFileSync("git", ["-C", cwd, "branch", "feat/x"], { env: gitEnv() });
    fs.mkdirSync(path.join(cwd, ".crs"));
    const web = { id: "web", title: "Web", command: "vite --port $PORT", env: { A: "1" } };
    const dock = JSON.stringify({ controls: [{ ...web, preview: true }] });
    fs.writeFileSync(path.join(cwd, ".crs", "dock.json"), dock);

    const res = await POST(app, "/api/previews", { kind: "project", projectId, branch: "feat/x" });

    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { branch: string; upstreamPort: number; sessionId: number };
    expect(body.branch).toBe("feat/x");
    expect(body.upstreamPort).toBeGreaterThan(0);

    // The dtach master's spawn carries the port the preview is bound to.
    const { env } = lastSystemdRun(spawnChildProcess);
    expect(env?.PORT).toBe(String(body.upstreamPort));
    expect(env?.A).toBe("1");

    // Persisted with the session, so a reattach replays the same PORT.
    const row = app.db.select().from(sessions).where(eq(sessions.id, body.sessionId)).get();
    expect(JSON.parse(row!.env!)).toEqual({ A: "1", PORT: String(body.upstreamPort) });
  });
});
