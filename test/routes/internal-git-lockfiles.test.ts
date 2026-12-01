import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInternalAgentEnv, agentAuth } from "../helpers/internal-routes.js";

vi.mock("node-pty", () => plainNodePtyMock());

const env = createInternalAgentEnv();
const { buildApp } = await import("../../src/app.js");
const { gitEnv } = await import("../../src/services/git-env.js");

describe("POST /internal/git-lockfiles (#3594)", () => {
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());

  it("lists a tracked nested lockfile and ignores an untracked one", async () => {
    const cwd = path.join(env.projectsRoot, "locks");
    fs.mkdirSync(path.join(cwd, "frontend"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "frontend", "package-lock.json"), "{}\n");
    fs.writeFileSync(path.join(cwd, "frontend", "pnpm-lock.yaml"), "untracked\n");
    execFileSync("git", ["init", "-b", "main"], { cwd, env: gitEnv() });
    execFileSync("git", ["add", "frontend/package-lock.json"], { cwd, env: gitEnv() });

    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/internal/git-lockfiles",
      headers: agentAuth(app),
      payload: { cwd },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      paths: ["frontend/package-lock.json"],
      truncated: false,
    });
    await app.close();
  });

  it("answers ok:false for a directory that is not a git repo", async () => {
    const cwd = path.join(env.projectsRoot, "not-repo");
    fs.mkdirSync(cwd, { recursive: true });
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/internal/git-lockfiles",
      headers: agentAuth(app),
      payload: { cwd },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: false });
    await app.close();
  });
});
