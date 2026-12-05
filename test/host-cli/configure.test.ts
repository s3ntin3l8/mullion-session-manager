import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  envValueProblem,
  protectedDirs,
  runConfigure,
  validateConfigure,
} from "../../src/host-cli/configure.js";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #3855 — `mullion-host agent configure`: validation before any write,
// one atomic write keeping unrelated lines, the paired-primary refusal, and a
// restart only when something changed.

const dirs: string[] = [];
afterEach(() => rmAll(dirs));

const AGENT_ENV = {
  MULLION_ROLE: "agent",
  MULLION_PRIMARY_URL: "https://primary.example.com",
  PORT: "3100",
};
const noOverride = () => null;

function setup(opts: { identity?: boolean; env?: Record<string, string> } = {}) {
  const home = makeHome(dirs, { env: { ...AGENT_ENV, ...opts.env }, identity: opts.identity });
  fs.appendFileSync(path.join(home, ".env"), "# a comment the tray never wrote\nEXTRA=keep me\n");
  const restart = vi.fn(async () => ({ ok: true as const }));
  const configure = (o: Parameters<typeof runConfigure>[1]) =>
    runConfigure(loadLayout(home, "linux"), o, {
      restart,
      readRootsOverride: noOverride,
      platform: "linux",
    });
  const env = () => parseEnv(fs.readFileSync(path.join(home, ".env"), "utf8"));
  return { home, restart, configure, env };
}

describe("mullion-host agent configure", () => {
  it("writes every changed value in one go, keeps other lines, restarts once", async () => {
    const { home, restart, configure, env } = setup();
    const out = await configure({
      primaryUrl: "https://other.example.com/mullion/",
      name: "Björn's Mac mini",
      projectsRoots: "~/projects, /srv/code",
      force: false,
      restart: true,
    });
    expect(out).toMatchObject({
      exitCode: ExitCode.Ok,
      changed: ["MULLION_PRIMARY_URL", "MULLION_AGENT_NAME", "PROJECTS_ROOTS"],
      restarted: true,
      effective: {
        primaryUrl: "https://other.example.com/mullion",
        name: "Björn's Mac mini",
        projectsRoots: ["~/projects", "/srv/code"],
        projectsRootsSource: "env",
      },
    });
    expect(restart).toHaveBeenCalledTimes(1);
    expect(env()).toMatchObject({
      MULLION_PRIMARY_URL: "https://other.example.com/mullion",
      MULLION_AGENT_NAME: "Björn's Mac mini",
      PROJECTS_ROOTS: "~/projects,/srv/code",
      PORT: "3100",
      EXTRA: "keep me",
    });
    const raw = fs.readFileSync(path.join(home, ".env"), "utf8");
    expect(raw).toContain("# a comment the tray never wrote\n");
    expect(fs.statSync(path.join(home, ".env")).mode & 0o777).toBe(0o600);
  });

  it("no flags, or values already in place: prints the effective values, no write, no restart", async () => {
    const { home, restart, configure } = setup();
    const before = fs.statSync(path.join(home, ".env")).mtimeMs;
    for (const o of [{}, { primaryUrl: "https://primary.example.com/" }]) {
      const out = await configure({ ...o, force: false, restart: true });
      expect(out).toMatchObject({ exitCode: 0, changed: [], restarted: false });
      expect(out.effective?.primaryUrl).toBe("https://primary.example.com");
    }
    expect(restart).not.toHaveBeenCalled();
    expect(fs.statSync(path.join(home, ".env")).mtimeMs).toBe(before);
  });

  it("refuses a new primary on a paired agent unless --force, before writing anything", async () => {
    const { restart, configure, env } = setup({ identity: true });
    const refused = await configure({
      primaryUrl: "https://new.example.com",
      name: "renamed",
      force: false,
      restart: true,
    });
    expect(refused.exitCode).toBe(ExitCode.PrimaryChangeRefused);
    expect(refused.error).toMatch(/pair/);
    expect(env().MULLION_AGENT_NAME).toBeUndefined();
    expect(restart).not.toHaveBeenCalled();
    // A paired agent may still change everything else.
    expect((await configure({ name: "renamed", force: false, restart: true })).exitCode).toBe(0);
    const forced = await configure({
      primaryUrl: "https://new.example.com",
      force: true,
      restart: false,
    });
    expect(forced).toMatchObject({ exitCode: 0, restarted: false });
    expect(env().MULLION_PRIMARY_URL).toBe("https://new.example.com");
  });

  it("clears the name and roots with an empty value", async () => {
    const { configure, env } = setup({ env: { MULLION_AGENT_NAME: "x", PROJECTS_ROOTS: "/a" } });
    const out = await configure({ name: "", projectsRoots: "", force: false, restart: false });
    expect(out.effective).toMatchObject({ name: null, projectsRoots: [] });
    expect(env()).toMatchObject({ MULLION_AGENT_NAME: "", PROJECTS_ROOTS: "" });
  });

  it("reports a saved primary-side roots override unless the roots are locked", async () => {
    const home = makeHome(dirs, { env: AGENT_ENV });
    const deps = { readRootsOverride: () => ["/from/primary"], platform: "linux" as const };
    const opts = { force: false, restart: false };
    expect((await runConfigure(loadLayout(home), opts, deps)).effective).toMatchObject({
      projectsRoots: ["/from/primary"],
      projectsRootsSource: "override",
    });
    const locked = makeHome(dirs, { env: { ...AGENT_ENV, PROJECTS_ROOTS_LOCKED: "true" } });
    expect((await runConfigure(loadLayout(locked), opts, deps)).effective).toMatchObject({
      projectsRootsSource: "env",
    });
  });

  it("refuses a primary, a missing .env, and a failed restart is reported", async () => {
    const primary = makeHome(dirs, { env: { MULLION_ROLE: "primary" } });
    expect(
      (await runConfigure(loadLayout(primary), { force: false, restart: true })).exitCode,
    ).toBe(ExitCode.NotAnAgent);
    const noEnv = makeHome(dirs, { env: null, installJson: { role: "agent" } });
    expect((await runConfigure(loadLayout(noEnv), { force: false, restart: true })).exitCode).toBe(
      ExitCode.Unexpected,
    );
    const home = makeHome(dirs, { env: AGENT_ENV });
    const out = await runConfigure(
      loadLayout(home),
      { name: "n", force: false, restart: true },
      { restart: async () => ({ ok: false, message: "boom" }), readRootsOverride: noOverride },
    );
    expect(out).toMatchObject({
      exitCode: ExitCode.RestartFailed,
      changed: ["MULLION_AGENT_NAME"],
    });
    expect(out.error).toMatch(/boom/);
  });

  it("validates every value the .env readers would read differently", () => {
    const bad: Array<[Parameters<typeof validateConfigure>[0], RegExp]> = [
      [{ primaryUrl: "ftp://x" }, /http\(s\)/],
      [{ primaryUrl: "https://u:p@x.example.com" }, /credentials/], // pragma: allowlist secret
      [{ primaryUrl: "https://x.example.com/?a=1" }, /query/],
      [{ name: "a\nb" }, /line break/],
      [{ name: "a # b" }, /'#'/],
      [{ name: '"quoted"' }, /quote/],
      [{ name: "x".repeat(101) }, /longer/],
      [{ projectsRoots: "relative/dir" }, /absolute/],
      [{ projectsRoots: "/a\\b" }, /backslash/],
    ];
    for (const [o, re] of bad) {
      const r = validateConfigure(o, "linux");
      expect("error" in r && r.error).toMatch(re);
    }
    expect(validateConfigure({ projectsRoots: "C:\\code" }, "win32")).toEqual({
      values: { PROJECTS_ROOTS: "C:\\code" },
    });
    expect(envValueProblem(" padded", "linux")).toMatch(/whitespace/);
  });

  it("checks an override against the dirs the agent itself protects", () => {
    const home = makeHome(dirs, { env: { ...AGENT_ENV, DATABASE_URL: "file:./data/m.db" } });
    const layout = loadLayout(home);
    expect(protectedDirs(layout)).toEqual(
      expect.arrayContaining([
        home,
        layout.sessionsDir,
        path.join(home, "current", "data", "m.db"),
      ]),
    );
  });
});
