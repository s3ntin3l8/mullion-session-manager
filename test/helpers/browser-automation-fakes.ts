/**
 * Shared harness for the browser automation suites
 * (test/routes/browser-automation.test.ts, test/routes/browser.test.ts and the
 * action engine's test/services/browser-automation-actions*.test.ts, split
 * out of the route suite in #3705 and #3734): the Playwright fakes, the
 * `node-pty` / `node:child_process` / `playwright` module factories, the
 * per-file database lifecycle and the project+session fixture.
 *
 * The `vi.mock(...)` CALLS stay in each test file (a mock factory is hoisted
 * per file); they call the factories below through a dynamic import. So this
 * module must NOT gain a runtime `src/` import at top level: it is loaded
 * while those mocks are being built, and a `src/` module loaded from here
 * would pull in `node-pty` / `playwright` before the mock exists. `closeDb`
 * is imported dynamically inside the lifecycle hook for that reason.
 */
import { vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type { buildApp } from "../../src/app.js";
import { sessionBrowserTarget } from "./browser-target.js";

// node-pty/child_process are faked purely as a side effect of POST
// /api/sessions eagerly spawning a (mocked) pty (session-backend.ts); these
// routes never touch app.pty.
export function mockNodePty() {
  return {
    spawn: vi.fn(() => ({
      onData: () => ({ dispose: () => {} }),
      onExit: () => ({ dispose: () => {} }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
    })),
  };
}

export function mockChildProcess(actual: typeof ChildProcess) {
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
}

export interface FakeSnapshotElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
}

export class FakeLocator {
  clickSpy = vi.fn(async () => {});
  fillSpy = vi.fn(async (_value: string) => {});
  // Playwright's Locator.evaluate takes the in-page FUNCTION and the
  // argument to hand it — not a script string.
  evaluateSpy = vi.fn(
    async (
      _fn: ((element: unknown, arg?: unknown) => unknown) | string,
      _arg?: { ref?: string; refAttribute?: string },
    ): Promise<FakeSnapshotElement> => ({
      ref: _arg?.ref ?? "",
      role: "button",
      name: "Submit",
      tag: "button",
    }),
  );
  ariaSnapshotSpy = vi.fn(async () => "- generic: Hello");
  allResult: FakeLocator[] = [];
  pressSpy = vi.fn(async (_value: string) => {});
  typeSpy = vi.fn(async (_value: string) => {});
  selectOptionSpy = vi.fn(async (_value: unknown) => []);
  checkSpy = vi.fn(async () => {});
  uncheckSpy = vi.fn(async () => {});
  waitForSpy = vi.fn(async () => {});
  hoverSpy = vi.fn(async () => {});
  scrollIntoViewIfNeededSpy = vi.fn(async () => {});
  innerTextSpy = vi.fn(async () => "inner-text-val");
  inputValueSpy = vi.fn(async () => "input-val");
  isCheckedSpy = vi.fn(async () => true);
  // Issue #382 (3.11) — resolveSearchRoot's own resolution path:
  // page.locator(frameSelector).elementHandle() then .contentFrame().
  // Defaults to "no handle" (selector matched nothing); tests targeting an
  // iframe host element override this to resolve a FakeFrame, or to
  // resolve a handle whose contentFrame() is null (matched a non-iframe
  // element).
  elementHandleSpy = vi.fn(
    async (): Promise<{ contentFrame: () => Promise<FakeFrame | null> } | null> => null,
  );

  async click() {
    return this.clickSpy();
  }
  async fill(value: string) {
    return this.fillSpy(value);
  }
  async evaluate(
    fn: ((element: unknown, arg?: unknown) => unknown) | string,
    arg?: { ref?: string; refAttribute?: string },
  ) {
    return this.evaluateSpy(fn, arg);
  }
  async ariaSnapshot() {
    return this.ariaSnapshotSpy();
  }
  async all() {
    return this.allResult;
  }
  async press(value: string) {
    return this.pressSpy(value);
  }
  async type(value: string) {
    return this.typeSpy(value);
  }
  async selectOption(value: unknown) {
    return this.selectOptionSpy(value);
  }
  async check() {
    return this.checkSpy();
  }
  async uncheck() {
    return this.uncheckSpy();
  }
  async waitFor() {
    return this.waitForSpy();
  }
  async hover() {
    return this.hoverSpy();
  }
  async scrollIntoViewIfNeeded() {
    return this.scrollIntoViewIfNeededSpy();
  }
  async innerText() {
    return this.innerTextSpy();
  }
  async inputValue() {
    return this.inputValueSpy();
  }
  async isChecked() {
    return this.isCheckedSpy();
  }
  async elementHandle() {
    return this.elementHandleSpy();
  }
}

// Issue #382 (3.11) — a fake `Frame`: implements exactly the SearchRoot
// surface executeBrowserAction/executeBrowserFind actually call on it
// (`locator`, `evaluate`, `waitForSelector`, `content`, the `getBy*`
// family), independent of FakePage so a frame-scoped action's snapshot/
// tagging is provably distinct from the top-level page's.
export class FakeFrame {
  bodyLocator = new FakeLocator();
  refLocators = new Map<string, FakeLocator>();
  selectorLocators = new Map<string, FakeLocator>();
  taggedElementsResult: FakeSnapshotElement[] = [];
  evalResult: unknown = null;
  evaluateSpy = vi.fn();
  getByTextResult = new FakeLocator();
  getByRoleResult = new FakeLocator();
  getByLabelResult = new FakeLocator();
  getByPlaceholderResult = new FakeLocator();
  getByTestIdResult = new FakeLocator();
  waitForSelectorSpy = vi.fn(async (_selector: string) => {});
  contentSpy = vi.fn(async () => "<html>frame</html>");

  locator(selector: string) {
    if (selector === "body") return this.bodyLocator;
    const refMatch = /\[data-mullion-ref="([^"]+)"\]/.exec(selector);
    if (refMatch) return this.refLocators.get(refMatch[1]) ?? new FakeLocator();
    return this.selectorLocators.get(selector) ?? new FakeLocator();
  }
  async evaluate(script: string) {
    this.evaluateSpy(script);
    if (script.includes("data-mullion-ref")) return this.taggedElementsResult;
    return this.evalResult;
  }
  getByText() {
    return this.getByTextResult;
  }
  getByRole() {
    return this.getByRoleResult;
  }
  getByLabel() {
    return this.getByLabelResult;
  }
  getByPlaceholder() {
    return this.getByPlaceholderResult;
  }
  getByTestId() {
    return this.getByTestIdResult;
  }
  async waitForSelector(selector: string) {
    return this.waitForSelectorSpy(selector);
  }
  async content() {
    return this.contentSpy();
  }
}

export class FakePage extends EventEmitter {
  currentUrl = "about:blank";
  titleValue = "Test Page";
  screenshotBuffer = Buffer.from("PNGDATA");
  evalResult: unknown = null;
  taggedElementsResult: FakeSnapshotElement[] = [];
  gotoSpy = vi.fn(async (url: string, _opts?: unknown) => {
    this.currentUrl = url;
  });
  evaluateSpy = vi.fn();
  bodyLocator = new FakeLocator();
  refLocators = new Map<string, FakeLocator>();
  selectorLocators = new Map<string, FakeLocator>();
  getByTextResult = new FakeLocator();
  getByRoleResult = new FakeLocator();
  getByLabelResult = new FakeLocator();
  getByPlaceholderResult = new FakeLocator();
  getByTestIdResult = new FakeLocator();
  waitForTimeoutSpy = vi.fn(async (_timeout: number) => {});
  waitForSelectorSpy = vi.fn(async (_selector: string) => {});
  contentSpy = vi.fn(async () => "<html></html>");

  keyboard = {
    down: vi.fn(async () => {}),
    up: vi.fn(async () => {}),
    press: vi.fn(async () => {}),
    type: vi.fn(async () => {}),
  };

  url() {
    return this.currentUrl;
  }
  async title() {
    return this.titleValue;
  }
  async goto(url: string, opts?: unknown) {
    return this.gotoSpy(url, opts);
  }
  async screenshot() {
    return this.screenshotBuffer;
  }
  async evaluate(script: string) {
    this.evaluateSpy(script);
    if (script.includes("data-mullion-ref")) return this.taggedElementsResult;
    return this.evalResult;
  }
  locator(selector: string) {
    if (selector === "body") return this.bodyLocator;
    const refMatch = /\[data-mullion-ref="([^"]+)"\]/.exec(selector);
    if (refMatch) return this.refLocators.get(refMatch[1]) ?? new FakeLocator();
    return this.selectorLocators.get(selector) ?? new FakeLocator();
  }
  getByText() {
    return this.getByTextResult;
  }
  getByRole() {
    return this.getByRoleResult;
  }
  getByLabel() {
    return this.getByLabelResult;
  }
  getByPlaceholder() {
    return this.getByPlaceholderResult;
  }
  getByTestId() {
    return this.getByTestIdResult;
  }
  async waitForTimeout(timeout: number) {
    return this.waitForTimeoutSpy(timeout);
  }
  async waitForSelector(selector: string) {
    return this.waitForSelectorSpy(selector);
  }
  async content() {
    return this.contentSpy();
  }
}

// Issue #381 (3.10) — a fake Playwright `Download`, implementing exactly the
// surface BrowserManager's page.on("download") handler calls. saveAs
// actually writes real bytes to the given path (not just a spy call) so the
// `download` action's own file-reading (for `contents`) has something real
// to read.
export class FakeDownload {
  constructor(
    private readonly filename: string,
    private readonly contents = Buffer.from("fake download contents"),
    private readonly urlValue = "http://example.com/report.csv",
  ) {}

  saveAsSpy = vi.fn(async (destPath: string) => {
    fs.writeFileSync(destPath, this.contents);
  });

  suggestedFilename() {
    return this.filename;
  }

  url() {
    return this.urlValue;
  }

  async saveAs(destPath: string) {
    return this.saveAsSpy(destPath);
  }
}

export class FakeBrowser extends EventEmitter {
  connected = true;
  isConnected() {
    return this.connected;
  }
  async newContext() {
    return { close: async () => {}, newPage: async () => new FakePage() };
  }
  async close() {
    this.connected = false;
  }
}

export const launchedPages: FakePage[] = [];

export function mockPlaywright() {
  return {
    chromium: {
      launch: vi.fn(async () => {
        const browser = new FakeBrowser();
        const page = new FakePage();
        launchedPages.push(page);
        browser.newContext = async () => ({
          newPage: async () => page,
          close: async () => {},
        });
        return browser;
      }),
    },
  };
}

/**
 * A per-file BROWSER_DATA_DIR. BrowserManager keys a target's downloads dir
 * by project id and sweeps it on launch and close, and every suite's
 * database starts its ids at 1: suites running side by side on the default
 * data dir would delete each other's downloads.
 */
export function useIsolatedBrowserDataDir(): void {
  let dir = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-data-"));
    process.env.BROWSER_DATA_DIR = dir;
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.BROWSER_DATA_DIR;
  });
}

/**
 * The per-file database lifecycle (named by `slug`, because suites in one
 * worker share a pid), its own browser data dir, the BROWSER_ENABLED flag, and the per-test reset of
 * `launchedPages`. Registered on the calling describe.
 */
export function useBrowserAutomationDb(slug: string): void {
  useIsolatedBrowserDataDir();
  const tmpDb = path.join(os.tmpdir(), `browser-automation-test-${slug}-${process.pid}.db`);

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.BROWSER_ENABLED = "true";
  });

  afterAll(async () => {
    const { closeDb } = await import("../../src/db/client.js");
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
    delete process.env.BROWSER_ENABLED;
  });

  afterEach(() => void (launchedPages.length = 0));
}

export async function createProjectAndSession(app: Awaited<ReturnType<typeof buildApp>>) {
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
  // Pre-launches the project's browser (idempotent — the route handler's
  // own getOrLaunch reuses this same pooled instance) so launchedPages[0]
  // is populated *before* each test configures its FakePage's return
  // values, rather than only becoming available partway through the
  // route handler under test. Swallowed when the disabled-flag test
  // (browser-automation.test.ts) has deliberately turned BROWSER_ENABLED off first — that test never
  // reads launchedPages anyway.
  const sessionId = session.json().id as number;
  return { projectId, sessionId, target: await sessionBrowserTarget(app, projectId, sessionId) };
}

/**
 * A fresh app (built by the caller's `buildApp`, imported after its mocks)
 * with a project+session whose browser is already launched: `page` is that
 * browser's FakePage, and `act`/`find` POST a body to the session's
 * /browser and /browser/find routes. The caller closes `app`.
 */
export async function browserSession(build: typeof buildApp) {
  const app = await build();
  const { projectId, sessionId, target } = await createProjectAndSession(app);
  const post = (suffix: string) => (payload: object) =>
    app.inject({ method: "POST", url: `/api/sessions/${sessionId}/browser${suffix}`, payload });
  return {
    app,
    projectId,
    sessionId,
    target,
    page: launchedPages[0],
    act: post(""),
    find: post("/find"),
  };
}
