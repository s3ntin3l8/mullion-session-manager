import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  createInternalPtyHarness,
  createInternalChildProcessHarness,
  createBundleSyncHarness,
  agentAuth,
  clearAgentIdentity,
  seedAgentIdentity,
} from "../helpers/internal-routes.js";

const ptyHarness = createInternalPtyHarness();
const childProcessHarness = createInternalChildProcessHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("node:child_process", async (importOriginal) =>
  childProcessHarness.mockModule(await importOriginal()),
);
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());
const { buildApp } = await import("../../src/app.js");
const { clearAgentsCacheForTests } = await import("../../src/services/agent-detect.js");
const { execFileSync } = await import("node:child_process");
const { gitEnv } = await import("../../src/services/git-env.js");

beforeEach(() => {
  ptyHarness.reset();
  childProcessHarness.reset();
  bundleSyncHarness.reset();
  clearAgentsCacheForTests();
});

// Every /internal/* route printRoutes() lists, as [method, url] with params
// filled in. Parsed from the tree (commonPrefix: false prints each node's
// segment relative to its parent), so a newly added route is covered without
// editing this file.
function listInternalRoutes(tree: string): Array<[string, string]> {
  const stack: string[] = [];
  const out: Array<[string, string]> = [];
  for (const line of tree.split("\n")) {
    const m = /^([│ ]*)[├└]── (\S+)(?: \(([^)]+)\))?/.exec(line);
    if (!m) continue;
    const depth = m[1].length / 4;
    const full = (depth > 0 ? stack[depth - 1] : "") + m[2];
    stack[depth] = full;
    stack.length = depth + 1;
    if (!m[3] || !full.startsWith("/internal/")) continue;
    const method = m[3].split(", ").find((x) => x !== "HEAD") ?? "GET";
    out.push([method, full.replace(/:[A-Za-z]+/g, "1")]);
  }
  return out;
}

// Issue #3618 — an agent accepts /internal/* requests only from its outbound
// channel: the process-local replay token is the one credential. The static
// MULLION_AGENT_TOKEN bearer and the registered-session bearer (+ HMAC
// signature) were removed with inbound dialling.
describe("internal routes: only the channel replay token authenticates (issue #3618)", () => {
  let projectsRoot: string;
  const LEFTOVER_TOKEN = "leftover-static-agent-token";

  beforeAll(() => {
    projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-auth-root-"));
    process.env.MULLION_ROLE = "agent";
    process.env.PROJECTS_ROOTS = projectsRoot;
    // A leftover static token configured on the agent must not open the gate.
    process.env.MULLION_AGENT_TOKEN = LEFTOVER_TOKEN;
    seedAgentIdentity();
  });

  afterAll(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
    delete process.env.MULLION_ROLE;
    delete process.env.PROJECTS_ROOTS;
    delete process.env.MULLION_AGENT_TOKEN;
    clearAgentIdentity();
  });

  const discover = (
    app: Awaited<ReturnType<typeof buildApp>>,
    headers: Record<string, string> = {},
  ) => app.inject({ method: "GET", url: "/internal/discover", headers });

  it("accepts the channel replay token", async () => {
    const app = await buildApp();
    expect((await discover(app, agentAuth(app))).statusCode).toBe(200);
    await app.close();
  });

  it("rejects a bearer equal to a configured static MULLION_AGENT_TOKEN", async () => {
    const app = await buildApp();
    const res = await discover(app, { authorization: `Bearer ${LEFTOVER_TOKEN}` });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("rejects no credential, an empty bearer and a wrong channel token", async () => {
    const app = await buildApp();
    const token = app.agentChannelRequestToken;
    expect((await discover(app)).statusCode).toBe(401);
    expect((await discover(app, { authorization: "Bearer " })).statusCode).toBe(401);
    for (const wrong of ["", token.slice(1), `${token}x`, "x".repeat(token.length)]) {
      const res = await discover(app, { ...agentAuth(app), "x-mullion-channel-auth": wrong });
      expect(res.statusCode).toBe(401);
    }
    await app.close();
  });

  it("rejects the registered session id as a bearer, even with a valid HMAC signature", async () => {
    const app = await buildApp();
    const sessionId = "live-session-id";
    const sessionSecret = "live-session-secret"; // pragma: allowlist secret
    app.agentSession = {
      hostId: "host-x",
      sessionId,
      expiresAt: new Date(Date.now() + 60_000),
    };
    // The removed v1 canonical string (issue #249), signed the way the primary
    // used to sign it.
    const timestamp = String(Date.now());
    const nonce = "nonce-3618";
    const bodyHash = crypto.createHash("sha256").update("").digest("hex");
    const canonical = ["v1", "GET", "/internal/discover", timestamp, nonce, `h:${bodyHash}`].join(
      "\n",
    );
    const signature = crypto.createHmac("sha256", sessionSecret).update(canonical).digest("hex");
    const res = await discover(app, {
      authorization: `Bearer ${sessionId}`,
      "x-request-signature": signature,
      "x-request-timestamp": timestamp,
      "x-request-nonce": nonce,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("rejects a WebSocket upgrade route that presents a static bearer", async () => {
    const app = await buildApp();
    for (const url of ["/internal/ws/attach", "/internal/ws/events", "/internal/ws/ssh-agent"]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${LEFTOVER_TOKEN}` },
      });
      expect(res.statusCode, url).toBe(401);
    }
    await app.close();
  });

  it("runs the auth hook on every /internal/* route", async () => {
    const app = await buildApp();
    await app.ready();
    const routes = listInternalRoutes(app.printRoutes({ commonPrefix: false }));
    // A sanity floor so a printRoutes format change cannot silently empty
    // this test.
    expect(routes.length).toBeGreaterThan(50);
    for (const [method, url] of routes) {
      const res = await app.inject({
        method: method as "GET",
        url,
        headers: { authorization: `Bearer ${LEFTOVER_TOKEN}` },
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    await app.close();
  });
});

describe("internal routes: git clone", () => {
  let projectsRoot: string;

  beforeAll(() => {
    projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "internal-clone-env-root-"));
    process.env.MULLION_ROLE = "agent";
    process.env.PROJECTS_ROOTS = projectsRoot;
    seedAgentIdentity();
  });

  afterAll(() => {
    fs.rmSync(projectsRoot, { recursive: true, force: true });
    delete process.env.MULLION_ROLE;
    delete process.env.PROJECTS_ROOTS;
    clearAgentIdentity();
  });

  describe("POST /internal/git-clone", () => {
    const CLONE_URL = "https://example.test/o/widget.git";
    const CLONE_TOKEN = "ghp_cloneSecretToken123"; // pragma: allowlist secret
    let cloneRoot: string;
    let scratch: string;
    let bare: string;
    let prevHome: string | undefined;
    let prevRoots: string | undefined;
    let prevTrace: string | undefined;

    const sh = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" });

    beforeEach(() => {
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "internal-clone-scratch-"));
      cloneRoot = path.join(scratch, "roots");
      fs.mkdirSync(cloneRoot);
      bare = path.join(scratch, "widget.git");
      const seed = path.join(scratch, "seed");
      fs.mkdirSync(seed);
      sh(seed, "init", "-q", "-b", "trunk");
      sh(seed, "commit", "-q", "--allow-empty", "-m", "i");
      sh(scratch, "clone", "-q", "--bare", seed, bare);
      fs.writeFileSync(
        path.join(scratch, ".gitconfig"),
        `[url "file://${bare}"]\n\tinsteadOf = ${CLONE_URL}\n`,
      );
      prevHome = process.env.HOME;
      prevRoots = process.env.PROJECTS_ROOTS;
      prevTrace = process.env.GIT_TRACE;
      process.env.HOME = scratch;
      process.env.PROJECTS_ROOTS = cloneRoot;
    });

    afterEach(() => {
      process.env.HOME = prevHome;
      process.env.PROJECTS_ROOTS = prevRoots;
      if (prevTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = prevTrace;
      fs.rmSync(scratch, { recursive: true, force: true });
    });

    async function clone(payload: Record<string, unknown>) {
      const app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/internal/git-clone",
        payload,
        headers: agentAuth(app),
      });
      await app.close();
      return res;
    }

    it("clones into <first root>/<name>, then reuses the same repo on a repeat call", async () => {
      const first = await clone({ url: CLONE_URL, name: "widget" });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({
        ok: true,
        cwd: path.join(fs.realpathSync(cloneRoot), "widget"),
        defaultBranch: "trunk",
        reused: false,
      });
      expect(fs.existsSync(path.join(cloneRoot, "widget", ".git"))).toBe(true);

      const again = await clone({ url: CLONE_URL, name: "widget" });
      expect(again.json()).toMatchObject({ ok: true, reused: true, defaultBranch: "trunk" });
      expect(fs.existsSync(path.join(cloneRoot, "widget-2"))).toBe(false);
    });

    it("suffixes -2, -3 past a different repo, a non-git directory and a file", async () => {
      // widget: a different repo; widget-2: a non-empty plain directory.
      fs.mkdirSync(path.join(cloneRoot, "widget", ".git"), { recursive: true });
      fs.writeFileSync(
        path.join(cloneRoot, "widget", ".git", "config"),
        '[remote "origin"]\n\turl = https://example.test/o/other.git\n',
      );
      fs.mkdirSync(path.join(cloneRoot, "widget-2"));
      fs.writeFileSync(path.join(cloneRoot, "widget-2", "notes.txt"), "x");
      fs.writeFileSync(path.join(cloneRoot, "widget-3"), "a file");

      const res = await clone({ url: CLONE_URL, name: "widget" });
      expect(res.json()).toMatchObject({ ok: true, reused: false });
      expect(res.json().cwd).toBe(path.join(fs.realpathSync(cloneRoot), "widget-4"));
      expect(fs.readFileSync(path.join(cloneRoot, "widget-2", "notes.txt"), "utf8")).toBe("x");
    });

    it("fails with no-roots when the host has no PROJECTS_ROOTS", async () => {
      process.env.PROJECTS_ROOTS = "";
      const res = await clone({ url: CLONE_URL, name: "widget" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, reason: "no-roots" });
    });

    it("refuses a name that could leave the root (400) and a symlinked target (failed)", async () => {
      for (const name of ["../escape", "a/b", ".hidden", ""]) {
        expect((await clone({ url: CLONE_URL, name })).statusCode).toBe(400);
      }
      const outside = path.join(scratch, "outside");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(cloneRoot, "widget"));
      const res = await clone({ url: CLONE_URL, name: "widget" });
      expect(res.json()).toMatchObject({ ok: false, reason: "failed" });
      expect(res.json().detail).toMatch(/outside/);
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("only accepts https urls", async () => {
      const res = await clone({ url: "git@github.com:o/r.git", name: "widget" });
      expect(res.json()).toMatchObject({ ok: false, reason: "failed" });
    });

    it("classifies an unreachable remote and never leaks the token", async () => {
      process.env.GIT_TRACE = "1";
      const encoded = Buffer.from(`x-access-token:${CLONE_TOKEN}`).toString("base64");
      const res = await clone({
        url: "https://nonexistent.invalid/o/missing.git",
        name: "missing",
        token: CLONE_TOKEN,
      });
      expect(res.json()).toMatchObject({ ok: false, reason: "unreachable" });
      expect(res.body).not.toContain(CLONE_TOKEN);
      expect(res.body).not.toContain(encoded);
    });

    it("keeps the token out of .git/config on success", async () => {
      const res = await clone({ url: CLONE_URL, name: "widget", token: CLONE_TOKEN });
      expect(res.json()).toMatchObject({ ok: true });
      const config = fs.readFileSync(path.join(cloneRoot, "widget", ".git", "config"), "utf8");
      const encoded = Buffer.from(`x-access-token:${CLONE_TOKEN}`).toString("base64");
      expect(config).not.toContain(CLONE_TOKEN);
      expect(config).not.toContain(encoded);
      expect(config).toContain(CLONE_URL);
    });
  });
});
