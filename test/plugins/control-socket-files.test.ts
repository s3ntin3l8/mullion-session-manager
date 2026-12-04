import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTestApp } from "../helpers/app.js";
import { makeConnectionState } from "../helpers/control-socket.js";
import { dispatch } from "../../src/plugins/control-socket.js";
import { isDotenvPath } from "../../src/plugins/control-socket-files.js";
import { projects, sessions } from "../../src/db/schema.js";

// #1570 — files.* over the control socket: a session reads and writes its OWN
// project's files through the file editor's REST routes; dotenv files are
// refused at session scope, and mkdir/delete are full scope only.

describe("isDotenvPath", () => {
  it.each([
    [".env", true],
    ["./.env", true],
    ["sub/../.env", true],
    [".ENV", true],
    ["a\\.env.local", true],
    [".env.local", true],
    ["config/.env.production", true],
    [".env/", true],
    [".env.example", false],
    [".ENV.Sample", false],
    ["env", false],
    [".envrc", false],
    ["notes/.env.md/readme", false],
  ])("%s -> %s", (p, expected) => {
    expect(isDotenvPath(p)).toBe(expected);
  });
});

describe("files.* control-socket ops (#1570)", () => {
  let cwdA: string;
  let cwdB: string;

  beforeEach(() => {
    cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "files-a-"));
    cwdB = fs.mkdtempSync(path.join(os.tmpdir(), "files-b-"));
    for (const cwd of [cwdA, cwdB]) {
      fs.writeFileSync(path.join(cwd, "README.md"), `readme of ${path.basename(cwd)}`);
      fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1");
      fs.writeFileSync(path.join(cwd, ".env.local"), "SECRET=2");
      fs.writeFileSync(path.join(cwd, ".env.example"), "SECRET=");
      fs.mkdirSync(path.join(cwd, "sub"));
    }
  });
  afterEach(() => {
    fs.rmSync(cwdA, { recursive: true, force: true });
    fs.rmSync(cwdB, { recursive: true, force: true });
  });

  async function setup() {
    const app = await buildTestApp();
    await app.ready();
    const mk = (name: string, cwd: string) =>
      Number(app.db.insert(projects).values({ name, cwd }).run().lastInsertRowid);
    const projectA = mk("a", cwdA);
    const projectB = mk("b", cwdB);
    const agent = String(
      Number(
        app.db.insert(sessions).values({ projectId: projectA, command: "claude", cwd: cwdA }).run()
          .lastInsertRowid,
      ),
    );
    const session = makeConnectionState("session", agent);
    const full = makeConnectionState("full", null);
    let id = 0;
    const call = async (
      conn: typeof session,
      op: string,
      body: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> => {
      await dispatch(app, conn.conn, { id: ++id, op, body });
      return conn.frames.at(-1) as Record<string, unknown>;
    };
    return { app, projectA, projectB, session, full, call };
  }

  it("session scope reads, stats, lists, searches and writes its own project's files", async () => {
    const { session, call } = await setup();
    const read = await call(session, "files.read", { path: "README.md" });
    expect(read).toMatchObject({ ok: true, status: 200 });
    expect((read.result as { content: string }).content).toBe(`readme of ${path.basename(cwdA)}`);

    expect(await call(session, "files.stat", { path: "README.md" })).toMatchObject({ ok: true });
    const list = await call(session, "files.list");
    const names = (list.result as { entries: { name: string }[] }).entries.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["README.md", "sub"]));
    const search = await call(session, "files.search", { query: "readme" });
    expect(JSON.stringify(search.result)).toContain("README.md");

    const created = await call(session, "files.write", {
      path: "sub/new.txt",
      content: "hello",
      create: true,
    });
    expect(created).toMatchObject({ ok: true, status: 200 });
    expect(fs.readFileSync(path.join(cwdA, "sub/new.txt"), "utf8")).toBe("hello");
    const mtimeMs = (read.result as { mtimeMs: number }).mtimeMs;
    expect(
      await call(session, "files.write", { path: "README.md", content: "x", expectedMtimeMs: 1 }),
    ).toMatchObject({ ok: false, status: 409 });
    await call(session, "files.write", {
      path: "README.md",
      content: "new",
      expectedMtimeMs: mtimeMs,
    });
    expect(fs.readFileSync(path.join(cwdA, "README.md"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(cwdB, "README.md"), "utf8")).toContain("readme of");
  });

  it("session scope refuses dotenv files on read, write and stat, but allows .env.example", async () => {
    const { session, call } = await setup();
    const statuses: unknown[] = [];
    for (const p of [".env", ".env.local", "./.env", "sub/../.env", ".ENV"]) {
      statuses.push((await call(session, "files.read", { path: p })).status);
    }
    statuses.push((await call(session, "files.stat", { path: ".env" })).status);
    statuses.push((await call(session, "files.write", { path: ".env", content: "X=1" })).status);
    statuses.push(
      (await call(session, "files.write", { path: ".env.new", content: "X", create: true })).status,
    );
    expect(statuses).toEqual([403, 403, 403, 403, 403, 403, 403, 403]);
    expect(fs.readFileSync(path.join(cwdA, ".env"), "utf8")).toBe("SECRET=1");
    expect(fs.existsSync(path.join(cwdA, ".env.new"))).toBe(false);

    const example = await call(session, "files.read", { path: ".env.example" });
    expect(example).toMatchObject({ ok: true, result: { content: "SECRET=" } });
  });

  it("session scope refuses a read or write through a symlink to a dotenv file", async () => {
    const { session, full, call, projectA } = await setup();
    fs.symlinkSync(".env", path.join(cwdA, "alias.txt"));
    const statuses: unknown[] = [];
    statuses.push((await call(session, "files.read", { path: "alias.txt" })).status);
    statuses.push((await call(session, "files.write", { path: "alias.txt", content: "X" })).status);
    expect(statuses).toEqual([403, 403]);
    expect(fs.readFileSync(path.join(cwdA, ".env"), "utf8")).toBe("SECRET=1");
    // Full scope is not gated, through an alias either.
    const body = { projectId: String(projectA), path: "alias.txt", content: "X" };
    expect(await call(full, "files.write", body)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(cwdA, ".env"), "utf8")).toBe("X");
  });

  it("session scope refuses a write through an alias whose target cannot be read", async () => {
    const { session, call } = await setup();
    fs.symlinkSync(".env", path.join(cwdA, "alias.txt"));
    const big = "A=".padEnd(1024 * 1024 + 10, "x");
    const cases: [string | Buffer, number][] = [
      [Buffer.from([0x41, 0x3d, 0xff, 0x0a]), 415],
      [big, 413],
    ];
    for (const [content, status] of cases) {
      fs.writeFileSync(path.join(cwdA, ".env"), content);
      const reply = await call(session, "files.write", { path: "alias.txt", content: "PWNED=1" });
      expect(reply).toMatchObject({ ok: false, status });
      expect(fs.readFileSync(path.join(cwdA, ".env"))).toEqual(Buffer.from(content));
    }
  });

  it("session scope may not name another project, nor mkdir or delete", async () => {
    const { session, call, projectB } = await setup();
    const statuses: unknown[] = [];
    for (const op of ["files.read", "files.list", "files.stat", "files.search", "files.write"]) {
      const body = { projectId: String(projectB), path: "README.md", content: "pwn", query: "r" };
      statuses.push((await call(session, op, body)).status);
    }
    statuses.push((await call(session, "files.delete", { path: "README.md" })).status);
    statuses.push((await call(session, "files.mkdir", { path: "newdir" })).status);
    expect(statuses).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(fs.existsSync(path.join(cwdA, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(cwdA, "newdir"))).toBe(false);
    expect(fs.readFileSync(path.join(cwdB, "README.md"), "utf8")).toContain("readme of");
  });

  it("validates the body before forwarding", async () => {
    const { session, call } = await setup();
    const statuses: unknown[] = [];
    statuses.push((await call(session, "files.read", {})).status);
    statuses.push((await call(session, "files.read", { path: 7 })).status);
    statuses.push((await call(session, "files.write", { path: "a.txt" })).status);
    statuses.push(
      (await call(session, "files.write", { path: "a", content: "", create: 1 })).status,
    );
    statuses.push(
      (await call(session, "files.write", { path: "a", content: "", expectedMtimeMs: "1" })).status,
    );
    statuses.push((await call(session, "files.search", { query: 3 })).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400, 400]);
    // Containment stays the route's: a path out of the project never gets written.
    const escape = await call(session, "files.write", {
      path: "../x.txt",
      content: "x",
      create: true,
    });
    expect(escape.ok).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(cwdA), "x.txt"))).toBe(false);
  });

  it("full scope reads .env, names the project, and may mkdir and delete", async () => {
    const { full, call, projectA, projectB, app } = await setup();
    expect((await call(full, "files.read", { path: ".env" })).status).toBe(400); // no projectId
    const env = await call(full, "files.read", { projectId: String(projectB), path: ".env" });
    expect(env).toMatchObject({ ok: true, result: { content: "SECRET=1" } });

    const other = Number(
      app.db.insert(sessions).values({ projectId: projectA, command: "bash", cwd: cwdA }).run()
        .lastInsertRowid,
    );
    const a = (extra: Record<string, unknown>) => ({ projectId: projectA, ...extra });
    expect(await call(full, "files.mkdir", a({ path: "made", sessionId: other }))).toMatchObject({
      ok: true,
    });
    expect(fs.statSync(path.join(cwdA, "made")).isDirectory()).toBe(true);
    expect(await call(full, "files.delete", a({ path: "made" }))).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(cwdA, "made"))).toBe(false);
    expect((await call(full, "files.list", a({ sessionId: {} }))).status).toBe(400);
    expect(
      (await call(full, "files.write", a({ path: "a", content: "", sessionId: "x" }))).status,
    ).toBe(400);
  });
});
