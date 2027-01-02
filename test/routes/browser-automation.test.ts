import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import {
  browserSession,
  createProjectAndSession,
  FakeLocator,
  useBrowserAutomationDb,
} from "../helpers/browser-automation-fakes.js";
import { forgetHostSettings } from "../helpers/stored-settings.js";

// POST /api/sessions/:id/browser and its /find sibling are plain REST
// endpoints, so app.inject() (not a real WebSocket) exercises them fully.
// These are the route's own checks: the browser switch, the session id, the
// stale-binding refusal for file actions, and the 400 an engine error maps
// to. What the action engine does with a body is tested in
// test/services/browser-automation-actions*.test.ts, on the same harness
// (test/helpers/browser-automation-fakes.ts). node-pty/child_process are
// faked because POST /api/sessions eagerly spawns a (mocked) pty; Playwright
// is faked — never a real Chromium in a unit test.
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
const { sessions } = await import("../../src/db/schema.js");
type App = Awaited<ReturnType<typeof buildApp>>;

const post = (app: App, sessionId: number | string, payload: object, find = false) =>
  app.inject({
    method: "POST",
    url: `/api/sessions/${sessionId}/browser${find ? "/find" : ""}`,
    payload,
  });

describe("browser automation API (issue #183)", () => {
  useBrowserAutomationDb("core");

  it("400s when BROWSER_ENABLED is false", async () => {
    delete process.env.BROWSER_ENABLED;
    forgetHostSettings();
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    expect((await post(app, sessionId, { action: "snapshot" })).statusCode).toBe(400);
    process.env.BROWSER_ENABLED = "true";
    await app.close();
    forgetHostSettings();
  });

  for (const [title, id, status] of [
    ["404s for an unknown session", 999999, 404],
    ["400s for a non-integer session id", "not-a-number", 400],
  ] as const) {
    it(title, async () => {
      const app = await buildApp();
      expect((await post(app, id, { action: "snapshot" })).statusCode).toBe(status);
      await app.close();
    });
  }

  it("returns 400 with the error message when an action throws (e.g. element not found)", async () => {
    const { app, page, act } = await browserSession(buildApp);
    const target = new FakeLocator();
    target.clickSpy.mockRejectedValueOnce(new Error("element not found: #missing"));
    page.selectorLocators.set("#missing", target);

    const res = await act({ action: "click", selector: "#missing" });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain("element not found");
    await app.close();
  });

  describe("POST /api/sessions/:id/browser/find", () => {
    for (const [title, id, payload, status] of [
      ["400s on an invalid `by` value", 1, { by: "bogus", value: "x" }, 400],
      ["404s for an unknown session", 999999, { by: "text", value: "Home" }, 404],
    ] as const) {
      it(title, async () => {
        const app = await buildApp();
        expect((await post(app, id, payload, true)).statusCode).toBe(status);
        await app.close();
      });
    }

    it("returns 400 with the error message when the locator query throws", async () => {
      const { app, page, find } = await browserSession(buildApp);
      page.getByTestIdResult.allResult = [];
      vi.spyOn(page.getByTestIdResult, "all").mockRejectedValueOnce(
        new Error("evaluation failed: bad selector"),
      );

      const res = await find({ by: "testid", value: "submit-btn" });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("bad selector");
      await app.close();
    });
  });
});

// The route's half of the browser file transfer (the engine's half is
// test/services/browser-file-transfer.test.ts): files are paths on the
// session's host, so a browser bound elsewhere is refused before the engine.
describe("browser file transfer: upload and download save", () => {
  useBrowserAutomationDb("files");

  it("refuses upload and save when the browser is bound to a host the session no longer runs on", async () => {
    const { app, sessionId } = await browserSession(buildApp);
    // Bind the browser (local), then move the session elsewhere.
    expect((await post(app, sessionId, { action: "snapshot" })).statusCode).toBe(200);
    app.db
      .update(sessions)
      .set({ hostId: "some-other-host" })
      .where(eq(sessions.id, sessionId))
      .run();

    for (const payload of [
      { action: "upload", selector: "#f", files: ["/tmp/a.png"] },
      { action: "download", save: true, timeout_ms: 0 },
    ]) {
      const res = await post(app, sessionId, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("binding_unavailable");
      expect(res.json().message).toMatch(/mullion browser unbind/);
    }
    // A download without save still works.
    expect((await post(app, sessionId, { action: "download", timeout_ms: 0 })).statusCode).toBe(
      200,
    );
    await app.close();
  });
});
