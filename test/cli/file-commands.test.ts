import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";

// #1570 — `mullion file read|write|ls` over the files.* ops.

type Request = (op: string, body: Record<string, unknown>) => Promise<unknown>;

function run(
  argv: string[],
  result: unknown,
  stdin = "",
  opts: { env?: Record<string, string>; impl?: Request } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const request = vi.fn<Request>(opts.impl ?? (async () => result));
  const io = {
    stdin: Readable.from([stdin]),
    stdout: { write: (c: string) => out.push(c) },
    stderr: { write: (c: string) => err.push(c) },
    env: opts.env ?? {},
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

  // An auth-disabled host: full scope, no pin, so the omitted projectId 400s;
  // the verb retries with MULLION_SESSION_ID's own project and checkout.
  it("retries against the own session's project on the no-pin 400", async () => {
    const missing = new MullionSocketError(400, "'projectId' is required");
    const impl: Request = async (op, body) => {
      if (op === "sessions.get") return { projectId: 7 };
      if (body.projectId === undefined) throw missing;
      return { entries: [] };
    };
    const r = await run(["file", "ls"], null, "", { env: { MULLION_SESSION_ID: "42" }, impl });
    expect(r.code).toBe(0);
    expect(r.request.mock.calls.at(-1)).toEqual([
      "files.list",
      { sessionId: "42", projectId: "7" },
    ]);
    // No own session to fall back on, or no project on it: the error stands.
    expect((await run(["file", "ls"], null, "", { impl })).request).toHaveBeenCalledTimes(1);
    const noProject: Request = async (op) => {
      if (op === "sessions.get") return {};
      throw missing;
    };
    const env = { MULLION_SESSION_ID: "42" };
    expect((await run(["file", "ls"], null, "", { env, impl: noProject })).code).not.toBe(0);
    const lookupFails: Request = async () => {
      throw missing;
    };
    expect((await run(["file", "ls"], null, "", { env, impl: lookupFails })).err).toContain(
      "'projectId' is required",
    );
  });
});
