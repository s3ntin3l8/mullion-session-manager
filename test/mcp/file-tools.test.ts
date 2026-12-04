import { describe, expect, it, vi } from "vitest";
import {
  listProjectFiles,
  readProjectFile,
  searchProjectFiles,
  writeProjectFile,
} from "../../src/mcp/file-tools.mjs";
import { MullionClient } from "../../src/mcp/client.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";

// #1570 — the file MCP tools pass their arguments to the client's files.* ops.

describe("project file MCP tools", () => {
  it("forward each tool to its files.* op and return the JSON", async () => {
    const client = { projectFiles: vi.fn(async () => ({ ok: 1 })) };
    expect(JSON.parse(await readProjectFile.handler({ path: "a" }, client))).toEqual({ ok: 1 });
    await writeProjectFile.handler({ path: "a", content: "c", create: true }, client);
    await listProjectFiles.handler(undefined, client);
    await searchProjectFiles.handler({ query: "q", projectId: "2" }, client);
    expect(client.projectFiles.mock.calls).toEqual([
      ["read", { projectId: undefined, path: "a" }],
      [
        "write",
        { projectId: undefined, path: "a", content: "c", create: true, expectedMtimeMs: undefined },
      ],
      ["list", { projectId: undefined, path: undefined }],
      ["search", { projectId: "2", query: "q" }],
    ]);
  });

  it("the client drops undefined fields before sending the op", async () => {
    const client = new MullionClient({});
    const spy = vi.spyOn(client, "controlRequest").mockResolvedValue({});
    await client.projectFiles("read", { projectId: undefined, path: "a" });
    expect(spy).toHaveBeenCalledWith("files.read", { path: "a" });
  });

  // An auth-disabled host: every connection is full scope, so an omitted
  // projectId 400s; the client retries with the own session's project and
  // checkout, as listActions does.
  it("retries against the own session's project on the no-pin 400", async () => {
    const client = new MullionClient({ MULLION_SESSION_ID: "42" });
    const missing = new MullionSocketError(400, "'projectId' is required");
    const spy = vi.spyOn(client, "controlRequest").mockImplementation(async (op, body) => {
      if (op === "sessions.get") return { projectId: 7 };
      if (body.projectId === undefined) throw missing;
      return { content: "x" };
    });
    expect(await client.projectFiles("read", { path: "a" })).toEqual({ content: "x" });
    expect(spy.mock.calls.at(-1)).toEqual([
      "files.read",
      { path: "a", sessionId: "42", projectId: "7" },
    ]);
    // An explicit projectId is sent as is, with no retry.
    spy.mockClear();
    await client.projectFiles("list", { projectId: "3" });
    expect(spy.mock.calls).toEqual([["files.list", { projectId: "3" }]]);
    // No own project to fall back on: the original error stands.
    spy.mockImplementation(async (op) => {
      if (op === "sessions.get") return {};
      throw missing;
    });
    await expect(client.projectFiles("read", { path: "a" })).rejects.toBe(missing);
  });
});
