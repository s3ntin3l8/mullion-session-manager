import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  CliUsageError,
  formatBrowserResult,
  parseBrowserArgs,
  runCommand,
} from "../../src/cli/core.mjs";
import { OPS } from "../../src/plugins/control-socket.js";

// Issue #2687 — `mullion browser unbind` is the CLI way out of a
// `binding_unavailable` browser; it drives the browser.unbind control op.
function fakeIo() {
  const written: Buffer[] = [];
  return {
    stdin: new EventEmitter(),
    stdout: { write: vi.fn((chunk: Buffer | string) => written.push(Buffer.from(chunk))) },
    stderr: { write: vi.fn() },
    written,
    env: {},
  };
}
function fakeClient(result: unknown) {
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    request: vi.fn(async () => result),
    openStream: vi.fn(),
  };
}

describe("mullion browser unbind", () => {
  it("calls browser.unbind for the named session and says what happened", async () => {
    const client = fakeClient({ ok: true, unbound: 1 });
    const io = fakeIo();
    const code = await runCommand(["browser", "unbind", "--session", "9"], {
      client,
      io,
    } as never);
    expect(code).toBe(0);
    expect(client.request).toHaveBeenCalledWith("browser.unbind", { sessionId: "9" });
    expect(io.written.join("")).toMatch(/Browser unbound/);
  });

  it("reports a session that had no binding", async () => {
    const io = fakeIo();
    await runCommand(["browser", "unbind", "--session", "9"], {
      client: fakeClient({ ok: true, unbound: 0 }),
      io,
    } as never);
    expect(io.written.join("")).toMatch(/no browser binding/);
  });

  it("is a session-reachable control op", () => {
    expect(OPS["browser.unbind"].scopes).toEqual(["full", "session"]);
  });
});

describe("mullion browser upload / download --save (browser file transfer)", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "browser-cli-"));

  it("upload needs a target and at least one file, and resolves paths against the cwd", () => {
    expect(() => parseBrowserArgs("upload", ["a.png"])).toThrow(CliUsageError);
    expect(() => parseBrowserArgs("upload", ["--selector", "#f"])).toThrow(CliUsageError);
    expect(
      parseBrowserArgs("upload", ["--selector", "#f", "a.png", "/abs/b.png", "--frame", "#x"]),
    ).toEqual({
      body: {
        action: "upload",
        selector: "#f",
        frame: "#x",
        files: [path.resolve("a.png"), "/abs/b.png"],
      },
      cliFlags: {},
    });
  });

  it("download --save asks the server to save, without contents", () => {
    expect(parseBrowserArgs("download", ["--save"]).body).toEqual({
      action: "download",
      save: true,
    });
  });

  it("download --out copies the saved file when it is on this machine", async () => {
    const dir = tmp();
    const saved = path.join(dir, "report.csv");
    fs.writeFileSync(saved, "saved bytes");
    const out = path.join(dir, "out.csv");
    const client = fakeClient({
      downloads: [
        {
          filename: "report.csv",
          savedPath: saved,
          savedSha256: crypto.createHash("sha256").update("saved bytes").digest("hex"),
          truncated: true,
        },
      ],
    });
    const io = fakeIo();
    const code = await runCommand(["browser", "download", "--out", out, "--session", "3"], {
      client,
      io,
    } as never);
    expect(code).toBe(0);
    expect(client.request).toHaveBeenCalledWith("browser.action", {
      action: "download",
      save: true,
      contents: true,
      sessionId: "3",
    });
    expect(fs.readFileSync(out, "utf8")).toBe("saved bytes");
    expect(io.written.join("")).toMatch(/Saved report.csv/);
  });

  it("download --out falls back to the base64 contents when the saved file is elsewhere", async () => {
    const out = path.join(tmp(), "out.csv");
    const client = fakeClient({
      downloads: [
        {
          filename: "r.csv",
          savedPath: "/nonexistent/elsewhere/r.csv",
          contents: Buffer.from("b64 bytes").toString("base64"),
        },
      ],
    });
    const code = await runCommand(["browser", "download", "--out", out, "--session", "3"], {
      client,
      io: fakeIo(),
    } as never);
    expect(code).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe("b64 bytes");
  });

  it("download --out does not copy a local file that is not the saved copy (another host's path)", async () => {
    const dir = tmp();
    const lookalike = path.join(dir, "r.csv");
    fs.writeFileSync(lookalike, "a different file at the same path");
    const out = path.join(dir, "out.csv");
    const client = fakeClient({
      downloads: [
        {
          filename: "r.csv",
          savedPath: lookalike,
          savedSha256: crypto.createHash("sha256").update("remote bytes").digest("hex"),
          contents: Buffer.from("remote bytes").toString("base64"),
        },
      ],
    });
    await runCommand(["browser", "download", "--out", out, "--session", "3"], {
      client,
      io: fakeIo(),
    } as never);
    expect(fs.readFileSync(out, "utf8")).toBe("remote bytes");
  });

  it("download --out retries without save when the save is refused", async () => {
    const out = path.join(tmp(), "out.csv");
    const contents = Buffer.from("plain").toString("base64");
    const client = fakeClient(null);
    client.request = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("needs browser-files"), { status: 501 }))
      .mockResolvedValueOnce({ downloads: [{ filename: "r.csv", contents }] });
    const code = await runCommand(["browser", "download", "--out", out, "--session", "3"], {
      client,
      io: fakeIo(),
    } as never);
    expect(code).toBe(0);
    expect(client.request).toHaveBeenLastCalledWith("browser.action", {
      action: "download",
      save: false,
      contents: true,
      sessionId: "3",
    });
    expect(fs.readFileSync(out, "utf8")).toBe("plain");
  });

  it("an explicit --save is not retried without it", async () => {
    const client = fakeClient(null);
    client.request = vi.fn().mockRejectedValue(Object.assign(new Error("no"), { status: 400 }));
    const code = await runCommand(["browser", "download", "--save", "--session", "3"], {
      client,
      io: fakeIo(),
    } as never);
    expect(code).not.toBe(0);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it("formats the saved path for download and the uploaded paths for upload", () => {
    expect(
      formatBrowserResult("download", {
        downloads: [{ filename: "a.csv", size: 3, path: "/buf/a.csv", savedPath: "/s/a.csv" }],
      }),
    ).toBe("a.csv  3b  /s/a.csv");
    expect(
      formatBrowserResult("upload", { uploaded: ["/w/a.png"], snapshot: { tree: "- t" } }),
    ).toMatch(/^Uploaded: \/w\/a.png\n\n- t/);
  });
});
