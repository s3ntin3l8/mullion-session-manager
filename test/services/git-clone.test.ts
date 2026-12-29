import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type * as GitRun from "../../src/services/git-run.js";

const timeout = vi.hoisted(() => ({ ms: 60_000 }));
vi.mock("../../src/services/git-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GitRun>()),
  get GIT_CLONE_TIMEOUT_MS() {
    return timeout.ms;
  },
}));

const { cloneCheckout } = await import("../../src/services/git-clone.js");
const { markCloneBusy, releaseClone, newCloneTempName } =
  await import("../../src/services/git-clone-busy.js");
const { discoverCandidates } = await import("../../src/services/project-config.js");

// `cloneCheckout` against a fake `git` whose `clone` does what `mode` says and
// which hands every other command to the real one.

const URL = "https://github.com/acme/widget.git";
const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();

let base: string;
let root: string;
let originalPath: string | undefined;

function setMode(mode: "ok" | "fail" | "hang" | "empty") {
  fs.writeFileSync(path.join(base, "mode"), mode);
}

function git(dir: string, ...args: string[]) {
  execFileSync(realGit, ["-C", dir, ...args]);
}

/** A repository with a matching origin and no commit: what a killed clone leaves. */
function unfinished(dir: string) {
  execFileSync(realGit, ["init", "-q", "-b", "main", dir]);
  git(dir, "remote", "add", "origin", URL);
}

function clone() {
  const app = { config: { PROJECTS_ROOTS: root } } as unknown as FastifyInstance;
  return cloneCheckout(app, { url: URL, name: "widget" });
}

beforeEach(() => {
  timeout.ms = 60_000;
  base = fs.mkdtempSync(path.join(os.tmpdir(), "git-clone-"));
  root = path.join(base, "projects");
  fs.mkdirSync(root);
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh
url=; dest=; cloning=
for a in "$@"; do
  [ "$a" = clone ] && cloning=1
  url=$dest; dest=$a
done
[ -z "$cloning" ] && exec ${realGit} "$@"
mode=$(cat ${base}/mode)
${realGit} init -q -b main "$dest"
${realGit} -C "$dest" remote add origin "$url"
case $mode in
  hang) sleep 30 ;;
  fail) echo "fatal: early EOF" >&2; exit 128 ;;
  empty) ${realGit} -C "$dest" config branch.main.remote origin ;;
  ok) ${realGit} -C "$dest" commit -q --allow-empty -m one ;;
esac
while [ -e ${base}/hold ]; do sleep 0.05; done
`,
    { mode: 0o755 },
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
});

afterEach(() => {
  process.env.PATH = originalPath;
  fs.rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("cloneCheckout", () => {
  it.each(["fail", "hang"] as const)(
    "leaves nothing behind after a clone that ends in %s, and clones again",
    async (mode) => {
      setMode(mode);
      if (mode === "hang") timeout.ms = 1_000;
      expect(await clone()).toMatchObject({ ok: false });
      expect(fs.readdirSync(root)).toEqual([]);

      setMode("ok");
      timeout.ms = 60_000;
      expect(await clone()).toEqual({
        ok: true,
        cwd: path.join(root, "widget"),
        defaultBranch: "main",
        reused: false,
      });
      expect(fs.readdirSync(root)).toEqual(["widget"]);
      expect(await clone()).toMatchObject({ ok: true, reused: true });
    },
  );

  it("refuses a leftover with a matching origin and no commit, and keeps it", async () => {
    setMode("ok");
    const target = path.join(root, "widget");
    unfinished(target);
    const result = await clone();
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(!result.ok && result.detail).toContain(target);
    expect(fs.readdirSync(root)).toEqual(["widget"]);
  });

  it("does not take a parent repository's HEAD for a broken .git", async () => {
    setMode("ok");
    git(base, "init", "-q");
    git(base, "commit", "-q", "--allow-empty", "-m", "outer");
    const dotGit = path.join(root, "widget", ".git");
    fs.mkdirSync(dotGit, { recursive: true });
    fs.writeFileSync(path.join(dotGit, "config"), `[remote "origin"]\n\turl = ${URL}\n`);
    expect(await clone()).toMatchObject({ ok: false, reason: "failed" });
  });

  it("reuses a finished clone of an empty upstream", async () => {
    setMode("empty");
    expect(await clone()).toMatchObject({ ok: true, reused: false, defaultBranch: "main" });
    expect(await clone()).toMatchObject({ ok: true, reused: true });
  });

  it("uses an existing empty directory", async () => {
    setMode("ok");
    fs.mkdirSync(path.join(root, "widget"));
    expect(await clone()).toMatchObject({ ok: true, cwd: path.join(root, "widget") });
  });

  it("never replaces a directory filled while the clone ran", async () => {
    setMode("ok");
    const target = path.join(root, "widget");
    fs.writeFileSync(path.join(base, "hold"), "");
    // Either one may win; the other is refused while the winner is held.
    const clones = [clone(), clone()];
    await vi.waitFor(() => expect(fs.readdirSync(root).length).toBeGreaterThan(0), 10_000);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "mine"), "keep");
    const refused = { ok: false, detail: expect.stringContaining("running") };
    expect(await Promise.race(clones)).toMatchObject(refused);
    fs.rmSync(path.join(base, "hold"));
    const moved = { ok: false, detail: expect.stringContaining("cannot move the clone") };
    expect(await Promise.all(clones)).toContainEqual(expect.objectContaining(moved));
    expect(fs.readdirSync(root)).toEqual(["widget"]);
    expect(fs.readdirSync(target)).toEqual(["mine"]);
  });

  it("sweeps crash leftovers, but not a running clone's directory", async () => {
    setMode("ok");
    const dead = newCloneTempName().replace(`-${process.pid}-`, "-2147483646-");
    const otherProcess = newCloneTempName().replace(`-${process.pid}-`, `-${process.ppid}-`);
    const ours = newCloneTempName();
    const crashed = newCloneTempName();
    const foreign = ".mullion-clone-mine";
    for (const name of [dead, otherProcess, ours, crashed, foreign]) {
      fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
    }
    markCloneBusy("local", path.join(root, ours));
    try {
      expect(await clone()).toMatchObject({ ok: true });
    } finally {
      releaseClone("local", path.join(root, ours));
    }
    expect(fs.readdirSync(root).sort()).toEqual([otherProcess, ours, foreign, "widget"].sort());
    // And a temporary clone is never offered as a checkout.
    expect(discoverCandidates([root]).map((c) => c.name)).toEqual(
      expect.not.arrayContaining([otherProcess, ours]),
    );
  });
});
