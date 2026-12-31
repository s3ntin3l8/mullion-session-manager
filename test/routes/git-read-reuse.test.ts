// The saved `git status` and diff-count answers: how long they are reused, and
// what drops them (git-status.ts's cachedGitRead, app.ts's onSend hook).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { plainNodePtyMock } from "../helpers/mock-pty.js";
import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentAuth, createInternalAgentEnv } from "../helpers/internal-routes.js";

vi.mock("node-pty", () => plainNodePtyMock());

// Passthrough spawn that records every git run's arguments.
const gitRuns = vi.hoisted(() => [] as string[][]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: ((command: string, args: string[], options: ChildProcess.SpawnOptions) => {
      if (command === "git") gitRuns.push(args);
      return actual.spawn(command, args, options);
    }) as typeof actual.spawn,
  };
});

const { buildApp } = await import("../../src/app.js");
const { sessions } = await import("../../src/db/schema.js");
const { gitEnv } = await import("../../src/services/git-env.js");
const { getGitStatus, dropSavedGitReads } = await import("../../src/services/git-status.js");
const { getDiffStats } = await import("../../src/services/git-diff.js");
const { createGitClient } = await import("../../src/services/remote-host-git.js");

const statusRuns = () => gitRuns.filter((args) => args.includes("status")).length;
const diffRuns = () => gitRuns.filter((args) => args.includes("--numstat")).length;

describe("saved git reads", () => {
  let cwd: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", env: gitEnv() });

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "git-read-reuse-"));
    git("init", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-m", "initial", "--no-verify");
    dropSavedGitReads();
    gitRuns.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  async function projectApp() {
    const app = await buildApp();
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { createDir: true, allowDuplicate: true, name: "reuse", cwd },
    });
    const id = created.json().id as number;
    const status = async () =>
      (await app.inject({ method: "GET", url: `/api/projects/git-statuses?ids=${id}` })).json()
        .projects[id];
    return { app, id, status };
  }

  it("reuses a status for 15 seconds, then runs git again", async () => {
    const { app, status } = await projectApp();
    vi.useFakeTimers({ toFake: ["Date"] });
    await status();
    const runs = statusRuns();

    vi.setSystemTime(Date.now() + 14_000);
    await status();
    expect(statusRuns()).toBe(runs);

    vi.setSystemTime(Date.now() + 1_001);
    await status();
    expect(statusRuns()).toBe(runs + 1);
    await app.close();
  });

  it("drops saved answers after a file save, upload or checkout, not after a read-only POST", async () => {
    git("branch", "other");
    const { app, id, status } = await projectApp();
    expect(await status()).toMatchObject({ branch: "main", isClean: true });

    fs.writeFileSync(path.join(cwd, "outside.txt"), "x");
    const health = await app.inject({ method: "POST", url: `/api/projects/${id}/git-health` });
    expect(health.statusCode).toBe(200);
    expect(await status()).toMatchObject({ isClean: true });

    const saved = await app.inject({
      method: "PUT",
      url: `/api/projects/${id}/file`,
      payload: { path: "b.txt", content: "b", create: true },
    });
    expect(saved.statusCode).toBe(200);
    expect((await status()).files.map((f: { path: string }) => f.path)).toContain("b.txt");

    git("clean", "-fdq"); // a checkout refuses a dirty tree
    const checkout = await app.inject({
      method: "POST",
      url: `/api/projects/${id}/git-checkout`,
      payload: { branch: "other" },
    });
    expect(checkout.json()).toMatchObject({ ok: true });
    expect(await status()).toMatchObject({ branch: "other" });

    // An upload directory that lost its own .gitignore shows in git status.
    fs.mkdirSync(path.join(cwd, ".mullion-uploads"));
    const session = app.db.insert(sessions).values({ projectId: id, command: "bash" }).returning();
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/sessions/${session.get().id}/uploads`,
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("x"),
    });
    expect(uploaded.statusCode).toBe(200);
    expect((await status()).files).toContainEqual(
      expect.objectContaining({ path: expect.stringContaining(".mullion-uploads") }),
    );
    await app.close();
  });

  it("drops saved answers after an upload on the agent that owns the checkout", async () => {
    const env = createInternalAgentEnv();
    env.setup();
    try {
      cwd = fs.mkdtempSync(path.join(env.projectsRoot, "upload-"));
      git("init", "-b", "main");
      const app = await buildApp();
      const query = `cwd=${encodeURIComponent(cwd)}`;
      const status = () =>
        app.inject({ url: `/internal/git-status?${query}`, headers: agentAuth(app) });
      await status();
      const runs = statusRuns();
      await status();
      expect(statusRuns()).toBe(runs);

      const uploaded = await app.inject({
        method: "POST",
        url: `/internal/uploads?${query}&name=a.txt`,
        headers: { ...agentAuth(app), "content-type": "application/octet-stream" },
        payload: Buffer.from("x"),
      });
      expect(uploaded.statusCode).toBe(200);
      await status();
      expect(statusRuns()).toBe(runs + 1);
      await app.close();
    } finally {
      env.teardown();
    }
  });

  it.each([
    ["getGitStatus", () => getGitStatus(cwd), () => getGitStatus(cwd, { forceFresh: true })],
    ["getDiffStats", () => getDiffStats(cwd), () => getDiffStats(cwd, undefined, { fresh: true })],
  ])("a fresh %s does not join a run in progress", async (name, cached, fresh) => {
    const runs = name === "getGitStatus" ? statusRuns : diffRuns;
    await Promise.all([cached(), cached()]);
    expect(runs()).toBe(1);
    dropSavedGitReads();
    await Promise.all([cached(), fresh()]);
    expect(runs()).toBe(3);
  });

  it("reuses diff counts for 15 seconds, then runs git again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clean = await getDiffStats(cwd);
    fs.writeFileSync(path.join(cwd, "a.txt"), "a\nb\n");

    vi.setSystemTime(Date.now() + 14_000);
    expect(await getDiffStats(cwd)).toEqual(clean);

    vi.setSystemTime(Date.now() + 1_001);
    expect(await getDiffStats(cwd)).toMatchObject({ insertions: 1 });
  });

  it("a drop retires a saved answer from a remote host", async () => {
    const request = vi.fn(async () => ({ isRepo: true, status: null }));
    const remote = createGitClient({ request: request as never });
    await remote.status(cwd);
    await remote.status(cwd);
    expect(request).toHaveBeenCalledTimes(1);
    dropSavedGitReads();
    await remote.status(cwd);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("a run overtaken by a drop does not save its answer", async () => {
    const running = getGitStatus(cwd);
    dropSavedGitReads();
    await running;
    await getGitStatus(cwd);
    expect(statusRuns()).toBe(2);
  });
});
