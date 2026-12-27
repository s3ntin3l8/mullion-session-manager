import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import {
  browserSession,
  FakeLocator,
  useBrowserAutomationDb,
} from "../helpers/browser-automation-fakes.js";

// The action engine's core verbs and its `find` (executeBrowserAction /
// executeBrowserFind), driven through POST /api/sessions/:id/browser and its
// /find sibling with app.inject(). The route only resolves the session's
// target and hands the body to the engine; what these tests assert (refs,
// locators, the snapshot shape, the navigation guard) is decided here. The
// route's own checks stay in test/routes/browser-automation.test.ts. The
// Feature 3.7 actions, downloads and frames have their own
// browser-automation-actions-*.test.ts suites, on the shared harness in
// test/helpers/browser-automation-fakes.ts. node-pty/child_process are faked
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

describe("browser automation API (issue #183)", () => {
  useBrowserAutomationDb("engine");

  it("snapshot returns url/title/tree/elements", async () => {
    const { app, page, act } = await browserSession(buildApp);
    page.taggedElementsResult = [{ ref: "e1", role: "button", name: "Go", tag: "button" }];
    page.bodyLocator.ariaSnapshotSpy.mockResolvedValue("- button: Go");

    const res = await act({ action: "snapshot" });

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
    const { app, page, act } = await browserSession(buildApp);

    const res = await act({
      action: "navigate",
      url: "https://example.com",
      wait_until: "networkidle",
    });

    expect(res.statusCode).toBe(200);
    expect(page.gotoSpy).toHaveBeenCalledWith("https://example.com", { waitUntil: "networkidle" });

    await app.close();
  });

  it("says the page crashed when an action dies with it (#4413)", async () => {
    const { app, page, act } = await browserSession(buildApp);
    page.gotoSpy.mockImplementation(() => {
      throw new Error("page.goto: Page crashed");
    });

    const res = await act({ action: "navigate", url: "https://example.com" });

    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe("The page crashed. The next browser action starts a new one.");

    await app.close();
  });

  it("rejects navigate to a non-http(s) url", async () => {
    const { app, page, act } = await browserSession(buildApp);

    const res = await act({ action: "navigate", url: "file:///etc/passwd" });

    expect(res.statusCode).toBe(400);
    expect(page.gotoSpy).not.toHaveBeenCalled();

    await app.close();
  });

  it("click resolves a ref and clicks it", async () => {
    const { app, page, act } = await browserSession(buildApp);
    const target = new FakeLocator();
    page.refLocators.set("e1", target);

    const res = await act({ action: "click", ref: "e1" });

    expect(res.statusCode).toBe(200);
    expect(target.clickSpy).toHaveBeenCalled();

    await app.close();
  });

  it("click resolves a raw selector and clicks it", async () => {
    const { app, page, act } = await browserSession(buildApp);
    const target = new FakeLocator();
    page.selectorLocators.set("#submit", target);

    const res = await act({ action: "click", selector: "#submit" });

    expect(res.statusCode).toBe(200);
    expect(target.clickSpy).toHaveBeenCalled();

    await app.close();
  });

  it("click without a selector or ref is a 400", async () => {
    const { app, act } = await browserSession(buildApp);

    const res = await act({ action: "click" });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it("fill resolves a ref and fills it with the given value", async () => {
    const { app, page, act } = await browserSession(buildApp);
    const target = new FakeLocator();
    page.refLocators.set("e2", target);

    const res = await act({ action: "fill", ref: "e2", value: "hello world" });

    expect(res.statusCode).toBe(200);
    expect(target.fillSpy).toHaveBeenCalledWith("hello world");

    await app.close();
  });

  it("eval runs the script in the page and returns its result", async () => {
    const { app, page, act } = await browserSession(buildApp);
    page.evalResult = 42;

    const res = await act({ action: "eval", script: "1 + 41" });

    expect(res.statusCode).toBe(200);
    expect(res.json().result).toBe(42);
    expect(page.evaluateSpy).toHaveBeenCalledWith("1 + 41");

    await app.close();
  });

  it("screenshot returns a base64 PNG", async () => {
    const { app, act } = await browserSession(buildApp);

    const res = await act({ action: "screenshot" });

    expect(res.statusCode).toBe(200);
    expect(res.json().screenshot).toBe(Buffer.from("PNGDATA").toString("base64"));

    await app.close();
  });

  describe("POST /api/sessions/:id/browser/find", () => {
    it("finds elements by text and tags each with a ref", async () => {
      const { app, page, find } = await browserSession(buildApp);
      const match1 = new FakeLocator();
      const match2 = new FakeLocator();
      match1.evaluateSpy.mockResolvedValue({ ref: "e1", role: "link", name: "Home", tag: "a" });
      match2.evaluateSpy.mockResolvedValue({ ref: "e2", role: "link", name: "Home", tag: "a" });
      page.getByTextResult.allResult = [match1, match2];

      const res = await find({ by: "text", value: "Home" });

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
      const { app, page, find } = await browserSession(buildApp);
      const match = new FakeLocator();
      page.getByTextResult.allResult = [match];

      const res = await find({ by: "text", value: "Submit" });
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
      const { app, page, find } = await browserSession(buildApp);
      const matches = Array.from({ length: 5 }, (_, i) => {
        const m = new FakeLocator();
        m.evaluateSpy.mockResolvedValue({ ref: `e${i}`, role: "button", name: "x", tag: "button" });
        return m;
      });
      page.getByRoleResult.allResult = matches;

      const res = await find({ by: "role", value: "button", limit: 2 });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.matchCount).toBe(5);
      expect(body.elements).toHaveLength(2);

      await app.close();
    });

    it("finds by label/placeholder/testid via the matching Playwright locator method", async () => {
      const { app, page, find } = await browserSession(buildApp);
      const labelMatch = new FakeLocator();
      labelMatch.evaluateSpy.mockResolvedValue({
        ref: "e1",
        role: "textbox",
        name: "Email",
        tag: "input",
      });
      page.getByLabelResult.allResult = [labelMatch];

      const res = await find({ by: "label", value: "Email" });

      expect(res.statusCode).toBe(200);
      expect(res.json().elements).toEqual([
        { ref: "e1", role: "textbox", name: "Email", tag: "input" },
      ]);

      await app.close();
    });
  });
});
