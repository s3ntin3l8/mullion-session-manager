import { afterEach, describe, expect, it } from "vitest";
import {
  claimHostStep,
  holdHost,
  releaseHost,
  resetHostHoldsForTests,
  runningHostSteps,
  runThroughHostHold,
  trackHostRequest,
  withHostSteps,
} from "../../src/services/host-holds.js";
import { HostHeldError } from "../../src/services/remote-host-errors.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe("host holds (issue #4351)", () => {
  afterEach(() => resetHostHoldsForTests());

  it("counts a running changing request and drops it when it ends", async () => {
    const gate = deferred();
    const running = trackHostRequest(
      "h",
      "POST",
      "/internal/git-worktree",
      "{}",
      () => gate.promise,
    );
    expect(runningHostSteps("h")).toEqual(["creating a worktree"]);
    gate.resolve();
    await running;
    expect(runningHostSteps("h")).toEqual([]);
  });

  it("drops the count when the request fails", async () => {
    await expect(
      trackHostRequest("h", "POST", "/internal/git-push", "{}", () =>
        Promise.reject(new Error("x")),
      ),
    ).rejects.toThrow("x");
    expect(runningHostSteps("h")).toEqual([]);
  });

  it("does not count reads or risk-free requests, and lets them through a hold", async () => {
    holdHost("h", "box");
    for (const [method, path] of [
      ["GET", "/internal/config"],
      ["POST", "/internal/sessions/liveness"],
      ["PUT", "/internal/terminal/palette"],
      ["PUT", "/internal/background-pool"],
      ["PUT", "/internal/host-settings"],
      ["PUT", "/internal/sessions/3/github-auth"],
    ] as const) {
      await expect(trackHostRequest("h", method, path, "{}", async () => "sent")).resolves.toBe(
        "sent",
      );
    }
    expect(runningHostSteps("h")).toEqual([]);
  });

  it("refuses a changing request to a held host without sending it", async () => {
    holdHost("h", "box");
    let sent = false;
    await expect(
      trackHostRequest("h", "POST", "/internal/sessions", "{}", async () => {
        sent = true;
      }),
    ).rejects.toThrow(HostHeldError);
    expect(sent).toBe(false);
    releaseHost("h");
    await trackHostRequest("h", "POST", "/internal/sessions", "{}", async () => {
      sent = true;
    });
    expect(sent).toBe(true);
  });

  it("lets a step that began before the hold finish, as one step", async () => {
    const gate = deferred();
    const step = withHostSteps(async () => {
      expect(claimHostStep("h", "starting task #1")).toBe(true);
      await gate.promise;
      return trackHostRequest("h", "POST", "/internal/sessions", "{}", async () => {
        expect(runningHostSteps("h")).toEqual(["starting task #1"]);
        return "spawned";
      });
    });
    holdHost("h", "box");
    gate.resolve();
    await expect(step).resolves.toBe("spawned");
    expect(runningHostSteps("h")).toEqual([]);
  });

  it("refuses a new step on a held host", async () => {
    holdHost("h", "box");
    await withHostSteps(async () => expect(claimHostStep("h", "x")).toBe(false));
  });

  it("ends the permission with the step", async () => {
    let later!: () => Promise<unknown>;
    const gate = deferred();
    await withHostSteps(async () => {
      claimHostStep("h", "x");
      later = () => gate.promise;
      void gate.promise.then(async () => {
        await expect(
          trackHostRequest("h", "POST", "/internal/sessions", "{}", async () => "sent"),
        ).rejects.toThrow(HostHeldError);
      });
    });
    holdHost("h", "box");
    gate.resolve();
    await later();
  });

  it("lets the update's own request through its hold", async () => {
    holdHost("h", "box");
    await expect(
      runThroughHostHold("h", () =>
        trackHostRequest("h", "POST", "/internal/updates/apply", "{}", async () => "sent"),
      ),
    ).resolves.toBe("sent");
  });
});
