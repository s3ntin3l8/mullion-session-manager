// Issue #4341 — a stop that failed must not be answered as a success.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import type { ScopeBackend } from "../../src/services/scope/types.js";
import { ptyHostTokenPath } from "../../src/services/pty-host-token.js";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
const { buildApp } = await import("../../src/app.js");

describe("POST /internal/sessions/:id/terminate when the stop fails", () => {
  const env = createInternalAgentEnv();
  beforeAll(() => env.setup());
  afterAll(() => env.teardown());

  it("answers with an error, keeps the session's files, and can be repeated", async () => {
    const app = await buildApp();
    const tokenFile = ptyHostTokenPath(app.pty.sessionsDir, "4341");
    fs.writeFileSync(tokenFile, "token");
    const stop = vi.fn().mockRejectedValue(new Error("could not stop session 4341"));
    const scope = vi
      .spyOn(app.pty as unknown as { scope: ScopeBackend }, "scope", "get")
      .mockReturnValue({ stop } as unknown as ScopeBackend);
    const terminate = () =>
      app.inject({
        method: "POST",
        url: "/internal/sessions/4341/terminate",
        headers: agentAuth(app),
      });

    expect((await terminate()).statusCode).toBe(500);
    expect(stop).toHaveBeenCalledWith("4341");
    expect(fs.existsSync(tokenFile)).toBe(true);

    stop.mockResolvedValue(undefined);
    expect((await terminate()).statusCode).toBe(204);
    expect(fs.existsSync(tokenFile)).toBe(false);

    scope.mockRestore();
    await app.close();
  });
});
