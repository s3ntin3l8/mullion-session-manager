import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  FakeLocator,
  createProjectAndSession,
  launchedPages,
  useBrowserAutomationDb,
} from "../helpers/browser-automation-fakes.js";

// POST /api/sessions/:id/browser and its /find sibling are plain REST
// endpoints, so app.inject() (not a real WebSocket) exercises them fully —
// no server/listen setup needed, unlike test/routes/browser.test.ts.
// node-pty/child_process are faked purely as a side effect of POST
// /api/sessions eagerly spawning a (mocked) pty (session-backend.ts); these
// routes never touch app.pty. Playwright is faked the same way
// test/services/browser-manager.test.ts and test/routes/browser.test.ts fake
// it — never launch a real Chromium in a unit test.
//
// The action endpoint's core verbs and /find live here; the Feature 3.7
// actions, downloads and frames have their own browser-automation-*.test.ts
// suites (#3705), on the shared harness in test/helpers/browser-automation-fakes.ts.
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

describe("browser automation API (issue #183)", () => {
  useBrowserAutomationDb("core");

  it("400s when BROWSER_ENABLED is false", async () => {
    delete process.env.BROWSER_ENABLED;
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "snapshot" },
    });
    expect(res.statusCode).toBe(400);

    process.env.BROWSER_ENABLED = "true";
    await app.close();
  });

  it("404s for an unknown session", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/999999/browser",
      payload: { action: "snapshot" },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it("400s for a non-integer session id", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/sessions/not-a-number/browser",
      payload: { action: "snapshot" },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("snapshot returns url/title/tree/elements", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    page.taggedElementsResult = [{ ref: "e1", role: "button", name: "Go", tag: "button" }];
    page.bodyLocator.ariaSnapshotSpy.mockResolvedValue("- button: Go");

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "snapshot" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.url).toBe("about:blank");
    expect(body.title).toBe("Test Page");
    expect(body.snapshot.tree).toBe("- button: Go");
    expect(body.snapshot.elements).toEqual([
      { ref: "e1", role: "button", name: "Go", tag: "button" },
    ]);

    await app.close();
  });

  it("navigate calls page.goto with the given url and wait_until", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "navigate", url: "https://example.com", wait_until: "networkidle" },
    });

    expect(res.statusCode).toBe(200);
    expect(page.gotoSpy).toHaveBeenCalledWith("https://example.com", { waitUntil: "networkidle" });

    await app.close();
  });

  it("rejects navigate to a non-http(s) url", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "navigate", url: "file:///etc/passwd" },
    });

    expect(res.statusCode).toBe(400);
    expect(page.gotoSpy).not.toHaveBeenCalled();

    await app.close();
  });

  it("click resolves a ref and clicks it", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    const target = new FakeLocator();
    page.refLocators.set("e1", target);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "click", ref: "e1" },
    });

    expect(res.statusCode).toBe(200);
    expect(target.clickSpy).toHaveBeenCalled();

    await app.close();
  });

  it("click resolves a raw selector and clicks it", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    const target = new FakeLocator();
    page.selectorLocators.set("#submit", target);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "click", selector: "#submit" },
    });

    expect(res.statusCode).toBe(200);
    expect(target.clickSpy).toHaveBeenCalled();

    await app.close();
  });

  it("click without a selector or ref is a 400", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "click" },
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("fill resolves a ref and fills it with the given value", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    const target = new FakeLocator();
    page.refLocators.set("e2", target);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "fill", ref: "e2", value: "hello world" },
    });

    expect(res.statusCode).toBe(200);
    expect(target.fillSpy).toHaveBeenCalledWith("hello world");

    await app.close();
  });

  it("eval runs the script in the page and returns its result", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    page.evalResult = 42;

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "eval", script: "1 + 41" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().result).toBe(42);
    expect(page.evaluateSpy).toHaveBeenCalledWith("1 + 41");

    await app.close();
  });

  it("screenshot returns a base64 PNG", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "screenshot" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().screenshot).toBe(Buffer.from("PNGDATA").toString("base64"));

    await app.close();
  });

  it("returns 400 with the error message when an action throws (e.g. element not found)", async () => {
    const app = await buildApp();
    const { sessionId } = await createProjectAndSession(app);
    const page = launchedPages[0];
    const target = new FakeLocator();
    target.clickSpy.mockRejectedValueOnce(new Error("element not found: #missing"));
    page.selectorLocators.set("#missing", target);

    const res = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/browser`,
      payload: { action: "click", selector: "#missing" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain("element not found");

    await app.close();
  });

  describe("POST /api/sessions/:id/browser/find", () => {
    it("finds elements by text and tags each with a ref", async () => {
      const app = await buildApp();
      const { sessionId } = await createProjectAndSession(app);
      const page = launchedPages[0];
      const match1 = new FakeLocator();
      const match2 = new FakeLocator();
      match1.evaluateSpy.mockResolvedValue({ ref: "e1", role: "link", name: "Home", tag: "a" });
      match2.evaluateSpy.mockResolvedValue({ ref: "e2", role: "link", name: "Home", tag: "a" });
      page.getByTextResult.allResult = [match1, match2];

      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/browser/find`,
        payload: { by: "text", value: "Home" },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.matchCount).toBe(2);
      expect(body.elements).toEqual([
        { ref: "e1", role: "link", name: "Home", tag: "a" },
        { ref: "e2", role: "link", name: "Home", tag: "a" },
      ]);

      await app.close();
    });

    // Regression test for a real bug (found while building the opt-in e2e
    // suite against a live Playwright browser, issue #407): the ref-tagging
    // script was passed to Locator.evaluate() as a template-literal STRING
    // rather than a real function reference. Playwright's Locator.evaluate
    // only invokes its first argument when it's actually a function —
    // passed a string, it never runs the tagger at all, so `find` silently
    // returned an unusable result against any real browser. The FakeLocator
    // mock above returns a canned object regardless of what's passed as the
    // first argument, so none of the other tests in this file would catch a
    // regression back to the string form — this test asserts the actual
    // shape of what's passed, not just what the mock returns for it.
    it("passes a real function (not a string) to Locator.evaluate, and that function tags the element correctly", async () => {
      const app = await buildApp();
      const { sessionId } = await createProjectAndSession(app);
      const page = launchedPages[0];
      const match = new FakeLocator();
      page.getByTextResult.allResult = [match];

      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/browser/find`,
        payload: { by: "text", value: "Submit" },
      });
      expect(res.statusCode).toBe(200);

      expect(match.evaluateSpy).toHaveBeenCalledTimes(1);
      const [fn, arg] = match.evaluateSpy.mock.calls[0];
      expect(typeof fn).toBe("function");

      // Invoke the real tagger against a stub DOM element, exactly what
      // Playwright's in-page evaluation does for a real function argument
      // (see UtilityScript.evaluate: isFunction ? result(...params) : result).
      const setAttribute = vi.fn();
      const stubElement = {
        setAttribute,
        getAttribute: (name: string) => (name === "aria-label" ? "Submit form" : null),
        innerText: "",
        tagName: "BUTTON",
      };
      // The production code hands Playwright the in-page FUNCTION plus the
      // argument for it — the double records both, so narrow them to that.
      if (typeof fn !== "function" || !arg) throw new Error("expected a function and an argument");
      const tagged = fn(stubElement, arg);
      expect(setAttribute).toHaveBeenCalledWith(arg.refAttribute, arg.ref);
      expect(tagged).toEqual({ ref: arg.ref, role: "button", name: "Submit form", tag: "button" });

      await app.close();
    });

    it("caps results at the given limit", async () => {
      const app = await buildApp();
      const { sessionId } = await createProjectAndSession(app);
      const page = launchedPages[0];
      const matches = Array.from({ length: 5 }, (_, i) => {
        const m = new FakeLocator();
        m.evaluateSpy.mockResolvedValue({ ref: `e${i}`, role: "button", name: "x", tag: "button" });
        return m;
      });
      page.getByRoleResult.allResult = matches;

      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/browser/find`,
        payload: { by: "role", value: "button", limit: 2 },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.matchCount).toBe(5);
      expect(body.elements).toHaveLength(2);

      await app.close();
    });

    it("finds by label/placeholder/testid via the matching Playwright locator method", async () => {
      const app = await buildApp();
      const { sessionId } = await createProjectAndSession(app);
      const page = launchedPages[0];
      const labelMatch = new FakeLocator();
      labelMatch.evaluateSpy.mockResolvedValue({
        ref: "e1",
        role: "textbox",
        name: "Email",
        tag: "input",
      });
      page.getByLabelResult.allResult = [labelMatch];

      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/browser/find`,
        payload: { by: "label", value: "Email" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().elements).toEqual([
        { ref: "e1", role: "textbox", name: "Email", tag: "input" },
      ]);

      await app.close();
    });

    it("400s on an invalid `by` value", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/api/sessions/1/browser/find",
        payload: { by: "bogus", value: "x" },
      });
      expect(res.statusCode).toBe(400);
      await app.close();
    });

    it("404s for an unknown session", async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/api/sessions/999999/browser/find",
        payload: { by: "text", value: "Home" },
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it("returns 400 with the error message when the locator query throws", async () => {
      const app = await buildApp();
      const { sessionId } = await createProjectAndSession(app);
      const page = launchedPages[0];
      page.getByTestIdResult.allResult = [];
      vi.spyOn(page.getByTestIdResult, "all").mockRejectedValueOnce(
        new Error("evaluation failed: bad selector"),
      );

      const res = await app.inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/browser/find`,
        payload: { by: "testid", value: "submit-btn" },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("bad selector");

      await app.close();
    });
  });
});
