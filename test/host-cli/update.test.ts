import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { runUpdate, type UpdateDeps } from "../../src/host-cli/update.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { spawnSelfUpdateCore } from "../../src/services/update-apply.js";
import type { UpdateCheckResult } from "../../src/shared/types.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #2194 — `mullion-host update` goes through the routes' own spawn path
// (spawnSelfUpdateCore), so its 409 and lock are theirs. Nothing here may let
// a real systemd-run fire: the spawn is stubbed, or the real core answers 409
// before it would spawn anything.

const dirs: string[] = [];
afterEach(() => rmAll(dirs));

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const release = {
  version: "1.3.0",
  releaseUrl: null,
  assetUrl: "https://github.com/a",
  checksumUrl: "https://github.com/c",
};

function deps(over: Partial<UpdateDeps> = {}): UpdateDeps {
  return {
    checkLatest: vi.fn(async (): Promise<UpdateCheckResult> => {
      throw new Error("unused");
    }),
    releaseByTag: vi.fn(async () => release),
    spawn: vi.fn(async (_ctx, body) => ({
      ok: true as const,
      status: 202 as const,
      body: { phase: "downloading" as const, version: body.version },
    })),
    log,
    ...over,
  };
}

const agentHome = (primaryVersion?: string) =>
  makeHome(dirs, {
    env: { MULLION_ROLE: "agent" },
    installJson: { role: "agent", service: "com.mullion.agent", node: "/opt/node" },
    agentStatus: { state: "ready", updatedAt: 1, ...(primaryVersion ? { primaryVersion } : {}) },
  });

describe("mullion-host update", () => {
  it("an agent updates to its primary's version through the shared spawn path", async () => {
    const home = agentHome("1.3.0");
    const d = deps();
    const out = await runUpdate(loadLayout(home), d);
    expect(out).toEqual({ exitCode: ExitCode.Ok, version: "1.3.0", phase: "downloading" });
    expect(d.releaseByTag).toHaveBeenCalledWith("s3ntin3l8/mullion-session-manager", "1.3.0");
    const [ctx, body] = vi.mocked(d.spawn!).mock.calls[0]!;
    expect(body).toEqual({
      version: "1.3.0",
      assetUrl: release.assetUrl,
      checksumUrl: release.checksumUrl,
    });
    expect(ctx).toMatchObject({ mullionHome: home, nodePath: "/opt/node" });
    // The install's .env reaches the updater, as it does from the daemon.
    expect(ctx.env?.MULLION_ROLE).toBe("agent");
    // The install's own service, never the CLI's cgroup.
    expect(ctx.resolveServiceUnit()).toBe("com.mullion.agent");
  });

  it("refuses with no target, or one equal to the installed version", async () => {
    expect((await runUpdate(loadLayout(agentHome()), deps())).exitCode).toBe(
      ExitCode.NoUpdateTarget,
    );
    expect((await runUpdate(loadLayout(agentHome("1.2.3")), deps())).exitCode).toBe(
      ExitCode.NoUpdateTarget,
    );
    // A malformed recorded version never reaches the release lookup.
    const d = deps();
    expect((await runUpdate(loadLayout(agentHome("../../x y")), d)).exitCode).toBe(
      ExitCode.NoUpdateTarget,
    );
    expect(d.releaseByTag).not.toHaveBeenCalled();
  });

  it("reports a release that cannot be resolved", async () => {
    const home = agentHome("1.3.0");
    const missing = deps({ releaseByTag: vi.fn(async () => null) });
    expect((await runUpdate(loadLayout(home), missing)).exitCode).toBe(
      ExitCode.ReleaseLookupFailed,
    );
    const failing = deps({
      releaseByTag: vi.fn(async () => {
        throw new Error("GitHub down");
      }),
    });
    expect(await runUpdate(loadLayout(home), failing)).toMatchObject({
      exitCode: ExitCode.ReleaseLookupFailed,
      error: expect.stringMatching(/GitHub down/),
    });
  });

  it("a primary updates to GitHub's latest release", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "primary" } });
    const result = (
      latestVersion: string,
      extra: Partial<UpdateCheckResult> = {},
    ): UpdateCheckResult => ({
      currentVersion: "1.2.3",
      latestVersion,
      updateAvailable: latestVersion !== "1.2.3",
      releaseUrl: null,
      assetUrl: "https://github.com/a",
      checksumUrl: "https://github.com/c",
      applyAvailable: true,
      checkedAt: 0,
      ...extra,
    });
    const d = deps({ checkLatest: vi.fn(async () => result("1.4.0")) });
    expect(await runUpdate(loadLayout(home), d)).toMatchObject({ exitCode: 0, version: "1.4.0" });
    const current = deps({ checkLatest: vi.fn(async () => result("1.2.3")) });
    expect((await runUpdate(loadLayout(home), current)).exitCode).toBe(ExitCode.NoUpdateTarget);
    const noAsset = deps({ checkLatest: vi.fn(async () => result("1.4.0", { assetUrl: null })) });
    expect((await runUpdate(loadLayout(home), noAsset)).exitCode).toBe(
      ExitCode.ReleaseLookupFailed,
    );
  });

  it("an update already in progress is the routes' own 409", async () => {
    const home = agentHome("1.3.0");
    fs.writeFileSync(
      path.join(home, ".update-status.json"),
      JSON.stringify({ phase: "installing", updatedAt: Math.floor(Date.now() / 1000) }),
    );
    const out = await runUpdate(loadLayout(home), deps({ spawn: spawnSelfUpdateCore }));
    expect(out).toMatchObject({
      exitCode: ExitCode.UpdateInProgress,
      error: "update already in progress (phase: installing)",
    });
  });

  it("any other refusal from the spawn path is a failed update", async () => {
    const home = agentHome("1.3.0");
    const out = await runUpdate(loadLayout(home), deps({ spawn: spawnSelfUpdateCore }));
    // No scripts/self-update.sh in the fake release: refused before any spawn.
    expect(out).toMatchObject({
      exitCode: ExitCode.UpdateFailed,
      error: expect.stringMatching(/self-update script not found/),
    });
  });
});
