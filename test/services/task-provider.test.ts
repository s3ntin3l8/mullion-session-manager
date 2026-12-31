// #4952 — which provider a start runs on: the decision as a table, then one new
// and one parked task through the start sweep.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";

// No real systemd/pty, real git.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (command === "git") return actual.spawn(command, args, options);
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      setImmediate(() => {
        ee.emit("exit", 0);
        ee.stdout = new EventEmitter();
        setImmediate(() => ee.emit("close", 0));
      });
      return ee;
    }),
  };
});
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../src/services/hook-adapters/codex-trust.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCodexHookTrust: () => "trusted",
}));

const { gitEnv } = await import("../../src/services/git-env.js");
const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { tasks, sessions, projects } = await import("../../src/db/schema.js");
const { applySettingsPatch, mergeSettings } = await import("../../src/services/settings.js");
const { chooseProvider } = await import("../../src/services/task-provider.js");
const { dispatchQueuedTasks, resetDispatchStateForTests } =
  await import("../../src/services/task-dispatch.js");
const { startCheck } = await import("../../src/services/task-start-check.js");
const { RATE_LIMIT_PARK_REASON } = await import("../../src/shared/constants.js");
const { runwayQuotaHold } = await import("../../src/services/task-runway-hold.js");
const { parkRateLimitedTask } = await import("../../src/services/task-rate-limit-park.js");
const { createWorktree } = await import("../../src/services/git-worktree.js");
const { applyRunwaySnapshot, resetRunwayQuarantine } =
  await import("../../src/services/runway-quarantine.js");
const { startClaimPacing } = await import("../../src/services/task-claim-pacing-sweep.js");
const pacing = await import("../../src/services/task-claim-pacing.js");
const placementPreview = await import("../../src/services/task-placement-preview.js");
const rateLimitReset = await import("../../src/services/rate-limit-reset.js");
const sessionLifecycle = await import("../../src/services/session-lifecycle.js");
const { waitForTaskRunning } = await import("../helpers/retry-task.js");
const { createTaskGitRepo, createTaskProject, git } =
  await import("../helpers/task-retry-fixture.js");

const tmpDb = path.join(os.tmpdir(), `task-provider-${process.pid}.db`);
const ALL = ["claude", "codex", "opencode", "mcode"];
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

const TIERS = {
  claude: { high: "opus", medium: "sonnet" },
  codex: { high: "gpt-high", medium: "gpt-mid" },
  opencode: { medium: "a/mid" },
  mcode: { medium: "mini" },
};

type App = Awaited<ReturnType<typeof buildApp>>;

function install(app: App, clis: string[]) {
  app.hostAgentTracker!.record("local", {
    clis: clis.map((command) => ({
      id: command,
      title: command,
      command,
      kind: "agent" as const,
      available: true,
    })) as never,
    capabilities: null,
    mullionVersion: null,
  });
}

function configure(app: App, providers: string[], providerFallback = true) {
  applySettingsPatch(app, {
    taskMaster: { providers, providerFallback },
    models: { tiers: TIERS },
  });
}

describe("provider fallback (#4952)", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.MULLION_TASK_MAX_CONCURRENT = "1000";
  });
  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.MULLION_TASK_MAX_CONCURRENT;
  });

  let app: App;
  let cwd: string;
  let projectId: number;
  beforeEach(async () => {
    resetDispatchStateForTests();
    app = await buildApp();
    app.db.delete(tasks).run();
    cwd = createTaskGitRepo("task-provider-repo-");
    projectId = await createTaskProject(app, cwd, `provider-${Math.random()}`);
    return async () => {
      vi.restoreAllMocks();
      await app.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    };
  });

  const insert = (values: Partial<typeof tasks.$inferInsert> = {}) =>
    app.db
      .insert(tasks)
      .values({ projectId, title: "t", status: "ready", ...values })
      .returning()
      .get();
  const project = () => app.db.select().from(projects).where(eq(projects.id, projectId)).get()!;
  /** A parked task on `command`, whose limit resets in `minutes`. */
  const limited = (command: string, minutes: number) =>
    insert({ agentCommand: command, rateLimitUntil: inMinutes(minutes) });

  it.each<
    [
      string,
      {
        list: string[];
        out?: Record<string, number>;
        task?: Partial<typeof tasks.$inferInsert>;
        off?: boolean;
        installed?: string[];
      },
      string,
    ]
  >([
    ["off: stays", { list: ["claude", "codex"], out: { claude: 180 }, off: true }, "claude"],
    ["out 3h: next", { list: ["claude", "codex"], out: { claude: 180 } }, "codex"],
    ["out 20m: waits", { list: ["claude", "codex"], out: { claude: 20 } }, "claude"],
    ["both out", { list: ["claude", "codex"], out: { claude: 180, codex: 90 } }, "claude"],
    [
      "second out too: third",
      { list: ["claude", "codex", "mcode"], out: { claude: 180, codex: 90 } },
      "mcode",
    ],
    [
      "next not installed",
      { list: ["claude", "codex"], out: { claude: 180 }, installed: ["claude"] },
      "claude",
    ],
    [
      "stand-in lacks the tier",
      { list: ["claude", "mcode", "codex"], out: { claude: 180 }, task: { body: "Model: high" } },
      "codex",
    ],
    [
      "stand-in lacks even a low tier",
      { list: ["claude", "codex"], out: { claude: 180 }, task: { body: "Model: low" } },
      "claude",
    ],
    [
      "High moves for its tier",
      { list: ["opencode", "codex"], task: { body: "Model: high" } },
      "codex",
    ],
    ["no tier stays", { list: ["opencode", "codex"] }, "opencode"],
    [
      "nobody has the tier: stays",
      { list: ["opencode", "mcode"], task: { body: "Model: high" } },
      "opencode",
    ],
    [
      "chosen on the card",
      { list: ["claude", "codex"], out: { claude: 180 }, task: { agent: "claude" } },
      "claude",
    ],
    [
      "Agent: line",
      { list: ["claude", "codex"], out: { claude: 180 }, task: { body: "Agent: claude" } },
      "claude",
    ],
    [
      "exact model",
      { list: ["claude", "codex"], out: { claude: 180 }, task: { body: "Model: opus" } },
      "claude",
    ],
    [
      "feature build",
      { list: ["claude", "codex"], out: { claude: 180 }, task: { featureMode: true } },
      "claude",
    ],
  ])("%s", async (_name, c, expected) => {
    configure(app, c.list, !c.off);
    for (const [command, minutes] of Object.entries(c.out ?? {})) limited(command, minutes);
    const task = insert(c.task);
    install(app, c.installed ?? ALL);
    expect(chooseProvider(app, task, project()).command).toBe(expected);
  });

  it("holds a person's task on a session limit too", () => {
    configure(app, ["claude", "codex"]);
    insert({
      agentCommand: "claude",
      rateLimitUntil: inMinutes(20),
      lastRateLimitAt: inMinutes(-60),
    });
    const task = insert({ queuedAt: new Date() });
    expect(runwayQuotaHold(app, task, project(), "claude")).toMatchObject({ reason: "quota-held" });
  });

  it("keeps the park wait when the task's own provider is out for longer", async () => {
    configure(app, ["claude", "codex"]);
    install(app, ALL);
    limited("claude", 120);
    const task = insert({
      agentCommand: "codex",
      rateLimitUntil: inMinutes(30),
      failureReason: RATE_LIMIT_PARK_REASON,
      queuedAt: new Date(),
    });
    await expect(
      startCheck(app, task, project(), {
        overlap: { check: async () => null, peek: () => null },
      }),
    ).resolves.toMatchObject({ wait: { outcome: { detail: RATE_LIMIT_PARK_REASON } } });
    expect(app.db.select().from(tasks).where(eq(tasks.id, task.id)).get()!.failureReason).toBe(
      RATE_LIMIT_PARK_REASON,
    );
  });

  it("counts a Runway quota used up as out", () => {
    configure(app, ["claude", "codex"]);
    applySettingsPatch(app, {
      runway: { providerMap: { anthropic: "claude" }, pollSeconds: 60, headroomPercent: 0 },
    });
    applyRunwaySnapshot(app, {
      fetchedAt: new Date(),
      cards: [
        {
          providerId: "anthropic",
          windowType: "weekly",
          pctUsed: 100,
          usedValue: null,
          limitValue: null,
          isUnlimited: false,
          resetAt: inMinutes(180),
          stale: false,
          errorType: null,
        },
      ],
    });
    install(app, ALL);
    try {
      expect(chooseProvider(app, insert(), project()).command).toBe("codex");
    } finally {
      resetRunwayQuarantine();
    }
  });

  it("previews and paces a moved task on its new provider", async () => {
    configure(app, ["claude", "codex"]);
    install(app, ALL);
    limited("claude", 180);
    const task = insert({ queuedAt: new Date() });
    const preview = vi.spyOn(placementPreview, "previewTaskPlacement");

    const res = await app.inject({ url: `/api/tasks/${task.id}/placement-preview` });
    expect(res.statusCode).toBe(200);
    expect(preview.mock.lastCall?.[1].agent).toBe("codex");

    preview.mockClear();
    vi.spyOn(pacing, "claimPacing").mockReturnValue({
      hosts: new Map([["local", { reason: "loaded" }]]),
      agents: new Map(),
    } as never);
    expect(startClaimPacing(app, 1).check(task.id).held).toBe(true);
    expect(preview.mock.lastCall?.[1].agent).toBe("codex");
  });

  it("reads a stored default agent as the only provider", () => {
    const { taskMaster } = mergeSettings({ taskMaster: { defaultAgent: "codex" } });
    expect(taskMaster.providers).toEqual(["codex"]);
    expect(taskMaster.providerFallback).toBe(false);
    expect(mergeSettings({ taskMaster: { providers: ["nope"] } }).taskMaster.providers).toEqual([
      "claude",
    ]);
  });

  const row = (id: number) => app.db.select().from(tasks).where(eq(tasks.id, id)).get()!;

  it("starts a new task on the next provider, and on the first again once it has room", async () => {
    configure(app, ["claude", "codex"]);
    install(app, ALL);
    const parked = limited("claude", 180);
    app.db.update(tasks).set({ status: "backlog" }).where(eq(tasks.id, parked.id)).run();
    const first = insert({ body: "Model: high", queuedAt: new Date() });

    const events: unknown[] = [];
    app.pty.onEvent((e) => {
      if (e.kind === "provider_switch") events.push(e.payload);
    });
    await dispatchQueuedTasks(app);
    await waitForTaskRunning(app, first.id);
    expect(row(first.id)).toMatchObject({ agentCommand: "codex", model: "gpt-high", agent: null });
    expect(JSON.parse(row(first.id).providerSwitch!).change).toMatchObject({
      from: "claude",
      to: "codex",
      cause: "limit",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ from: "claude", to: "codex", cause: "limit", tier: "high" }),
    );

    app.db.delete(tasks).where(eq(tasks.id, parked.id)).run();
    const next = insert({ queuedAt: new Date() });
    install(app, ALL);
    await dispatchQueuedTasks(app);
    await waitForTaskRunning(app, next.id);
    expect(row(next.id)).toMatchObject({ agentCommand: "claude", providerSwitch: null });
  });

  it("continues a parked task on the next provider, with its commits and no old session", async () => {
    configure(app, ["claude", "codex"]);
    install(app, ALL);
    const task = insert({ status: "in_progress" });
    const branchName = `mullion/task-${task.id}-t`;
    const created = await createWorktree({ cwd, baseRef: "main", seed: branchName, branchName });
    const worktreePath = created.path as string;
    fs.writeFileSync(path.join(worktreePath, "work.txt"), "done so far");
    git(worktreePath, ["add", "-A"]);
    git(worktreePath, ["commit", "-m", "half the work", "--no-verify"]);
    const session = app.db
      .insert(sessions)
      .values({ projectId, command: "claude", status: "exited" })
      .returning()
      .get();
    app.db
      .update(tasks)
      .set({
        sessionId: session.id,
        worktreePath,
        branchName,
        agentCommand: "claude",
        claimedAt: new Date(),
        queuedAt: new Date(Date.now() - 60_000),
        lastRateLimitAt: new Date(),
        resumeSeedPrompt: "ROUND SEED",
        resumeRoundReason: "review",
      })
      .where(eq(tasks.id, task.id))
      .run();
    // Beyond the park cap: parked anyway, because Codex can take it.
    vi.spyOn(rateLimitReset, "readSessionRateLimitReset").mockResolvedValue({
      reset: inMinutes(60 * 24 * 5),
      failure: null,
      resetFailure: null,
    } as never);

    expect(await parkRateLimitedTask(app, row(task.id), session.id, projectId)).toBe(true);
    expect(row(task.id)).toMatchObject({ status: "ready", sessionId: null });
    expect(app.db.select().from(sessions).where(eq(sessions.id, session.id)).get()!.status).toBe(
      "killed",
    );

    const spawn = vi.spyOn(sessionLifecycle, "createSessionRecord");
    install(app, ALL);
    await dispatchQueuedTasks(app);
    await waitForTaskRunning(app, task.id);

    // The old provider's grace stamp must not send the new worker to review.
    expect(row(task.id)).toMatchObject({
      agentCommand: "codex",
      branchName,
      worktreePath,
      lastRateLimitAt: null,
    });
    expect(spawn.mock.calls.at(-1)?.[1].initialPrompt).not.toContain("ROUND SEED");
    expect(
      execFileSync("git", ["log", "-1", "--format=%s"], {
        cwd: worktreePath,
        env: gitEnv(),
      }).toString(),
    ).toContain("half the work");
    // Claude's limit outlives the row's own park: a new task still avoids it.
    expect(chooseProvider(app, insert(), project()).command).toBe("codex");
  });
});
