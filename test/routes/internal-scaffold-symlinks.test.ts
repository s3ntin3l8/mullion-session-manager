import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  createInternalPtyHarness,
  createBundleSyncHarness,
  createInternalAgentEnv,
  agentAuth,
} from "../helpers/internal-routes.js";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { initRepoWithReadme, link } from "../helpers/symlink-repo.js";

const ptyHarness = createInternalPtyHarness();
const bundleSyncHarness = createBundleSyncHarness();

vi.mock("node-pty", () => ptyHarness.mockModule());
vi.mock("../../src/services/bundle-sync.js", () => bundleSyncHarness.mockModule());

const { buildApp } = await import("../../src/app.js");

// Issue #4420 — the agent's read-files/write-files must not follow a symlink
// out of `cwd`.
describe("internal scaffold file routes and symlinks", () => {
  const env = createInternalAgentEnv();
  let base: string;
  let repo: string;
  let outside: string;
  let previousRoots: string | undefined;

  beforeAll(() => {
    env.setup();
  });
  afterAll(() => {
    env.teardown();
  });

  beforeEach(() => {
    ptyHarness.reset();
    bundleSyncHarness.reset();
    base = fs.mkdtempSync(path.join(os.tmpdir(), "internal-links-"));
    repo = path.join(base, "repo");
    outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "operator secret\n");
    initRepoWithReadme(repo);
    previousRoots = process.env.PROJECTS_ROOTS;
    process.env.PROJECTS_ROOTS = base;
  });

  afterEach(() => {
    if (previousRoots === undefined) delete process.env.PROJECTS_ROOTS;
    else process.env.PROJECTS_ROOTS = previousRoots;
    fs.rmSync(base, { recursive: true, force: true });
  });

  async function post(route: "read-files" | "write-files", body: Record<string, unknown>) {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: `/internal/${route}`,
      headers: agentAuth(app),
      payload: { cwd: repo, ...body },
    });
    await app.close();
    return res;
  }

  const file = (relPath: string) => ({ path: relPath, kind: "file", contents: "new\n" });

  function expectOutsideUnchanged() {
    expect(fs.readdirSync(outside)).toEqual(["secret.txt"]);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("operator secret\n");
  }

  const escapes: Array<[string, () => void, string]> = [
    ["a linked file", () => link(repo, "a.md", path.join(outside, "secret.txt")), "a.md"],
    ["a dangling link", () => link(repo, "a.md", path.join(outside, "missing.md")), "a.md"],
    [
      "a chain of links ending outside",
      () => {
        link(repo, "b.md", path.join("..", "outside", "missing.md"));
        link(repo, "a.md", "b.md");
      },
      "a.md",
    ],
    ["a linked ancestor directory", () => link(repo, "d/e", outside, "dir"), "d/e/f/secret.txt"],
    ["a linked parent directory", () => link(repo, "d", outside, "dir"), "d/secret.txt"],
    [
      "a link cycle",
      () => {
        link(repo, "a.md", "b.md");
        link(repo, "b.md", "a.md");
      },
      "a.md",
    ],
  ];

  it.each(escapes)("refuses %s on read and write", async (_name, arrange, relPath) => {
    arrange();

    const read = await post("read-files", { paths: [relPath] });
    expect(read.statusCode).toBe(400);
    expect(read.body).not.toContain("operator secret");

    // The harmless first entry is not written either.
    const write = await post("write-files", { entries: [file("first.md"), file(relPath)] });
    expect(write.statusCode).toBe(400);
    expect(fs.existsSync(path.join(repo, "first.md"))).toBe(false);
    expectOutsideUnchanged();
  });

  it("refuses a symlink entry under a linked directory, replacing nothing", async () => {
    link(repo, "d", outside, "dir");

    const res = await post("write-files", {
      entries: [{ path: "d/secret.txt", kind: "symlink", target: "x" }],
    });

    expect(res.statusCode).toBe(400);
    expectOutsideUnchanged();
  });

  it("refuses an entry that an earlier entry's own link would carry outside", async () => {
    // Each target is inside `cwd` as text; followed, `up` then `..` leaves it.
    const res = await post("write-files", {
      entries: [
        { path: "sub/up", kind: "symlink", target: ".." },
        { path: "out", kind: "symlink", target: "sub/up/.." },
        file("out/escaped.md"),
      ],
    });

    // Windows collapses the ".." as text, so there the link stays inside.
    if (process.platform !== "win32") expect(res.statusCode).toBe(400);
    expect(fs.existsSync(path.join(base, "escaped.md"))).toBe(false);
  });

  it("reads a symlink entry's target from the directory a linked parent leads to", async () => {
    // `shallow` is `cwd` itself, so the link is created three levels higher
    // than its path says.
    link(repo, "a/b/c/shallow", path.join("..", "..", ".."), "dir");

    const res = await post("write-files", {
      entries: [
        file("first.md"),
        { path: "a/b/c/shallow/s", kind: "symlink", target: "../../outside.txt" },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(fs.readdirSync(repo)).not.toContain("s");
    expect(fs.existsSync(path.join(repo, "first.md"))).toBe(false);
  });

  // Windows collapses a target's ".." as text, so there such a link stays inside.
  it.skipIf(process.platform === "win32")(
    "refuses a symlink entry whose target leaves through a link on disk",
    async () => {
      link(repo, "sub/up", "..", "dir");

      const res = await post("write-files", {
        entries: [{ path: "out", kind: "symlink", target: "sub/up/.." }],
      });

      expect(res.statusCode).toBe(400);
      expect(fs.readdirSync(repo)).not.toContain("out");
    },
  );

  it("replaces a leaf link that points outside with the requested link", async () => {
    link(repo, "a.md", path.join(outside, "secret.txt"));

    const res = await post("write-files", {
      entries: [{ path: "a.md", kind: "symlink", target: "README.md" }],
    });

    expect(res.statusCode).toBe(200);
    expect(fs.readlinkSync(path.join(repo, "a.md"))).toBe("README.md");
    expectOutsideUnchanged();
  });

  it("follows links that stay inside, also when cwd is itself reached through one", async () => {
    link(repo, "AGENTS.md", "CLAUDE.md");
    fs.mkdirSync(path.join(repo, ".agents", "skills"), { recursive: true });
    link(repo, ".claude/skills", path.join("..", ".agents", "skills"), "dir");
    fs.symlinkSync(repo, path.join(base, "alias"), "dir");
    repo = path.join(base, "alias");

    const write = await post("write-files", {
      entries: [file("AGENTS.md"), file(".claude/skills/x/SKILL.md")],
    });
    expect(write.statusCode).toBe(200);

    const read = await post("read-files", { paths: ["CLAUDE.md", ".agents/skills/x/SKILL.md"] });
    expect(read.json().files).toEqual({
      "CLAUDE.md": "new\n",
      ".agents/skills/x/SKILL.md": "new\n",
    });
  });

  it("follows an absolute in-repository link spelled through a linked cwd", async () => {
    fs.symlinkSync(repo, path.join(base, "alias"), "dir");
    repo = path.join(base, "alias");
    fs.writeFileSync(path.join(repo, "CLAUDE.md"), "claude\n");
    link(repo, "AGENTS.md", path.join(repo, "CLAUDE.md"));

    const read = await post("read-files", { paths: ["AGENTS.md"] });

    expect(read.json().files).toEqual({ "AGENTS.md": "claude\n" });
  });

  it("refuses a link that leaves the repository even to come back in", async () => {
    link(outside, "back", path.join(repo, "README.md"));
    link(repo, "a.md", path.join(outside, "back"));

    const res = await post("read-files", { paths: ["a.md"] });

    expect(res.statusCode).toBe(400);
  });
});
