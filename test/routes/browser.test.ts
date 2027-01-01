import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { listSessionBrowserBindings } from "../../src/services/session-browsers.js";
import { launchedPages } from "../helpers/browser-automation-fakes.js";
import { forgetHostSettings } from "../helpers/stored-settings.js";

// The route's own half of /ws/browser/:sessionId: rejecting a bad request
// before the WS upgrade, and resolving a session's own target before handing
// the socket to attachSocketToBrowser. What the attached socket streams and
// forwards is browser-attach.ts's, tested in test/services/browser-attach.test.ts.
// A genuine WebSocket client against a real listening server (app.inject()
// can't drive a full-duplex upgrade). node-pty/child_process are faked
// because POST /api/sessions eagerly spawns a (mocked) pty; Playwright is
// faked — never a real Chromium in a unit test.
vi.mock("node-pty", async () =>
  (await import("../helpers/browser-automation-fakes.js")).mockNodePty(),
);
vi.mock("node:child_process", async (importOriginal) =>
  (await import("../helpers/browser-automation-fakes.js")).mockChildProcess(
    await importOriginal<typeof ChildProcess>(),
  ),
);
vi.mock("playwright", async () =>
  (await import("../helpers/browser-automation-fakes.js")).mockPlaywright(),
);

const { buildApp } = await import("../../src/app.js");

function waitForOpenOrClose(ws: WebSocket): Promise<"open" | "close"> {
  return new Promise((resolve) => {
    ws.addEventListener("open", () => resolve("open"), { once: true });
    ws.addEventListener("close", () => resolve("close"), { once: true });
  });
}

describe("browser route (/ws/browser/:sessionId)", () => {
  async function buildAndListen(browserEnabled = true) {
    if (browserEnabled) process.env.BROWSER_ENABLED = "true";
    else delete process.env.BROWSER_ENABLED;
    forgetHostSettings();
    const app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a real bound address");
    }
    return { app, port: address.port };
  }

  async function createProjectAndSession(app: Awaited<ReturnType<typeof buildApp>>) {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const projectId = project.json().id as number;
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    return { projectId, sessionId: session.json().id as number };
  }

  for (const [title, enabled, id] of [
    ["rejects when BROWSER_ENABLED is false", false, null],
    ["rejects an unknown sessionId before the WS upgrade completes", true, "999999"],
    ["rejects a non-integer sessionId path param", true, "not-a-number"],
  ] as const) {
    it(title, async () => {
      const { app, port } = await buildAndListen(enabled);
      const sessionId = id ?? (await createProjectAndSession(app)).sessionId;

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
      expect(await waitForOpenOrClose(ws)).toBe("close");
      if (!enabled) expect(launchedPages).toHaveLength(0);
      await app.close();
    });
  }

  it("records the session<->project browser binding on a successful connect (#182)", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId, projectId } = await createProjectAndSession(app);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);

    // The client's 'open' fires as soon as the HTTP Upgrade completes, before
    // attachSocketToBrowser has launched the browser and recorded the binding:
    // poll for it, so the write never lands on an already-closed DB.
    await vi.waitFor(
      () => {
        if (listSessionBrowserBindings(app, sessionId).length === 0) throw new Error("unbound");
      },
      { timeout: 3000, interval: 15 },
    );
    expect(listSessionBrowserBindings(app, sessionId)).toEqual([
      expect.objectContaining({ sessionId, projectId }),
    ]);

    ws.close();
    await app.close();
  });
});
