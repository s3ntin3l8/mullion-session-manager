import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../../src/app.js";
import { fakeIo } from "../helpers/cli-core-fakes.js";
import { ResponseReader, send, spawnServer } from "../helpers/mcp-server-process.js";
import { MullionSocketClient } from "../../src/cli/client.mjs";
import { runCommand } from "../../src/cli/core.mjs";

// One input through the route, `mullion issue lint` and the `lint_issue` MCP
// tool, against a real app and its control socket (issue #4169).
describe("POST /api/issues/lint and its consumers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-"));
  const socketPath = path.join(dir, "c.sock");
  const previousSocket = process.env.MULLION_SOCKET_PATH;
  let app: FastifyInstance;
  const input = { title: "no type", body: "See #12.\n\nAgent: Claude", labels: ["bug"] };

  beforeAll(async () => {
    process.env.MULLION_SOCKET_PATH = socketPath;
    app = await buildApp();
    await app.ready();
    // The checkout the CLI and the MCP server run in, with a visual check.
    fs.mkdirSync(path.join(dir, "visual"));
    fs.writeFileSync(
      path.join(dir, "visual", "scenes.json"),
      JSON.stringify({ scenes: [{ name: "board" }, { name: "loop", tags: ["audit"] }] }),
    );
    fs.writeFileSync(path.join(dir, "body.md"), input.body);
  });

  afterAll(async () => {
    await app?.close();
    if (previousSocket === undefined) delete process.env.MULLION_SOCKET_PATH;
    else process.env.MULLION_SOCKET_PATH = previousSocket;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function viaRoute(payload: object) {
    return app.inject({ method: "POST", url: "/api/issues/lint", payload });
  }

  it("lints with the configured task label", async () => {
    const response = await viaRoute(input);
    expect(response.statusCode).toBe(200);
    const { findings } = response.json();
    expect(findings.map((f: { rule: string }) => f.rule)).toEqual([
      "title",
      "label",
      "directive",
      "scope",
      "acceptance-criteria",
      "out-of-scope",
      "bare-reference",
    ]);
    expect(findings[1].message).toContain(app.config.MULLION_TASK_LABEL);
    expect((await viaRoute({ title: "t" })).statusCode).toBe(400);
  });

  it("warns about an oversized Scope", async () => {
    const body = `## Scope\n\n${"- [ ] Do it.\n".repeat(11)}`;
    const response = await viaRoute({ ...input, body });
    expect(response.statusCode).toBe(200);
    expect(response.json().findings).toContainEqual(
      expect.objectContaining({ rule: "size", severity: "warning" }),
    );
  });

  it("returns the same findings from the CLI and the MCP tool", async () => {
    const expected = (await viaRoute({ ...input, sceneNames: ["board"] })).json();
    expect(expected.findings.map((f: { rule: string }) => f.rule)).toContain("visual-expect");

    const io = { ...fakeIo(), cwd: dir };
    const client = new MullionSocketClient({ env: {}, socketPath });
    const code = await runCommand(
      [
        ..."issue lint --json --label bug".split(" "),
        "--title",
        input.title,
        "--body-file",
        path.join(dir, "body.md"),
      ],
      { client, io },
    );
    expect(code).toBe(1);
    expect(JSON.parse(Buffer.concat(io.written).toString())).toEqual(expected);

    const child = spawnServer({ MULLION_SOCKET_PATH: socketPath }, { cwd: dir });
    try {
      const reader = new ResponseReader(child);
      send(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "lint_issue", arguments: input },
      });
      const { result } = await reader.waitForId(1);
      const content = (result as { content: { text: string }[] }).content;
      expect(JSON.parse(content[0].text)).toEqual(expected);
    } finally {
      child.kill();
    }
  });

  it("is a usage error without a readable body file", async () => {
    for (const args of [
      ["--title", "t"],
      ["--title", "t", "--body-file", path.join(dir, "missing")],
    ]) {
      const client = new MullionSocketClient({ env: {}, socketPath });
      expect(await runCommand(["issue", "lint", ...args], { client, io: fakeIo() })).toBe(2);
    }
  });
});
