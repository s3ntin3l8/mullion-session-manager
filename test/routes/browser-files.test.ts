import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import { eq } from "drizzle-orm";
import { sessionBrowserTarget } from "../helpers/browser-target.js";

// The session browser's file actions (spec: browser file transfer): `upload`
// and `download` with `save`. Same harness as browser-automation.test.ts
// (which is at its size ceiling): POST /api/sessions spawns a mocked pty, and
// Playwright is faked — never a real Chromium or a real systemd-run here.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

class FakeLocator {
  isFileInput = true;
  setInputFilesSpy = vi.fn(async (_files: string[]) => {});
  clickSpy = vi.fn(async () => {});
  async evaluate(fn: unknown) {
    // The engine's file-input probe is a real function; anything else is
    // the snapshot's ariaSnapshot path, which never calls evaluate here.
    return typeof fn === "function" ? this.isFileInput : null;
  }
  async setInputFiles(files: string[]) {
    return this.setInputFilesSpy(files);
  }
  async click() {
    return this.clickSpy();
  }
  async ariaSnapshot() {
    return "- generic: page";
  }
}

class FakePage extends EventEmitter {
  inputLocator = new FakeLocator();
  chooserSetFiles = vi.fn(async (_files: string[]) => {});
  waitForEventSpy = vi.fn(async (_event: string, _opts?: unknown) => ({
    setFiles: this.chooserSetFiles,
  }));
  url() {
    return "http://localhost/";
  }
  async title() {
    return "t";
  }
  async evaluate() {
    return [];
  }
  locator(selector: string) {
    if (selector === "body") return new FakeLocator();
    return this.inputLocator;
  }
  async waitForEvent(event: string, opts?: unknown) {
    return this.waitForEventSpy(event, opts);
  }
}

class FakeDownload {
  constructor(
    private readonly filename: string,
    private readonly contents: string,
  ) {}
  suggestedFilename() {
    return this.filename;
  }
  url() {
    return "http://example.com/x";
  }
  async saveAs(dest: string) {
    fs.writeFileSync(dest, this.contents);
  }
}

const launchedPages: FakePage[] = [];

vi.mock("playwright", () => ({
  chromium: {
    launch: vi.fn(async () => {
      const browser = new EventEmitter() as EventEmitter & Record<string, unknown>;
      const page = new FakePage();
      launchedPages.push(page);
      browser.isConnected = () => true;
      browser.close = async () => {};
      browser.newContext = async () => ({ newPage: async () => page, close: async () => {} });
      return browser;
    }),
  },
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { sessions } = await import("../../src/db/schema.js");
const { UPLOAD_MAX_FILE_BYTES } = await import("../../src/cli/browser-protocol.mjs");
const {
  resolveSessionFileScope,
  saveDownloadCopy,
  stageUploadFiles,
  validateUploadFiles,
  BrowserFileError,
  SESSION_BROWSER_FILES_BUDGET_BYTES,
} = await import("../../src/services/browser-file-transfer.js");
const { sessionFallbackTmpPath } = await import("../../src/services/session-files-cleanup.js");

const tmpDb = path.join(os.tmpdir(), `browser-files-test-${process.pid}.db`);
type App = Awaited<ReturnType<typeof buildApp>>;

describe("browser file transfer: upload and download save", () => {
  let base: string;

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
    process.env.BROWSER_ENABLED = "true";
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "browser-files-")));
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    fs.rmSync(base, { recursive: true, force: true });
    delete process.env.DATABASE_URL;
    delete process.env.BROWSER_ENABLED;
  });

  // Closed here too, so one failing test does not leave its hook socket bound
  // for the next (app.close() is idempotent).
  const apps: App[] = [];
  afterEach(async () => {
    launchedPages.length = 0;
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  const newApp = async () => {
    const app = await buildApp();
    apps.push(app);
    return app;
  };

  let n = 0;
  /** A project whose checkout is a fresh dir (never /tmp itself, which would
   * put every test file inside a root), plus a sibling dir under no root. */
  async function setup(app: App) {
    const proj = path.join(base, `proj-${++n}`);
    const outside = path.join(base, `outside-${n}`);
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: `p${n}`, cwd: proj },
    });
    const projectId = project.json().id as number;
    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const sessionId = session.json().id as number;
    await sessionBrowserTarget(app, projectId, sessionId);
    return { proj, outside, sessionId, page: launchedPages[0] };
  }

  const act = (app: App, sessionId: number, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/api/sessions/${sessionId}/browser`, payload });

  /** The staged copy the browser got for one uploaded file. */
  function expectStagedCopy(app: App, sessionId: number, staged: string, source: string) {
    const uploadsDir = path.join(app.config.SESSIONS_DIR, `${sessionId}.tmp`, "mullion-uploads");
    expect(staged.startsWith(uploadsDir + path.sep)).toBe(true);
    expect(path.basename(staged)).toBe(path.basename(source));
    expect(fs.readFileSync(staged)).toEqual(fs.readFileSync(source));
  }

  it("uploads a worktree file into a file input (a verified copy, setInputFiles)", async () => {
    const app = await newApp();
    const { proj, sessionId, page } = await setup(app);
    fs.writeFileSync(path.join(proj, "a.png"), "png");

    const res = await act(app, sessionId, {
      action: "upload",
      selector: "input[type=file]",
      files: [path.join(proj, "a.png"), "a.png"],
    });
    expect(res.statusCode).toBe(200);
    // A relative path resolves against the session's launch cwd.
    expect(res.json().uploaded).toEqual([path.join(proj, "a.png"), path.join(proj, "a.png")]);
    const [staged] = page.inputLocator.setInputFilesSpy.mock.calls[0];
    expect(staged).toHaveLength(2);
    expect(staged[0]).not.toBe(staged[1]);
    for (const copy of staged) expectStagedCopy(app, sessionId, copy, path.join(proj, "a.png"));
    await app.close();
  });

  it("answers the file chooser when the target is a button, not a file input", async () => {
    const app = await newApp();
    const { proj, sessionId, page } = await setup(app);
    fs.writeFileSync(path.join(proj, "b.txt"), "b");
    page.inputLocator.isFileInput = false;

    const res = await act(app, sessionId, {
      action: "upload",
      selector: "button.pick",
      files: [path.join(proj, "b.txt")],
    });
    expect(res.statusCode).toBe(200);
    expect(page.waitForEventSpy.mock.calls[0][0]).toBe("filechooser");
    expect(page.inputLocator.clickSpy).toHaveBeenCalled();
    const [staged] = page.chooserSetFiles.mock.calls[0];
    expectStagedCopy(app, sessionId, staged[0], path.join(proj, "b.txt"));
    expect(page.inputLocator.setInputFilesSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a file outside the session's directories: plain, via `..`, and via a symlink", async () => {
    const app = await newApp();
    const { proj, outside, sessionId, page } = await setup(app);
    const secret = path.join(outside, "id_rsa");
    fs.writeFileSync(secret, "secret");
    fs.symlinkSync(secret, path.join(proj, "innocent.txt"));

    for (const file of [
      secret,
      path.join(proj, "..", path.basename(outside), "id_rsa"),
      path.join(proj, "innocent.txt"),
    ]) {
      const res = await act(app, sessionId, { action: "upload", selector: "#f", files: [file] });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/outside this session's directories/);
      expect(res.json().message).toMatch(/copy it into your worktree or \$TMPDIR first/);
    }
    expect(page.inputLocator.setInputFilesSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a directory, a missing file, too many files, an oversized file, and no files", async () => {
    const app = await newApp();
    const { proj, sessionId } = await setup(app);
    fs.mkdirSync(path.join(proj, "dir"));
    const big = path.join(proj, "big.bin");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, UPLOAD_MAX_FILE_BYTES + 1); // sparse: no real bytes written
    fs.writeFileSync(path.join(proj, "ok.txt"), "ok");

    const cases: [unknown, RegExp][] = [
      [[path.join(proj, "dir")], /not a regular file/],
      [[path.join(proj, "nope.txt")], /no such file/],
      [Array(11).fill(path.join(proj, "ok.txt")), /at most 10 files/],
      [[big], /the limit is/],
      [[], /non-empty array/],
    ];
    for (const [files, message] of cases) {
      const res = await act(app, sessionId, { action: "upload", selector: "#f", files });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(message);
    }
    // And upload needs a target element.
    const noTarget = await act(app, sessionId, {
      action: "upload",
      files: [path.join(proj, "ok.txt")],
    });
    expect(noTarget.json().message).toMatch(/requires a selector or ref/);
    await app.close();
  });

  it("save copies each download into the session's temp dir, dedupes names, and is stable on repeat", async () => {
    const app = await newApp();
    const { proj, sessionId, page } = await setup(app);
    page.emit("download", new FakeDownload("report.csv", "first"));
    // Emitted back to back: the buffer's own file names must not collide.
    page.emit("download", new FakeDownload("report.csv", "second"));
    await vi.waitFor(async () => {
      const r = await act(app, sessionId, { action: "download", timeout_ms: 0 });
      expect(r.json().downloads).toHaveLength(2);
    });

    const res = await act(app, sessionId, { action: "download", save: true, timeout_ms: 0 });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.savedHost).toBe("local");
    for (const d of body.downloads) {
      const sha = crypto.createHash("sha256").update(fs.readFileSync(d.savedPath)).digest("hex");
      expect(d.savedSha256).toBe(sha);
    }
    const [newest, oldest] = body.downloads as { savedPath: string; path: string }[];
    // Saved newest-first, the order they are returned in.
    expect(path.basename(newest.savedPath)).toBe("report.csv");
    expect(path.basename(oldest.savedPath)).toBe("report-1.csv");
    expect(path.dirname(newest.savedPath)).toBe(path.dirname(oldest.savedPath));
    expect(path.basename(path.dirname(newest.savedPath))).toMatch(/^mullion-downloads/);
    // Each copy is its own download's bytes (completion order decides which is newest).
    expect(fs.readFileSync(newest.savedPath)).toEqual(fs.readFileSync(newest.path));
    expect(fs.readFileSync(oldest.savedPath)).toEqual(fs.readFileSync(oldest.path));
    expect([newest, oldest].map((d) => fs.readFileSync(d.savedPath, "utf8")).sort()).toEqual([
      "first",
      "second",
    ]);
    expect(newest.savedPath).not.toBe(newest.path);

    // Asking again returns the same copies, not report-2/report-3.
    const again = await act(app, sessionId, { action: "download", save: true, timeout_ms: 0 });
    expect(again.json().downloads.map((d: { savedPath: string }) => d.savedPath)).toEqual([
      newest.savedPath,
      oldest.savedPath,
    ]);

    // A saved download is an allowed upload source.
    const up = await act(app, sessionId, {
      action: "upload",
      selector: "#f",
      files: [newest.savedPath],
    });
    expect(up.statusCode).toBe(200);
    // Without save, nothing new is copied and no savedPath is returned.
    const plain = await act(app, sessionId, { action: "download", timeout_ms: 0 });
    expect(plain.json().downloads[0].savedPath).toBeUndefined();
    expect(plain.json().savedHost).toBeUndefined();
    expect(fs.existsSync(proj)).toBe(true);
    await app.close();
  });

  it("refuses upload and save when the browser is bound to a host the session no longer runs on", async () => {
    const app = await newApp();
    const { proj, sessionId } = await setup(app);
    fs.writeFileSync(path.join(proj, "a.png"), "png");
    // Bind the browser (local), then move the session elsewhere.
    expect((await act(app, sessionId, { action: "snapshot" })).statusCode).toBe(200);
    app.db
      .update(sessions)
      .set({ hostId: "some-other-host" })
      .where(eq(sessions.id, sessionId))
      .run();

    for (const payload of [
      { action: "upload", selector: "#f", files: [path.join(proj, "a.png")] },
      { action: "download", save: true, timeout_ms: 0 },
    ]) {
      const res = await act(app, sessionId, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("binding_unavailable");
      expect(res.json().message).toMatch(/mullion browser unbind/);
    }
    // A download without save still works.
    expect((await act(app, sessionId, { action: "download", timeout_ms: 0 })).statusCode).toBe(200);
    await app.close();
  });

  it("a symlink planted at the saved-downloads dir is neither an upload root nor a save target", async () => {
    const app = await newApp();
    const { outside, sessionId, page } = await setup(app);
    const tmpDir = path.join(app.config.SESSIONS_DIR, `${sessionId}.tmp`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.symlinkSync(outside, path.join(tmpDir, "mullion-downloads"));
    fs.writeFileSync(path.join(outside, "secret"), "s");

    const up = await act(app, sessionId, {
      action: "upload",
      selector: "#f",
      files: [path.join(tmpDir, "mullion-downloads", "secret")],
    });
    expect(up.statusCode).toBe(400);
    expect(up.json().message).toMatch(/outside this session's directories/);

    page.emit("download", new FakeDownload("r.csv", "x"));
    await vi.waitFor(async () => {
      const r = await act(app, sessionId, { action: "download", timeout_ms: 0 });
      expect(r.json().downloads).toHaveLength(1);
    });
    const res = await act(app, sessionId, { action: "download", save: true, timeout_ms: 0 });
    expect(res.statusCode).toBe(200);
    expect(res.json().downloads[0].savedPath).toBeUndefined();
    expect(res.json().downloads[0].saveError).toMatch(/not a directory this user owns/);
    expect(fs.readdirSync(outside)).toEqual(["secret"]);
  });

  it("refuses a file swapped after its check: a symlinked last component or a swapped parent", async () => {
    const app = await newApp();
    const { proj, outside, sessionId } = await setup(app);
    const target = { projectId: 1, hostId: "local", checkoutRoot: proj, legacy: false };
    const scope = resolveSessionFileScope(app, sessionId, target);
    fs.writeFileSync(path.join(outside, "a.txt"), "secret");

    // 1. The checked file becomes a symlink to a file outside.
    fs.writeFileSync(path.join(proj, "a.txt"), "ok");
    const [real] = await validateUploadFiles([path.join(proj, "a.txt")], scope, proj);
    fs.rmSync(real);
    fs.symlinkSync(path.join(outside, "a.txt"), real);
    await expect(stageUploadFiles([real], scope)).rejects.toThrow(
      /changed while it was being checked/,
    );

    // 2. A parent directory is swapped for a symlink to a directory outside.
    fs.mkdirSync(path.join(proj, "sub"));
    fs.writeFileSync(path.join(proj, "sub", "a.txt"), "ok");
    const [inSub] = await validateUploadFiles([path.join(proj, "sub", "a.txt")], scope, proj);
    fs.renameSync(path.join(proj, "sub"), path.join(proj, "sub-old"));
    fs.symlinkSync(outside, path.join(proj, "sub"));
    await expect(stageUploadFiles([inSub], scope)).rejects.toThrow(
      /changed while it was being checked/,
    );

    // An unchanged file stages fine, empty ones included.
    fs.writeFileSync(path.join(proj, "empty.txt"), "");
    const ok = await validateUploadFiles([path.join(proj, "empty.txt")], scope, proj);
    const [copy] = await stageUploadFiles(ok, scope);
    expect(fs.readFileSync(copy, "utf8")).toBe("");
  });

  it("a path outside every root is refused before it is resolved, even if it leads inside", async () => {
    const app = await newApp();
    const { proj, outside, sessionId } = await setup(app);
    fs.writeFileSync(path.join(proj, "in.txt"), "in");
    fs.symlinkSync(path.join(proj, "in.txt"), path.join(outside, "link-in.txt"));
    const res = await act(app, sessionId, {
      action: "upload",
      selector: "#f",
      files: [path.join(outside, "link-in.txt")],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/outside this session's directories/);
  });

  it("refuses a save or an upload that would take the session past its browser-files budget", async () => {
    const app = await newApp();
    const { proj, sessionId, page } = await setup(app);
    const target = { projectId: 1, hostId: "local", checkoutRoot: proj, legacy: false };
    const scope = resolveSessionFileScope(app, sessionId, target);
    // The session's own temp dir (never the system temp fallback here).
    const downloadsDir = path.join(
      app.config.SESSIONS_DIR,
      `${sessionId}.tmp`,
      "mullion-downloads",
    );
    expect(scope.downloadsDir).toBe(downloadsDir);
    // A sparse file standing for a full budget: no real bytes are written.
    fs.mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(downloadsDir, "full.bin"), "");
    fs.truncateSync(path.join(downloadsDir, "full.bin"), SESSION_BROWSER_FILES_BUDGET_BYTES);

    page.emit("download", new FakeDownload("r.csv", "x"));
    await vi.waitFor(async () => {
      const r = await act(app, sessionId, { action: "download", timeout_ms: 0 });
      expect(r.json().downloads).toHaveLength(1);
    });
    const save = await act(app, sessionId, { action: "download", save: true, timeout_ms: 0 });
    expect(save.json().downloads[0].saveError).toMatch(/would exceed/);

    fs.writeFileSync(path.join(proj, "u.txt"), "u");
    const up = await act(app, sessionId, {
      action: "upload",
      selector: "#f",
      files: [path.join(proj, "u.txt")],
    });
    expect(up.statusCode).toBe(400);
    expect(up.json().message).toMatch(/would exceed/);
  });

  it("an unvouched checkout root is not an upload root; the session cwd still is", async () => {
    const app = await newApp();
    const { proj, outside, sessionId } = await setup(app);
    const target = { projectId: 1, hostId: "local", checkoutRoot: outside, legacy: false };
    expect(resolveSessionFileScope(app, sessionId, target).roots).toContain(outside);
    const roots = resolveSessionFileScope(app, sessionId, target, false).roots;
    expect(roots).not.toContain(outside);
    expect(roots).toContain(proj);
  });

  it("the engine refuses file actions with no live session on this host", async () => {
    const app = await newApp();
    const target = { projectId: 1, hostId: "local", checkoutRoot: base, legacy: false };
    expect(() => resolveSessionFileScope(app, undefined, target)).toThrow(BrowserFileError);
    expect(() => resolveSessionFileScope(app, 987654, target)).toThrow(
      /not running on this host.*mullion browser unbind/,
    );
    await app.close();
  });

  it("falls back to os.tmpdir() when the session has no temp dir, and never overwrites a file", async () => {
    const app = await newApp();
    const { proj, sessionId } = await setup(app);
    fs.rmSync(path.join(app.config.SESSIONS_DIR, `${sessionId}.tmp`), {
      recursive: true,
      force: true,
    });
    const target = { projectId: 1, hostId: "local", checkoutRoot: proj, legacy: false };
    const scope = resolveSessionFileScope(app, sessionId, target);
    expect(scope.downloadsDir).toBe(
      sessionFallbackTmpPath(app.config.SESSIONS_DIR, String(sessionId), "downloads"),
    );
    expect(scope.uploadsDir).toBe(
      sessionFallbackTmpPath(app.config.SESSIONS_DIR, String(sessionId), "uploads"),
    );
    expect(path.dirname(scope.downloadsDir)).toBe(os.tmpdir());

    const dir = path.join(base, `saves-${sessionId}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "x.txt"), "existing");
    const src = path.join(base, `src-${sessionId}`);
    fs.writeFileSync(src, "new");
    const entry = { filename: "x.txt", path: src, url: "", size: 3, timestamp: 0 };
    const saved = (await saveDownloadCopy(entry, dir)).savedPath;
    expect(path.basename(saved)).toBe("x-1.txt");
    expect(fs.readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("existing");
    // Another session's dir gets its own copy of the same buffered entry.
    const otherDir = path.join(base, `saves-other-${sessionId}`);
    fs.mkdirSync(otherDir);
    expect(path.dirname((await saveDownloadCopy(entry, otherDir)).savedPath)).toBe(otherDir);
    expect((await saveDownloadCopy(entry, dir)).savedPath).toBe(saved);
    // A name that sanitises to "." still gets a real file name.
    const dot = (await saveDownloadCopy({ ...entry, filename: "." }, dir)).savedPath;
    expect(path.basename(dot)).toBe("download");
    await app.close();
  });
});
