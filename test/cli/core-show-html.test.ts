import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeClient, fakeIo } from "../helpers/cli-core-fakes.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "show-html-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("mullion show-html", () => {
  it("sends the file and title to sessions.show_html, with no session override", async () => {
    const file = path.join(dir, "chart.html");
    fs.writeFileSync(file, "<svg/>");
    const client = fakeClient({ request: vi.fn(async () => ({ id: 2, title: "Chart" })) });
    const io = fakeIo();
    expect(await runCommand(["show-html", file, "--title", "Chart"], { client, io })).toBe(0);
    expect(client.request).toHaveBeenCalledWith("sessions.show_html", {
      title: "Chart",
      html: "<svg/>",
    });
    expect(Buffer.concat(io.written).toString()).toContain('"Chart" (item 2)');
  });

  it("retries with MULLION_SESSION_ID when a full-scope connection has no pinned session", async () => {
    const file = path.join(dir, "chart.html");
    fs.writeFileSync(file, "<svg/>");
    const request = vi
      .fn()
      .mockRejectedValueOnce(new MullionSocketError(400, "'sessionId' is required"))
      .mockResolvedValueOnce({ id: 2, title: "Chart" });
    const io = fakeIo();
    io.env = { MULLION_SESSION_ID: "42" };
    expect(
      await runCommand(["show-html", file, "--title", "Chart"], {
        client: fakeClient({ request }),
        io,
      }),
    ).toBe(0);
    expect(request).toHaveBeenLastCalledWith("sessions.show_html", {
      title: "Chart",
      html: "<svg/>",
      sessionId: "42",
    });
  });

  it("refuses a missing title, a missing file and an oversize file before any request", async () => {
    const file = path.join(dir, "big.html");
    fs.writeFileSync(file, "x".repeat(512 * 1024 + 1));
    const client = fakeClient({ request: vi.fn() });
    for (const args of [
      ["show-html", file],
      ["show-html", path.join(dir, "nope.html"), "--title", "t"],
      ["show-html", file, "--title", "t"],
      ["show-html", "--title", "t"],
    ]) {
      expect(await runCommand(args, { client, io: fakeIo() })).not.toBe(0);
    }
    expect(client.request).not.toHaveBeenCalled();
  });
});
