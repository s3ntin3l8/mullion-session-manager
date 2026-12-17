import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildTestApp } from "../helpers/app.js";
import { projects } from "../../src/db/schema.js";
import { clearFetchBackoff } from "../../src/services/git-fetch-backoff.js";

// Issue #4061: a background fetch that times out is logged, retried with a growing
// delay, and one slow clone does not hold up the others.
type R = { success: boolean; error?: string; timedOut?: true };
const calls: string[] = [];
let behave: (cwd: string) => Promise<R>;

vi.mock("../../src/services/git-fetch.js", () => ({
  runGitFetch: (cwd: string) => {
    calls.push(cwd);
    return behave(cwd);
  },
}));

async function waitUntil(check: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("condition never became true");
}

async function setup(cwds: string[]) {
  const app = await buildTestApp();
  app.db.delete(projects).run();
  const ids: number[] = [];
  for (const cwd of cwds) {
    const created = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, name: cwd, cwd },
    });
    await app.inject({
      method: "PATCH",
      url: `/api/projects/${created.json().id}`,
      payload: { autoFetch: true },
    });
    ids.push(created.json().id);
  }
  return { app, ids };
}

describe("gitFetcherPlugin: timeouts", () => {
  beforeEach(() => {
    calls.length = 0;
    clearFetchBackoff();
  });

  it("warns, then backs off a clone whose fetch timed out; the manual route ignores it", async () => {
    behave = async () => ({ success: false, error: "git fetch timed out", timedOut: true });
    const { app, ids } = await setup(["/tmp"]);
    const warn = vi.spyOn(app.log, "warn");
    app.reconfigureGitFetcher(1);
    await waitUntil(() => calls.length === 1);
    // Several more ticks pass; the clone is backed off, so nothing re-fetches it.
    await new Promise((r) => setTimeout(r, 2500));
    expect(calls).toHaveLength(1);
    const logged = warn.mock.calls.find(([, msg]) => /timed out/.test(String(msg)));
    expect(logged?.[0]).toMatchObject({ projectId: ids[0], hostId: "local" });

    // The manual Fetch button is not delayed, and its success ends the backoff.
    behave = async () => ({ success: true });
    const manual = await app.inject({ method: "POST", url: `/api/projects/${ids[0]}/git-fetch` });
    expect(manual.statusCode).toBe(200);
    expect(calls).toHaveLength(2);
    await waitUntil(() => calls.length >= 3);
    app.reconfigureGitFetcher(0);
  });

  it("does not stall other projects behind a slow one, nor start a second fetch on it", async () => {
    let release: (r: R) => void = () => {};
    behave = (cwd) =>
      cwd === "/tmp"
        ? new Promise<R>((resolve) => {
            release = resolve;
          })
        : Promise.resolve({ success: true });
    const { app } = await setup(["/tmp", "/var"]);
    app.reconfigureGitFetcher(1);
    // Both start in the FIRST tick: /var must not wait for /tmp, nor for a later tick.
    await waitUntil(() => calls.includes("/tmp"));
    await new Promise((r) => setTimeout(r, 400));
    expect(calls).toContain("/var");
    expect(calls).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 2100));
    expect(calls.filter((c) => c === "/tmp")).toHaveLength(1);
    expect(calls.filter((c) => c === "/var").length).toBeGreaterThan(1);
    release({ success: true });
    app.reconfigureGitFetcher(0);
  });
});
