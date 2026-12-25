import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import * as hostGit from "../../src/services/host-git.js";
import {
  claimHostStep,
  holdHost,
  releaseHost,
  resetHostHoldsForTests,
  runningHostSteps,
  withHostSteps,
} from "../../src/services/host-holds.js";
import { startSetupAfterClone } from "../../src/services/setup-recipe.js";

const app = { log: { warn: vi.fn() } } as unknown as FastifyInstance;
const project = { id: 1, setupRecipe: "npm ci" };

function slowRecipe() {
  let finish!: () => void;
  const send = vi.spyOn(hostGit, "viaRemote").mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ ok: true, value: { outcome: "ok" } } as never);
    }),
  );
  return { send, finish: () => finish() };
}

describe("a setup recipe is a step of its host (issue #4351)", () => {
  afterEach(() => {
    resetHostHoldsForTests();
    vi.restoreAllMocks();
  });

  it("stays counted after the step that started it has ended", async () => {
    const recipe = slowRecipe();
    await withHostSteps(async () => {
      claimHostStep("h", "starting a session");
      startSetupAfterClone(app, project, "h", "/co");
    });
    expect(runningHostSteps("h")).toEqual(["running a setup recipe"]);
    recipe.finish();
    await vi.waitFor(() => expect(runningHostSteps("h")).toEqual([]));
  });

  it("waits for the release of a held host", async () => {
    const recipe = slowRecipe();
    holdHost("h", "box");
    startSetupAfterClone(app, project, "h", "/co");
    expect(recipe.send).not.toHaveBeenCalled();
    releaseHost("h");
    expect(recipe.send).toHaveBeenCalledTimes(1);
    recipe.finish();
    await vi.waitFor(() => expect(runningHostSteps("h")).toEqual([]));
  });
});
