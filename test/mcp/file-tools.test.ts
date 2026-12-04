import { describe, expect, it, vi } from "vitest";
import {
  listProjectFiles,
  readProjectFile,
  searchProjectFiles,
  writeProjectFile,
} from "../../src/mcp/file-tools.mjs";
import { MullionClient } from "../../src/mcp/client.mjs";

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
});
