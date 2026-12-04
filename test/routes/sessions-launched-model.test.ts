import { describe, it, expect, beforeEach, vi } from "vitest";
// Must come before any import below that could load "node-pty" or
// "node:child_process" (see test/routes/sessions.test.ts, which this mirrors).
import { createNodePtyMock } from "../helpers/mock-pty.js";
import { mockChildProcessSpawn } from "../helpers/mock-spawn.js";
import {
  createProject,
  createSession,
  lastSystemdRun,
  waitUntil,
} from "../helpers/sessions-routes.js";
import { buildTestApp } from "../helpers/app.js";
import type * as ChildProcess from "node:child_process";
import { spawn as spawnChildProcess } from "node:child_process";

const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));
vi.mock("node:child_process", async (importOriginal) =>
  mockChildProcessSpawn(await importOriginal<typeof ChildProcess>(), { passthrough: ["git"] }),
);

// Issue #3235 — a model flag already on the command wins at launch
// (buildModelFlag skips the Mullion default), so sessions.model, which the
// quota badge and the model display read, must record that model and not the
// install default.
describe("POST /api/sessions records the model that launches", () => {
  it("records the --model a claude command already names, without doubling the flag", async () => {
    const app = await buildTestApp();
    const res = await createSession(app, await createProject(app), {
      command: "claude --model opusplan",
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().model).toBe("opusplan");
    const { args } = lastSystemdRun(spawnChildProcess);
    expect((args[args.length - 1].match(/--model/g) ?? []).length).toBe(1);
  });

  for (const { title, body, model } of [
    {
      title: "records the -m model of a codex command",
      body: { command: "codex -m o3" },
      model: "o3",
    },
    {
      // The flag on the command is what launches, so it is what is recorded.
      title: "records the command's own flag over an explicit model in the body",
      body: { command: "claude --model opusplan", model: "sonnet" },
      model: "opusplan",
    },
    {
      title: "records the --model of an agy command",
      body: { command: "agy --model gemini-4-argon-medium" },
      model: "gemini-4-argon-medium",
    },
    {
      title: "records the -m model of an mcode command",
      body: { command: "mcode -m openai/gpt-5" },
      model: "openai/gpt-5",
    },
    {
      title: "still records an explicit model for a command with no model flag",
      body: { command: "claude", model: "opusplan" },
      model: "opusplan",
    },
  ])
    it(title, async () => {
      const app = await buildTestApp();
      const res = await createSession(app, await createProject(app), body);

      expect(res.statusCode).toBe(201);
      expect(res.json().model).toBe(model);
    });
});

// Issue #1733 — the row is not the end of the story: the child's CLI has
// to actually RECEIVE the skip-permissions flag. This asserts the join
// end to end — the POST body through the spawn to the argv the agent is
// launched with — rather than the row alone. It lives here, next to the
// other "what argv does the launch use" assertions, rather than under a
// suite about READING a session's row.
describe("POST /api/sessions — skipPermissions reaches the launched argv", () => {
  let app: Awaited<ReturnType<typeof buildTestApp>>;

  // buildTestApp closes the app even when an assertion throws — this file's
  // other tests share the node-pty mock and the session/socket paths, so
  // an app left open by a failed assertion cascades into every test after
  // it.
  beforeEach(async () => {
    app = await buildTestApp();
    // Every test starts with an EMPTY spawn log: the assertions below read
    // "the last spawn", so a spawn recorded by an earlier test must not be
    // in the log (the sessions-route harness's per-test reset does this in
    // the file this suite came from).
    vi.mocked(spawnChildProcess).mockClear();
  });

  async function launchArgv(skipPermissions: boolean) {
    const projectId = await createProject(app);
    const before = vi.mocked(spawnChildProcess).mock.calls.length;

    const created = await createSession(app, projectId, { command: "claude", skipPermissions });
    expect(created.statusCode).toBe(201);

    await waitUntil(() => vi.mocked(spawnChildProcess).mock.calls.length > before);
    const spawnCall =
      vi.mocked(spawnChildProcess).mock.calls[vi.mocked(spawnChildProcess).mock.calls.length - 1];
    return [spawnCall[0], ...(spawnCall[1] ?? [])].join(" ");
  }

  it("launches with the agent's skip-permissions flag when the row says so", async () => {
    expect(await launchArgv(true)).toContain("--dangerously-skip-permissions");
  });

  it("launches WITHOUT the flag when the row says so", async () => {
    expect(await launchArgv(false)).not.toContain("--dangerously-skip-permissions");
  });
});
