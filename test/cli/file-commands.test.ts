import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import { runCommand } from "../../src/cli/core.mjs";

// #1570 — `mullion file read|write|ls` over the files.* ops.

function run(argv: string[], result: unknown, stdin = "") {
  const out: string[] = [];
  const err: string[] = [];
  const request = vi.fn(async () => result);
  const io = {
    stdin: Readable.from([stdin]),
    stdout: { write: (c: string) => out.push(c) },
    stderr: { write: (c: string) => err.push(c) },
    env: {},
  };
  return runCommand(argv, { client: { request, close: vi.fn() }, io }).then((code) => ({
    code,
    out: out.join(""),
    err: err.join(""),
    request,
  }));
}

describe("mullion file (#1570)", () => {
  it("read prints the content as-is, or the record with --json", async () => {
    const r = await run(["file", "read", "a.txt"], { path: "a.txt", content: "hi\n" });
    expect(r).toMatchObject({ code: 0, out: "hi\n" });
    expect(r.request).toHaveBeenCalledWith("files.read", { path: "a.txt" });
    const j = await run(["file", "read", "a.txt", "--project", "3", "--json"], { content: "x" });
    expect(JSON.parse(j.out)).toEqual({ content: "x" });
    expect(j.request).toHaveBeenCalledWith("files.read", { projectId: "3", path: "a.txt" });
    expect((await run(["file", "read"], {})).code).toBe(2);
  });

  it("write sends stdin as the content", async () => {
    const r = await run(
      ["file", "write", "b.txt", "--create", "--expected-mtime", "5"],
      { size: 4, mtimeMs: 9 },
      "body",
    );
    expect(r).toMatchObject({ code: 0, out: "b.txt\t4 bytes\n" });
    expect(r.request).toHaveBeenCalledWith("files.write", {
      path: "b.txt",
      content: "body",
      create: true,
      expectedMtimeMs: 5,
    });
  });

  it("ls prints one line per entry", async () => {
    const listing = { entries: [{ name: "src", kind: "dir", size: 0 }], truncated: true };
    const r = await run(["file", "ls", "sub"], listing);
    expect(r.out).toBe("src\tdir\t0\n(truncated)\n");
    expect(r.request).toHaveBeenCalledWith("files.list", { path: "sub" });
    expect((await run(["file", "ls"], {})).request).toHaveBeenCalledWith("files.list", {});
  });
});
