import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { sql } from "drizzle-orm";
import { hosts, settings as settingsTable } from "../../src/db/schema.js";
import { readHostSettings } from "../../src/services/host-settings.js";
import { upgradeStoredSettings } from "../../src/services/settings-upgrade.js";
import { DEFAULT_SETTINGS, SETTINGS_ROW_ID } from "../../src/services/settings.js";
import { resolveTaskMasterConfig } from "../../src/services/task-config.js";

// Issue #5002 — settings in an old shape are converted and stored once, at start-up.
const tmpDb = path.join(os.tmpdir(), `settings-upgrade-test-${process.pid}.db`);
let app: FastifyInstance;

beforeAll(async () => {
  fs.rmSync(tmpDb, { force: true });
  process.env.DATABASE_URL = `file:${tmpDb}`;
  app = await buildApp();
});
beforeEach(() => {
  app.db.delete(settingsTable).run();
});
afterAll(async () => {
  await app.close();
  closeDb();
  fs.rmSync(tmpDb, { force: true });
  delete process.env.DATABASE_URL;
});

const write = (data: string) =>
  app.db.insert(settingsTable).values({ id: SETTINGS_ROW_ID, data }).run();
const rows = () => app.db.select().from(settingsTable).all();
const get = async () => (await app.inject({ url: "/api/settings" })).json();

describe("upgradeStoredSettings", () => {
  const converted = async (stored: object) => {
    app.db.delete(settingsTable).run();
    write(JSON.stringify(stored));
    upgradeStoredSettings(app.db, app.log, app.config);
    return (await get()).models;
  };

  it("gives a blob without model keys Claude Code's tiers and the default steps", async () => {
    expect(await converted({})).toEqual(DEFAULT_SETTINGS.models);
  });

  it("leaves an install on the models it started before, telling no worker anew", async () => {
    const sol = "gpt-6.2-sol";
    expect(
      await converted({
        claudeCode: {
          defaultModel: "sonnet",
          delegateModel: "sonnet",
          smallModel: "claude-haiku-5-5",
        },
        codex: { defaultModel: sol, reviewerModel: sol, delegateModel: sol },
        taskMaster: { roundModels: { feature: { claude: "opus" } } },
      }),
    ).toEqual({
      tiers: {
        claude: { max: "fable", high: "opus", medium: "sonnet", low: "haiku" },
        codex: { medium: sol },
      },
      steps: DEFAULT_SETTINGS.models.steps,
    });
  });

  it("moves a cheaper Delegate model to Low and turns the subagent step on", async () => {
    const models = await converted({
      claudeCode: { defaultModel: "opus", delegateModel: "sonnet", smallModel: "claude-haiku-5-5" },
    });
    expect(models.steps.subagent).toBe("low");
    expect(models.tiers.claude).toMatchObject({ medium: "opus", low: "sonnet" });
  });

  it("turns the subagent step on for every CLI when one Delegate was offered", async () => {
    const models = await converted({
      claudeCode: { defaultModel: "sonnet", smallModel: "claude-haiku-5-5" },
      codex: { defaultModel: "gpt-6.2-sol", delegateModel: "gpt-6.2-luna" },
    });
    expect(models.steps.subagent).toBe("low");
    expect(models.tiers.claude?.low).toBe("haiku");
  });

  it("holds a different Reviewer model in High and points Reviews at it", async () => {
    const warn = vi.spyOn(app.log, "warn");
    const stored = {
      codex: { defaultModel: "gpt-6-sol", reviewerModel: "gpt-6-astra" },
      opencode: { implementerModel: "a/b", delegateModel: "a/c", defaultSmallModel: "a/d" },
      agy: { defaultModel: "$(x)" },
      taskMaster: { defaultReviewAgent: "codex", roundModels: { ci: { codex: "gpt-6-luna" } } },
    };
    const models = await converted(stored);
    expect(models.steps).toMatchObject({ review: "high", subagent: "low" });
    expect(models.tiers).toMatchObject({
      codex: { medium: "gpt-6-sol", high: "gpt-6-astra" },
      opencode: { medium: "a/b", low: "a/c" },
    });
    expect(models.tiers.agy).toBeUndefined();
    // Each dropped value is logged.
    const logged = warn.mock.calls.map(([line]) => String(line));
    expect(logged.filter((line) => line.includes("gpt-6-luna"))).toHaveLength(1);
    expect(logged.filter((line) => line.includes("a/d"))).toHaveLength(1);
    warn.mockRestore();
  });

  it("leaves stored tiers and steps as they are", async () => {
    const models = { tiers: { claude: { medium: "sonnet" } }, steps: { review: "max" } };
    const merged = await converted({ models, claudeCode: { defaultModel: "opus" } });
    expect(merged.tiers).toEqual(models.tiers);
    expect(merged.steps.review).toBe("max");
  });

  it("converts at start-up, stores the result, and changes nothing the next time", async () => {
    write(
      JSON.stringify({
        claudeCode: { defaultModel: "opus" },
        taskMaster: { defaultAgent: "codex", roundModels: {}, maxConcurrent: 3 },
        reviewRelay: { apiUrl: "http://h:8643" },
      }),
    );
    await app.close();
    app = await buildApp();
    const body = await get();
    expect(body.models.tiers.claude.medium).toBe("opus");
    expect(body.taskMaster).toMatchObject({
      providers: ["codex"],
      providerFallback: false,
      maxConcurrent: 3,
    });
    expect(body.reviewRelay.provider).toBe("hermes");
    const stored = rows();
    const data = JSON.parse(stored[0].data);
    expect(data).not.toHaveProperty("claudeCode");
    expect(data.taskMaster).toMatchObject({ providers: ["codex"], maxConcurrent: 3 });
    expect(data.taskMaster).not.toHaveProperty("defaultAgent");

    await app.close();
    app = await buildApp();
    expect(rows()).toEqual(stored);
    expect(await get()).toEqual(body);
  });

  it("keeps a relay without an address off, and a chosen provider as it is", async () => {
    for (const reviewRelay of [{ apiUrl: " " }, { provider: "none", apiUrl: "http://h:8643" }]) {
      await converted({ reviewRelay });
      expect((await get()).reviewRelay.provider).toBe("none");
    }
  });

  it("leaves a row it cannot read untouched and logs that without its content", () => {
    const error = vi.spyOn(app.log, "error");
    write('{"claudeCode": secret-value');
    const stored = rows();
    upgradeStoredSettings(app.db, app.log, app.config);
    expect(rows()).toEqual(stored);
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0])).not.toContain("secret-value");
    error.mockRestore();
  });
});

// Issue #4986 — the variables that were also settings are copied once.
describe("the one-time copy of the environment", () => {
  const SET = {
    LOG_LEVEL: "debug",
    MULLION_PUBLIC_URL: "https://Dash.example.com/",
    MULLION_TASK_MASTER_ENABLED: true,
    MULLION_TASK_SKIP_PERMISSIONS: true,
    MULLION_TASK_MAX_CONCURRENT: 4,
    MULLION_TASK_BUDGET_MINUTES: 0,
    MULLION_TASK_PROGRESS_COMMENT_MINUTES: 30,
    MULLION_TASK_RATE_LIMIT_GRACE_MINUTES: 7,
    MULLION_TASK_RATE_LIMIT_MAX_PARK_HOURS: 12,
    MULLION_TASK_TRUSTED_LOGINS: "octocat, Bot ,OCTOCAT",
  };
  const COPIED = {
    enabled: true,
    skipPermissions: true,
    maxConcurrent: 4,
    budgetMinutes: 0,
    progressCommentMinutes: 30,
    rateLimitGraceMinutes: 7,
    rateLimitMaxParkHours: 12,
  };
  const start = (env: object = {}) =>
    upgradeStoredSettings(app.db, app.log, { ...app.config, ...env });
  const config = () => resolveTaskMasterConfig(app);

  it.each([
    ["no stored settings", null],
    [
      "every setting on the server default",
      {
        server: { logLevel: "inherit" },
        hosts: { publicUrl: "" },
        taskMaster: {
          ...{ enabled: "inherit", skipPermissions: "inherit", maxConcurrent: -1 },
          ...{ budgetMinutes: -1, progressCommentMinutes: -1, rateLimitGraceMinutes: -1 },
          ...{ rateLimitMaxParkHours: -1, trustedLogins: [] },
        },
      },
    ],
  ])("copies every variable with %s, and ignores it from then on", async (_name, stored) => {
    if (stored) write(JSON.stringify(stored));
    start(SET);
    const first = await get();
    expect(config()).toMatchObject(COPIED);
    expect(first.server.logLevel).toBe("debug");
    expect(first.hosts.publicUrl).toBe("https://dash.example.com");
    expect(first.taskMaster.trustedLogins).toEqual(["octocat", "Bot"]);

    // Removed in the UI: the variables are still set, and must not bring it back.
    const removed = { hosts: { publicUrl: "" }, taskMaster: { trustedLogins: [] } };
    const res = await app.inject({ method: "PATCH", url: "/api/settings", payload: removed });
    expect(res.statusCode).toBe(200);
    const edited = await get();
    expect(edited).toMatchObject(removed);
    start(SET);
    expect(await get()).toEqual(edited);
  });

  it("keeps what was set in the UI, and adds the variable's trusted logins", async () => {
    const taskMaster = { enabled: "off", skipPermissions: "off", maxConcurrent: 3 };
    const logins = { trustedLogins: ["Octocat", "ada"] };
    write(
      JSON.stringify({
        server: { logLevel: "warn" },
        hosts: { publicUrl: "https://ui.example.com" },
        taskMaster: { ...taskMaster, ...logins, budgetMinutes: 60 },
      }),
    );
    start(SET);
    const saved = await get();
    expect(saved.taskMaster).toMatchObject({ ...taskMaster, budgetMinutes: 60 });
    expect(saved.taskMaster.trustedLogins).toEqual(["Octocat", "ada", "Bot"]);
    expect(saved.server.logLevel).toBe("warn");
    expect(saved.hosts.publicUrl).toBe("https://ui.example.com");
  });

  it("leaves Task Master and permission skipping off when nothing is set", async () => {
    start();
    expect(config()).toMatchObject({ enabled: false, skipPermissions: false, maxConcurrent: 2 });
    expect(rows()[0].envImportedAt).toBeInstanceOf(Date);
  });

  it("stores the limit for a variable above it, and logs both values", () => {
    const warn = vi.spyOn(app.log, "warn");
    start({ MULLION_TASK_MAX_CONCURRENT: 50 });
    expect(config().maxConcurrent).toBe(20);
    expect(warn.mock.calls.map(String)).toEqual([
      expect.stringMatching(/MULLION_TASK_MAX_CONCURRENT=50 .*stored 20/),
    ]);
    warn.mockRestore();
  });

  it.each([
    ["the next start", async () => start(SET)],
    [
      "a PATCH that comes first",
      async () => {
        Object.assign(app.config, SET);
        await app.inject({ method: "PATCH", url: "/api/settings", payload: { theme: "dark" } });
      },
    ],
  ])("writes nothing when the write fails, and copies on %s", async (_name, retry) => {
    const original = { ...app.config };
    const old = { taskMaster: { enabled: "inherit", skipPermissions: "inherit" } };
    write(JSON.stringify(old));
    const before = rows();
    // Fails inside the statement, after SQLite has begun to change the row.
    app.db.$client.exec(`CREATE TRIGGER broken AFTER UPDATE ON settings
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    start(SET);
    app.db.$client.exec("DROP TRIGGER broken");
    expect(rows()).toEqual(before);
    expect(config()).toMatchObject({ enabled: false, skipPermissions: false });

    await retry();
    Object.assign(app.config, original);
    expect(config()).toMatchObject(COPIED);
  });

  it("moves this machine's browser, emulator and folder settings to its host row once", () => {
    const env = {
      ...app.config,
      BROWSER_ENABLED: true,
      DEVICE_EMULATOR_GPU: "guest",
      PROJECTS_ROOTS: "/srv/a, /srv/b",
    };
    const fromEnv = {
      browserEnabled: true,
      emulatorGpu: "guest",
      projectsRoots: ["/srv/a", "/srv/b"],
    };
    const moved = (stored: object, settings: string | null = null) => {
      app.db.delete(settingsTable).run();
      write(JSON.stringify(stored));
      app.db.update(hosts).set({ settings }).run();
      upgradeStoredSettings(app.db, app.log, env);
      return readHostSettings(app, "local");
    };
    const useEnv = { browser: { enabled: "inherit" }, devices: { emulatorGpu: null } };
    expect(moved({ ...useEnv, projectRoots: [] })).toEqual(fromEnv);
    const old = { browser: { enabled: "off" }, devices: { emulatorGpu: "host" } };
    expect(moved({ ...old, projectRoots: ["~/work"] }, '{"autoUpdateClis":["codex"]}')).toEqual({
      autoUpdateClis: ["codex"],
      browserEnabled: false,
      emulatorGpu: "host",
      projectsRoots: ["~/work"],
    });
    const data = JSON.parse(rows()[0].data);
    for (const key of ["browser", "devices", "projectRoots"]) expect(data).not.toHaveProperty(key);

    // What is stored counts from then on, an empty folder list too.
    const own = { browserEnabled: false, emulatorGpu: "auto", projectsRoots: [] };
    expect(moved(old, JSON.stringify(own))).toEqual(own);

    // A failure between the two rows leaves both as they were.
    app.db.run(
      sql`CREATE TRIGGER fail BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'x'); END`,
    );
    expect(moved(old)).toEqual({});
    expect(JSON.parse(rows()[0].data)).toEqual(old);
    app.db.run(sql`DROP TRIGGER fail`);
  });
});
