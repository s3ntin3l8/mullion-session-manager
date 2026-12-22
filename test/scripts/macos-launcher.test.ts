// deploy/macos/launcher.c (issue #4013): the executable of "Mullion Server.app".
// Compiled here with the host's `cc` (it is plain POSIX) and the fallback node
// list swapped for temp paths with -DMULLION_FALLBACK_NODES, so nothing depends
// on, or touches, the real /opt/homebrew or /usr/local.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../../deploy/macos/launcher.c", import.meta.url));
const hasCc = spawnSync("cc", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasCc)("deploy/macos/launcher.c", () => {
  let dir: string;
  let launcher: string;
  let fallbackA: string;
  let fallbackB: string;

  /** A node stand-in: a shell script with the given body, executable. */
  function fakeNode(name: string, body: string, mode = 0o755): string {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode });
    fs.chmodSync(p, mode);
    return p;
  }

  function run(args: string[], env: Record<string, string | undefined> = {}) {
    const merged: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    for (const [k, v] of Object.entries(env)) if (v !== undefined) merged[k] = v;
    return spawnSync(launcher, args, { env: merged, encoding: "utf8", timeout: 10_000 });
  }

  const reportNode = (name: string) =>
    fakeNode(name, `echo "node=$0 tool=$MULLION_TOOL_NODE"; for a in "$@"; do echo "arg=$a"; done`);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "macos-launcher-"));
    fallbackA = path.join(dir, "fallback-a", "node");
    fallbackB = path.join(dir, "fallback-b", "node");
    launcher = path.join(dir, "mullion-server");
    // No shell: the quotes in -D are the compiler's argument, as the C needs them.
    const cc = spawnSync(
      "cc",
      [
        "-Wall",
        "-Werror",
        `-DMULLION_FALLBACK_NODES="${fallbackA}", "${fallbackB}"`,
        "-o",
        launcher,
        SOURCE,
      ],
      { encoding: "utf8" },
    );
    expect(cc.stderr).toBe("");
    expect(cc.status).toBe(0);
    fs.mkdirSync(path.dirname(fallbackA));
    fs.mkdirSync(path.dirname(fallbackB));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts $MULLION_REAL_NODE first and exports it as MULLION_TOOL_NODE", () => {
    const real = reportNode("real-node");
    fs.copyFileSync(real, fallbackA);
    fs.chmodSync(fallbackA, 0o755);
    const r = run([], { MULLION_REAL_NODE: real });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`node=${real}`);
    expect(r.stdout).toContain(`tool=${real}`);
    fs.rmSync(fallbackA);
  });

  it("does not resolve symlinks: the path it was given is what node and MULLION_TOOL_NODE see", () => {
    const real = reportNode("cellar-node");
    const link = path.join(dir, "bin-node");
    fs.rmSync(link, { force: true });
    fs.symlinkSync(real, link);
    const r = run([], { MULLION_REAL_NODE: link });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`node=${link}`);
    expect(r.stdout).toContain(`tool=${link}`);
  });

  it("falls back to the first fallback, then the second, when MULLION_REAL_NODE is unset, missing or not executable", () => {
    const notExecutable = fakeNode("not-executable", "echo wrong", 0o644);
    for (const real of [undefined, "", path.join(dir, "no-such-node"), notExecutable, dir]) {
      fs.writeFileSync(fallbackB, `#!/bin/sh\necho "second tool=$MULLION_TOOL_NODE"\n`, {
        mode: 0o755,
      });
      let r = run([], { MULLION_REAL_NODE: real });
      expect(r.stdout.trim()).toBe(`second tool=${fallbackB}`);
      fs.writeFileSync(fallbackA, `#!/bin/sh\necho "first tool=$MULLION_TOOL_NODE"\n`, {
        mode: 0o755,
      });
      r = run([], { MULLION_REAL_NODE: real });
      expect(r.stdout.trim()).toBe(`first tool=${fallbackA}`);
      fs.rmSync(fallbackA);
      fs.rmSync(fallbackB);
    }
  });

  it("passes its arguments through to node unchanged", () => {
    const real = reportNode("args-node");
    const r = run(["--version", "dist/server.js", "a b", ""], { MULLION_REAL_NODE: real });
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("arg="))).toEqual([
      "arg=--version",
      "arg=dist/server.js",
      "arg=a b",
      "arg=",
    ]);
  });

  it("exits with node's exit status", () => {
    const real = fakeNode("exit-node", 'exit "${1:-0}"');
    expect(run(["0"], { MULLION_REAL_NODE: real }).status).toBe(0);
    expect(run(["7"], { MULLION_REAL_NODE: real }).status).toBe(7);
    expect(run(["255"], { MULLION_REAL_NODE: real }).status).toBe(255);
  });

  it("exits 128 + n when node was killed by signal n (SIGKILL gives 137)", () => {
    const real = fakeNode("killed-node", "kill -9 $$");
    expect(run([], { MULLION_REAL_NODE: real }).status).toBe(137);
    const term = fakeNode("termed-node", "kill -15 $$");
    expect(run([], { MULLION_REAL_NODE: term }).status).toBe(143);
  });

  it.each([
    ["SIGTERM", 42],
    ["SIGINT", 42],
    ["SIGHUP", 42],
    ["SIGQUIT", 42],
  ] as const)("forwards %s to node", async (signal, code) => {
    const marker = path.join(dir, `got-${signal}`);
    const ready = path.join(dir, `ready-${signal}`);
    const name = signal.replace("SIG", "");
    const real = fakeNode(
      `trap-node-${signal}`,
      `trap 'echo ${signal} > "${marker}"; exit ${code}' ${name}\n: > "${ready}"\nwhile :; do sleep 0.05; done`,
    );
    const child = spawn(launcher, [], {
      env: { PATH: process.env.PATH, MULLION_REAL_NODE: real },
      stdio: "ignore",
    });
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.on("exit", (c, s) => resolve([c, s])),
    );
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(ready)).toBe(true);
    child.kill(signal);
    // The launcher itself survives the signal and reports node's status.
    expect(await exited).toEqual([code, null]);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe(signal);
  });

  it("names the paths it tried and exits non-zero when there is no node at all", () => {
    const missing = path.join(dir, "missing-node");
    const r = run([], { MULLION_REAL_NODE: missing });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    const lines = r.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("no node found");
    for (const p of [missing, fallbackA, fallbackB]) expect(lines[0]).toContain(p);
    expect(run([]).status).not.toBe(0);
  });
});
