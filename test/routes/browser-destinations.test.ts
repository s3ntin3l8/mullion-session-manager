import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as DockerDetect from "../../src/services/docker-service-detect.js";

// #3003 — the routes' own checks for the Browser pane's quick pick: id
// parsing, `?sessionId=` (where that session's browser runs), the
// preview-proxy requirement and the 404s an open's result maps to.
// What is listed and opened is browser-destinations.ts's, tested in
// test/services/browser-destinations.test.ts. Compose discovery is faked at
// getComposeServices, the one `docker` call.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "browser-destinations-"));
vi.mock("../../src/services/docker-service-detect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof DockerDetect>()),
  getComposeServices: vi.fn(async () => [
    {
      composeProject: "shop",
      service: "web",
      containerName: "shop-web-1",
      workingDir: cwd,
      state: "running",
      status: "Up 2 hours",
      imageRef: "nginx:latest",
      imageId: "sha256:x",
      buildable: false,
      pullable: true,
      composeResolvable: false,
      configFiles: [],
      envFile: null,
      configHash: "",
      publishedPorts: [8080],
    } satisfies DockerDetect.ComposeService,
  ]),
}));

const { buildApp } = await import("../../src/app.js");
const { sessions } = await import("../../src/db/schema.js");

describe("browser destinations (#3003)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let projectId: number;
  let sessionId: number;
  const list = (query = "", id: number | string = projectId) =>
    app.inject({ url: `/api/projects/${id}/browser-destinations${query}` });
  const open = (key: string, id = projectId) =>
    app.inject({
      method: "POST",
      url: `/api/projects/${id}/browser-destinations/preview`,
      payload: { key },
    });

  beforeAll(async () => {
    process.env.PREVIEW_BASE_HOST = "preview.test";
    app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: "shop", cwd },
    });
    projectId = created.json().id as number;
    sessionId = app.db
      .insert(sessions)
      .values({ projectId, command: "npm run dev", kind: "dock", name: "storybook" })
      .returning()
      .get().id;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    delete process.env.PREVIEW_BASE_HOST;
  });

  it("says where a session's browser runs, for the agent's browser", async () => {
    const res = await list(`?sessionId=${sessionId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().agentBrowser).toEqual({ hostId: "local", reason: null });
    // Without the query there is nothing to say.
    expect((await list()).json().agentBrowser).toBeNull();
    expect((await list("?sessionId=nope")).statusCode).toBe(400);
    expect((await list("?sessionId=987654")).statusCode).toBe(404);
  });

  it("answers 400 for a bad id and 404 for an unknown project", async () => {
    expect((await list("", "x")).statusCode).toBe(400);
    expect((await list("", 987654)).statusCode).toBe(404);
  });

  it("refuses a key that names no running service", async () => {
    for (const key of ["dock:999999", "compose:shop:web:9999", "dev-server", "nonsense"]) {
      expect((await open(key)).statusCode).toBe(404);
    }
    expect((await open("dock:1", 987654)).statusCode).toBe(404);
  });

  // Keep this test LAST in the describe: it closes the shared app and rebuilds
  // it with PREVIEW_BASE_HOST unset, so a test added after it would silently
  // run against an app with no preview proxy. A new test goes above it.
  it("refuses to open a running service without the preview proxy", async () => {
    await app.close();
    delete process.env.PREVIEW_BASE_HOST;
    app = await buildApp();
    const res = await open(`dock:${sessionId}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain("PREVIEW_BASE_HOST");
  });
});
