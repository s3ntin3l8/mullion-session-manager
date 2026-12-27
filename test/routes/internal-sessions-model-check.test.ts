import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import os from "node:os";
import { promisify } from "node:util";
import type * as ChildProcess from "node:child_process";

// #2212 — the agent refuses an opencode launch whose model this host does not
// have. `opencode models` is answered by the fake execFile below.

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();
/** What each successive `opencode models` run lists; "" once used up. */
const catalogRuns: string[][] = [];
/** What `opencode models` lists in a directory with its own provider config. */
const dirCatalogs = new Map<string, string[]>();
const listModels = vi.fn(async (options?: { cwd?: string }) => ({
  stdout: (dirCatalogs.get(options?.cwd ?? "") ?? catalogRuns.shift() ?? []).join("\n"),
  stderr: "",
}));

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  const execFile = Object.assign(
    (...args: unknown[]) => (actual.execFile as (...a: unknown[]) => unknown)(...args),
    {
      [promisify.custom]: (file: string, args: string[], options: unknown) =>
        file === "opencode" && args[0] === "models"
          ? listModels(options as { cwd?: string })
          : promisify(actual.execFile)(file, args, options as object),
    },
  );
  return { ...childProcessHarness.mockModule(actual), execFile };
});
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());

const { buildApp } = await import("../../src/app.js");
const { openCodeModelAvailability, resetOpenCodeModelsCache } =
  await import("../../src/services/opencode-models.js");

const MODEL = "minimax-coding-plan/MiniMax-M2.5";
const OTHER = "anthropic/claude-sonnet-5-6";

describe("internal routes: opencode model check before a launch (#2212)", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => {
    env.setup();
  });
  afterAll(() => {
    env.teardown();
  });
  beforeEach(() => {
    ptyHarness.reset();
    childProcessHarness.reset();
    bundleSyncHarness.reset();
    resetOpenCodeModelsCache();
    catalogRuns.length = 0;
    dirCatalogs.clear();
    listModels.mockClear();
  });

  async function spawn(
    app: Awaited<ReturnType<typeof buildApp>>,
    id: string,
    extra: Record<string, unknown> = {},
  ) {
    return app.inject({
      method: "POST",
      url: "/internal/sessions",
      headers: agentAuth(app),
      payload: {
        id,
        cwd: "/tmp",
        command: "opencode",
        cols: 80,
        rows: 24,
        model: MODEL,
        ...extra,
      },
    });
  }

  it("launches a model the host lists", async () => {
    const app = await buildApp();
    catalogRuns.push([OTHER, MODEL]);
    expect((await spawn(app, "2212")).statusCode).toBe(201);
    expect(listModels).toHaveBeenCalledTimes(1);
    await app.close();
  });

  // The route's format check refuses a `#`, so this is asked directly.
  it("compares a model without its #variant suffix", async () => {
    catalogRuns.push([MODEL]);
    expect(await openCodeModelAvailability(`${MODEL}#fast`, "/tmp")).toBe("available");
  });

  it("answers 422 naming the model, and launches nothing, when a fresh list lacks it", async () => {
    const app = await buildApp();
    catalogRuns.push([OTHER]);
    const res = await spawn(app, "2213");
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toContain(`does not have the model "${MODEL}"`);
    expect(app.pty.get("2213")).toBeUndefined();
    // The list was fetched for this request, so it is not fetched again.
    expect(listModels).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("finds a model added since the list was cached", async () => {
    const app = await buildApp();
    catalogRuns.push([OTHER], [OTHER, MODEL]);
    await openCodeModelAvailability(OTHER, "/tmp");
    expect((await spawn(app, "2214")).statusCode).toBe(201);
    expect(listModels).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it("asks the CLI in the session's directory and caches each directory apart (#4749)", async () => {
    const app = await buildApp();
    const project = os.homedir();
    dirCatalogs.set(project, [OTHER, MODEL]);
    dirCatalogs.set("/tmp", [OTHER]);
    expect((await spawn(app, "4749", { cwd: "~" })).statusCode).toBe(201);
    expect((await spawn(app, "4750")).statusCode).toBe(422);
    expect((await spawn(app, "4751", { cwd: project })).statusCode).toBe(201);
    expect(listModels.mock.calls.map(([options]) => options?.cwd)).toEqual([project, "/tmp"]);
    await app.close();
  });

  it("keeps an in-flight directory list when another directory is looked up (#4749)", async () => {
    let finish!: (result: { stdout: string; stderr: string }) => void;
    listModels.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    dirCatalogs.set(os.homedir(), [MODEL]);
    const first = openCodeModelAvailability(MODEL, "/tmp");
    await openCodeModelAvailability(MODEL, os.homedir());
    const second = openCodeModelAvailability(MODEL, "/tmp");
    finish({ stdout: MODEL, stderr: "" });
    expect(await Promise.all([first, second])).toEqual(["available", "available"]);
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it("launches when the CLI lists nothing", async () => {
    const app = await buildApp();
    expect((await spawn(app, "2215")).statusCode).toBe(201);
    await app.close();
  });

  it("does not check a reattach or a session that is already running", async () => {
    const app = await buildApp();
    catalogRuns.push([MODEL]);
    expect((await spawn(app, "2216")).statusCode).toBe(201);
    resetOpenCodeModelsCache();
    listModels.mockClear();
    expect((await spawn(app, "2216")).statusCode).toBe(201);
    expect((await spawn(app, "2216", { reattachOnly: true })).statusCode).toBe(201);
    expect(listModels).not.toHaveBeenCalled();
    await app.close();
  });

  it("does not check another agent CLI", async () => {
    const app = await buildApp();
    expect((await spawn(app, "2217", { command: "claude", model: "sonnet" })).statusCode).toBe(201);
    expect(listModels).not.toHaveBeenCalled();
    await app.close();
  });
});
