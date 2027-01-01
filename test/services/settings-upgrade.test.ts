import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { closeDb } from "../../src/db/client.js";
import { settings as settingsTable } from "../../src/db/schema.js";
import { upgradeStoredSettings } from "../../src/services/settings-upgrade.js";
import { DEFAULT_SETTINGS, SETTINGS_ROW_ID } from "../../src/services/settings.js";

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
    upgradeStoredSettings(app.db, app.log);
    return (await get()).models;
  };

  it("gives a blob without model keys Claude Code's tiers and the default steps", async () => {
    expect(await await converted({})).toEqual(DEFAULT_SETTINGS.models);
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
    expect(data.taskMaster).toEqual({ providers: ["codex"], maxConcurrent: 3 });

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

  it("creates no row on an install without one", () => {
    upgradeStoredSettings(app.db, app.log);
    expect(rows()).toEqual([]);
  });

  it("leaves a row it cannot read untouched and logs that without its content", () => {
    const error = vi.spyOn(app.log, "error");
    write('{"claudeCode": secret-value');
    const stored = rows();
    upgradeStoredSettings(app.db, app.log);
    expect(rows()).toEqual(stored);
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0])).not.toContain("secret-value");
    error.mockRestore();
  });
});
