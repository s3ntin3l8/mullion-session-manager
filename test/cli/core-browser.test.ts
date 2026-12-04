import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import {
  BROWSER_ACTIONS,
  parseBrowserArgs,
  formatRefTable,
  formatBrowserResult,
  runCommand,
  CliUsageError,
} from "../../src/cli/core.mjs";
import { MullionSocketError } from "../../src/cli/client.mjs";
import { fakeIo, fakeClient } from "../helpers/cli-core-fakes.js";

// ---------------------------------------------------------------------------
// parseBrowserArgs — every action in BROWSER_ACTIONS, since this is the
// #379-deferred surface the plan explicitly calls out as needing full,
// unrushed coverage.
// ---------------------------------------------------------------------------

describe("parseBrowserArgs", () => {
  it("covers every action declared in BROWSER_ACTIONS with at least one test below", () => {
    // Not a real assertion of behavior — just a tripwire so a future new
    // action added to the table without a matching test here fails loudly
    // instead of silently shipping unparsed.
    const covered = new Set([
      "navigate",
      "snapshot",
      "click",
      "fill",
      "press",
      "type",
      "select",
      "check",
      "uncheck",
      "wait",
      "dialog",
      "hover",
      "scroll",
      "get",
      "eval",
      "screenshot",
      "console",
      "errors",
      "find",
      "download",
      "upload", // its parse tests are in browser-commands.test.ts (this file is at its size ceiling)
    ]);
    expect(new Set(Object.keys(BROWSER_ACTIONS))).toEqual(covered);
  });

  it("navigate: url positional + optional --wait-until", () => {
    expect(parseBrowserArgs("navigate", ["http://x", "--wait-until", "networkidle"])).toEqual({
      body: { action: "navigate", url: "http://x", wait_until: "networkidle" },
      cliFlags: {},
    });
  });

  it("navigate: requires a url", () => {
    expect(() => parseBrowserArgs("navigate", [])).toThrow(CliUsageError);
  });

  it("navigate: --wait-until must be one of the server's enum values", () => {
    expect(() => parseBrowserArgs("navigate", ["http://x", "--wait-until", "bogus"])).toThrow(
      CliUsageError,
    );
  });

  for (const action of [
    "navigate",
    "snapshot",
    "dialog",
    "eval",
    "screenshot",
    "console",
    "errors",
    "download",
  ]) {
    it(`${action}: rejects --ref/--selector — this action takes no target`, () => {
      const positional = action === "navigate" ? ["http://x"] : action === "eval" ? ["1"] : [];
      expect(() => parseBrowserArgs(action, [...positional, "--ref", "e1"])).toThrow(CliUsageError);
      expect(() => parseBrowserArgs(action, [...positional, "--selector", "#a"])).toThrow(
        CliUsageError,
      );
    });
  }

  // find's own args (`--by`, a positional value) are otherwise fully valid
  // here — the point is that --ref/--selector rejection must fire even when
  // find's `isFind` early-return branch would otherwise be reached, since
  // that check happens before it in parseBrowserArgs.
  it("find: also rejects --ref/--selector, ahead of its own isFind early return", () => {
    expect(() => parseBrowserArgs("find", ["x", "--by", "text", "--ref", "e1"])).toThrow(
      CliUsageError,
    );
    expect(() => parseBrowserArgs("find", ["x", "--by", "text", "--selector", "#a"])).toThrow(
      CliUsageError,
    );
  });

  it("snapshot: no args needed", () => {
    expect(parseBrowserArgs("snapshot", [])).toEqual({
      body: { action: "snapshot" },
      cliFlags: {},
    });
  });

  it("click: requires --ref or --selector", () => {
    expect(() => parseBrowserArgs("click", [])).toThrow(CliUsageError);
    expect(parseBrowserArgs("click", ["--ref", "e1"])).toEqual({
      body: { action: "click", ref: "e1" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("click", ["--selector", "#a"])).toEqual({
      body: { action: "click", selector: "#a" },
      cliFlags: {},
    });
  });

  it("click: --ref and --selector are mutually exclusive", () => {
    expect(() => parseBrowserArgs("click", ["--ref", "e1", "--selector", "#a"])).toThrow(
      CliUsageError,
    );
  });

  it("fill: value positional + required target", () => {
    expect(parseBrowserArgs("fill", ["hello", "--selector", "#a"])).toEqual({
      body: { action: "fill", selector: "#a", value: "hello" },
      cliFlags: {},
    });
    expect(() => parseBrowserArgs("fill", ["hello"])).toThrow(CliUsageError);
    expect(() => parseBrowserArgs("fill", ["--selector", "#a"])).toThrow(CliUsageError);
  });

  for (const action of ["press", "type"]) {
    it(`${action}: value positional required, target OPTIONAL — falls back to a global keyboard action (executeBrowserAction's page.keyboard.${action})`, () => {
      expect(parseBrowserArgs(action, ["hello", "--selector", "#a"])).toEqual({
        body: { action, selector: "#a", value: "hello" },
        cliFlags: {},
      });
      expect(parseBrowserArgs(action, ["hello"])).toEqual({
        body: { action, value: "hello" },
        cliFlags: {},
      });
      expect(() => parseBrowserArgs(action, ["--selector", "#a"])).toThrow(CliUsageError);
    });
  }

  it("select: a single value is sent as a bare string", () => {
    expect(parseBrowserArgs("select", ["opt1", "--selector", "#a"])).toEqual({
      body: { action: "select", selector: "#a", value: "opt1" },
      cliFlags: {},
    });
  });

  it("select: two or more values are sent as an array", () => {
    expect(parseBrowserArgs("select", ["opt1", "opt2", "--selector", "#a"])).toEqual({
      body: { action: "select", selector: "#a", value: ["opt1", "opt2"] },
      cliFlags: {},
    });
  });

  it("select: requires at least one value", () => {
    expect(() => parseBrowserArgs("select", ["--selector", "#a"])).toThrow(CliUsageError);
  });

  for (const action of ["check", "uncheck", "hover"]) {
    it(`${action}: requires a target, no value`, () => {
      expect(parseBrowserArgs(action, ["--ref", "e1"])).toEqual({
        body: { action, ref: "e1" },
        cliFlags: {},
      });
      expect(() => parseBrowserArgs(action, [])).toThrow(CliUsageError);
    });
  }

  it("get: target is OPTIONAL — falls back to page.content() when omitted", () => {
    expect(parseBrowserArgs("get", ["--ref", "e1"])).toEqual({
      body: { action: "get", ref: "e1" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("get", [])).toEqual({ body: { action: "get" }, cliFlags: {} });
  });

  it("wait: value and target are both optional", () => {
    expect(parseBrowserArgs("wait", [])).toEqual({ body: { action: "wait" }, cliFlags: {} });
    expect(parseBrowserArgs("wait", ["Dashboard"])).toEqual({
      body: { action: "wait", value: "Dashboard" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("wait", ["--selector", "#a"])).toEqual({
      body: { action: "wait", selector: "#a" },
      cliFlags: {},
    });
  });

  it("dialog: value (accept/dismiss) is OPTIONAL — omitting it clears the pending dialog action/text (executeBrowserAction's own else branch), no target", () => {
    expect(parseBrowserArgs("dialog", ["accept"])).toEqual({
      body: { action: "dialog", value: "accept" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("dialog", ["dismiss", "--text", "override"])).toEqual({
      body: { action: "dialog", value: "dismiss", text: "override" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("dialog", [])).toEqual({ body: { action: "dialog" }, cliFlags: {} });
    expect(() => parseBrowserArgs("dialog", ["bogus"])).toThrow(CliUsageError);
  });

  it("scroll: value enum top/bottom, optional x/y and target", () => {
    expect(parseBrowserArgs("scroll", ["bottom"])).toEqual({
      body: { action: "scroll", value: "bottom" },
      cliFlags: {},
    });
    expect(parseBrowserArgs("scroll", ["--x", "10", "--y", "20"])).toEqual({
      body: { action: "scroll", x: 10, y: 20 },
      cliFlags: {},
    });
    expect(() => parseBrowserArgs("scroll", ["sideways"])).toThrow(CliUsageError);
  });

  it("eval: requires a script", () => {
    expect(parseBrowserArgs("eval", ["document.title"])).toEqual({
      body: { action: "eval", script: "document.title" },
      cliFlags: {},
    });
    expect(() => parseBrowserArgs("eval", [])).toThrow(CliUsageError);
  });

  it("eval: rejects an empty script, matching the server's minLength: 1", () => {
    expect(() => parseBrowserArgs("eval", [""])).toThrow(CliUsageError);
  });

  it("screenshot: no positional, optional --out surfaced via cliFlags not body", () => {
    expect(parseBrowserArgs("screenshot", ["--out", "/tmp/shot.png"])).toEqual({
      body: { action: "screenshot" },
      cliFlags: { out: "/tmp/shot.png" },
    });
  });

  for (const action of ["console", "errors"]) {
    it(`${action}: no args needed`, () => {
      expect(parseBrowserArgs(action, [])).toEqual({ body: { action }, cliFlags: {} });
    });
  }

  describe("download (issue #381, 3.10)", () => {
    it("no args needed — no timeout_ms/contents/max_bytes/clear by default", () => {
      expect(parseBrowserArgs("download", [])).toEqual({
        body: { action: "download" },
        cliFlags: {},
      });
    });

    it("--timeout maps to timeout_ms", () => {
      expect(parseBrowserArgs("download", ["--timeout", "5000"])).toEqual({
        body: { action: "download", timeout_ms: 5000 },
        cliFlags: {},
      });
    });

    it("--contents maps to contents", () => {
      expect(parseBrowserArgs("download", ["--contents"])).toEqual({
        body: { action: "download", contents: true },
        cliFlags: {},
      });
    });

    it("--max-bytes maps to max_bytes", () => {
      expect(parseBrowserArgs("download", ["--max-bytes", "1024"])).toEqual({
        body: { action: "download", max_bytes: 1024 },
        cliFlags: {},
      });
    });

    it("--out with no explicit --contents implicitly requests contents: true", () => {
      expect(parseBrowserArgs("download", ["--out", "/tmp/f.csv"])).toEqual({
        body: { action: "download", save: true, contents: true },
        cliFlags: { out: "/tmp/f.csv", impliedSave: true },
      });
    });

    it("--out with an explicit --contents=false is respected, not overridden", () => {
      expect(parseBrowserArgs("download", ["--out", "/tmp/f.csv", "--contents=false"])).toEqual({
        body: { action: "download", save: true, contents: false },
        cliFlags: { out: "/tmp/f.csv", impliedSave: true },
      });
    });

    it("rejects --ref/--selector — this action takes no target (also covered by the shared NO_TARGET loop above)", () => {
      expect(() => parseBrowserArgs("download", ["--ref", "e1"])).toThrow(CliUsageError);
    });

    it("rejects --frame — this action isn't frame-scoped", () => {
      expect(() => parseBrowserArgs("download", ["--frame", "#x"])).toThrow(CliUsageError);
    });
  });

  it("find: requires --by, validates enum and --limit range", () => {
    expect(parseBrowserArgs("find", ["Sign in", "--by", "text"])).toEqual({
      body: { by: "text", value: "Sign in" },
      cliFlags: {},
    });
    expect(
      parseBrowserArgs("find", ["btn", "--by", "role", "--name", "Submit", "--limit", "5"]),
    ).toEqual({ body: { by: "role", value: "btn", name: "Submit", limit: 5 }, cliFlags: {} });
    expect(() => parseBrowserArgs("find", ["x"])).toThrow(CliUsageError);
    expect(() => parseBrowserArgs("find", ["x", "--by", "bogus"])).toThrow(CliUsageError);
    expect(() => parseBrowserArgs("find", ["x", "--by", "text", "--limit", "0"])).toThrow(
      CliUsageError,
    );
    expect(() => parseBrowserArgs("find", ["x", "--by", "text", "--limit", "51"])).toThrow(
      CliUsageError,
    );
  });

  it("find: rejects an empty value, matching the server's minLength: 1", () => {
    expect(() => parseBrowserArgs("find", ["", "--by", "text"])).toThrow(CliUsageError);
  });

  it("find: rejects a non-integer --limit", () => {
    expect(() => parseBrowserArgs("find", ["x", "--by", "text", "--limit", "2.5"])).toThrow(
      CliUsageError,
    );
  });

  it("rejects an unknown action", () => {
    expect(() => parseBrowserArgs("bogus", [])).toThrow(CliUsageError);
  });

  it("rejects a trailing unexpected positional argument", () => {
    expect(() => parseBrowserArgs("click", ["--ref", "e1", "extra"])).toThrow(CliUsageError);
  });

  // Issue #382 (3.11) — --frame, a CSS selector for an iframe host element.
  describe("--frame", () => {
    it("is threaded into the body for an action that allows it", () => {
      expect(parseBrowserArgs("click", ["--ref", "e1", "--frame", "#iframe-host"])).toEqual({
        body: { action: "click", ref: "e1", frame: "#iframe-host" },
        cliFlags: {},
      });
    });

    it("is threaded into find's body too", () => {
      expect(parseBrowserArgs("find", ["x", "--by", "text", "--frame", "#iframe-host"])).toEqual({
        body: { by: "text", value: "x", frame: "#iframe-host" },
        cliFlags: {},
      });
    });

    it("is omitted from the body entirely when not passed", () => {
      expect(parseBrowserArgs("click", ["--ref", "e1"])).toEqual({
        body: { action: "click", ref: "e1" },
        cliFlags: {},
      });
    });

    for (const action of ["navigate", "screenshot", "dialog", "console", "errors", "download"]) {
      it(`is rejected on '${action}', which does not take a frame`, () => {
        const positional = action === "navigate" ? ["http://x"] : [];
        expect(() => parseBrowserArgs(action, [...positional, "--frame", "#x"])).toThrow(
          CliUsageError,
        );
      });
    }

    for (const action of [
      "snapshot",
      "click",
      "fill",
      "select",
      "check",
      "uncheck",
      "hover",
      "get",
      "wait",
      "scroll",
      "eval",
      "find",
    ]) {
      it(`is accepted on '${action}'`, () => {
        const extra =
          action === "fill"
            ? ["hello"]
            : action === "select"
              ? ["opt1"]
              : action === "eval"
                ? ["1+1"]
                : action === "find"
                  ? ["x", "--by", "text"]
                  : [];
        const target = ["click", "fill", "select", "check", "uncheck", "hover"].includes(action)
          ? ["--ref", "e1"]
          : [];
        expect(() =>
          parseBrowserArgs(action, [...extra, ...target, "--frame", "#a"]),
        ).not.toThrow();
      });
    }

    it("press/type reject --frame with no target (no frame-scoped keyboard fallback)", () => {
      expect(() => parseBrowserArgs("press", ["Enter", "--frame", "#a"])).toThrow(CliUsageError);
      expect(() => parseBrowserArgs("type", ["hi", "--frame", "#a"])).toThrow(CliUsageError);
    });

    it("press/type accept --frame when a target is also given", () => {
      expect(parseBrowserArgs("press", ["Enter", "--selector", "#in", "--frame", "#a"])).toEqual({
        body: { action: "press", selector: "#in", value: "Enter", frame: "#a" },
        cliFlags: {},
      });
      expect(parseBrowserArgs("type", ["hi", "--ref", "e1", "--frame", "#a"])).toEqual({
        body: { action: "type", ref: "e1", value: "hi", frame: "#a" },
        cliFlags: {},
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

describe("formatRefTable", () => {
  it("renders an aligned ref/role/name table", () => {
    const table = formatRefTable([
      { ref: "e1", role: "button", name: "Submit" },
      { ref: "e20", role: "textbox", name: "Email" },
    ]);
    expect(table).toContain("ref");
    expect(table).toContain("e1 ");
    expect(table).toContain("e20");
  });

  it("renders a placeholder for an empty list", () => {
    expect(formatRefTable([])).toBe("(no elements)");
  });
});

describe("formatBrowserResult", () => {
  it("find: match count + ref table + invalidation note", () => {
    const out = formatBrowserResult("find", {
      matchCount: 1,
      elements: [{ ref: "e1", role: "button", name: "Go" }],
    });
    expect(out).toContain("1 match(es)");
    expect(out).toContain("invalidated");
  });

  it("console: renders [type] text lines, or a placeholder when empty", () => {
    expect(
      formatBrowserResult("console", { logs: [{ type: "log", text: "hi", timestamp: 1 }] }),
    ).toBe("[log] hi");
    expect(formatBrowserResult("console", { logs: [] })).toBe("(no console output)");
  });

  it("errors: renders stack (or message) per entry, or a placeholder when empty", () => {
    expect(formatBrowserResult("errors", { errors: [{ message: "boom", timestamp: 1 }] })).toBe(
      "boom",
    );
    expect(formatBrowserResult("errors", { errors: [] })).toBe("(no errors)");
  });

  it("eval: string results print bare, others JSON-stringified", () => {
    expect(formatBrowserResult("eval", { result: "hello" })).toBe("hello");
    expect(formatBrowserResult("eval", { result: 42 })).toBe("42");
  });

  it("get: renders text/value/checked as JSON", () => {
    const out = formatBrowserResult("get", { text: "hi", value: "v", checked: true });
    expect(JSON.parse(out)).toEqual({ text: "hi", value: "v", checked: true });
  });

  it("download: renders filename/size/path per entry (with a truncated note), or a placeholder when empty", () => {
    const out = formatBrowserResult("download", {
      downloads: [
        { filename: "report.csv", size: 123, path: "/tmp/x/report.csv" },
        { filename: "big.bin", size: 999999, path: "/tmp/x/big.bin", truncated: true },
      ],
    });
    expect(out).toContain("report.csv");
    expect(out).toContain("123b");
    expect(out).toContain("/tmp/x/report.csv");
    expect(out).toContain("truncated");
    expect(formatBrowserResult("download", { downloads: [] })).toBe("(no downloads)");
  });

  it("default (e.g. click/navigate): snapshot tree + ref table + invalidation note", () => {
    const out = formatBrowserResult("click", {
      snapshot: { tree: "- generic: Hello", elements: [{ ref: "e1", role: "button", name: "Go" }] },
    });
    expect(out).toContain("- generic: Hello");
    expect(out).toContain("e1");
    expect(out).toContain("invalidated");
  });
});

describe("runCommand", () => {
  describe("browser screenshot output", () => {
    it("writes the decoded PNG to stdout by default", async () => {
      const png = Buffer.from([1, 2, 3]);
      const client = fakeClient({
        request: vi.fn(async () => ({ screenshot: png.toString("base64") })),
      });
      const io = fakeIo();
      await runCommand(["browser", "screenshot"], { client, io });
      expect(Buffer.concat(io.written)).toEqual(png);
    });

    it("writes to --out <path> instead of stdout when given", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-screenshot-"));
      const outPath = path.join(dir, "shot.png");
      const png = Buffer.from([9, 9, 9]);
      const client = fakeClient({
        request: vi.fn(async () => ({ screenshot: png.toString("base64") })),
      });
      const io = fakeIo();
      await runCommand(["browser", "screenshot", "--out", outPath], { client, io });
      expect(io.stdout.write).not.toHaveBeenCalled();
      expect(readFileSync(outPath)).toEqual(png);
      rmSync(dir, { recursive: true, force: true });
    });

    it("--json prints the raw response, not a reconstructed {screenshot} object", async () => {
      const png = Buffer.from([1, 2, 3]);
      // An extra field beyond `screenshot` proves this is the raw response
      // passed through, not `{screenshot: outcome.screenshot}` rebuilt here.
      const rawResponse = { screenshot: png.toString("base64"), takenAt: "2026-07-29T00:00:00Z" };
      const client = fakeClient({ request: vi.fn(async () => rawResponse) });
      const io = fakeIo();
      await runCommand(["browser", "screenshot", "--json"], { client, io });
      expect(JSON.parse(io.written.join(""))).toEqual(rawResponse);
    });

    it("--json --quiet suppresses stdout, matching --quiet's non-screenshot behavior", async () => {
      const png = Buffer.from([1, 2, 3]);
      const client = fakeClient({
        request: vi.fn(async () => ({ screenshot: png.toString("base64") })),
      });
      const io = fakeIo();
      // Asserting the exit code too, not just empty stdout — an empty
      // stdout is equally consistent with the command having failed before
      // it ever reached the print step (errors go to stderr, not stdout).
      const code = await runCommand(["browser", "screenshot", "--json", "--quiet"], {
        client,
        io,
      });
      expect(code).toBe(0);
      expect(io.written).toEqual([]);
    });
  });

  describe("browser download output (issue #381, 3.10)", () => {
    it("with no --out, prints the default text rendering (not a file write)", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({
          downloads: [{ filename: "report.csv", size: 5, path: "/tmp/x/report.csv" }],
        })),
      });
      const io = fakeIo();
      await runCommand(["browser", "download"], { client, io });
      expect(io.written.join("")).toContain("report.csv");
    });

    it("--out with no explicit --contents implicitly requests contents, then decodes+writes it", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-download-"));
      const outPath = path.join(dir, "report.csv");
      const contents = Buffer.from("a,b,c\n1,2,3");
      const requestSpy = vi.fn(async () => ({
        downloads: [
          {
            filename: "report.csv",
            size: contents.length,
            path: "/tmp/x/report.csv",
            contents: contents.toString("base64"),
          },
        ],
      }));
      const client = fakeClient({ request: requestSpy });
      const io = fakeIo();
      await runCommand(["browser", "download", "--out", outPath], { client, io });

      expect(requestSpy).toHaveBeenCalledWith(
        "browser.action",
        expect.objectContaining({ action: "download", contents: true }),
      );
      expect(io.stdout.write).not.toHaveBeenCalled();
      expect(readFileSync(outPath)).toEqual(contents);
      rmSync(dir, { recursive: true, force: true });
    });

    it("--out errors clearly when the response has no downloads at all", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ downloads: [] })) });
      const io = fakeIo();
      const code = await runCommand(["browser", "download", "--out", "/tmp/x.csv"], { client, io });
      expect(code).not.toBe(0);
      expect(io.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("no downloads available"),
      );
    });

    it("--out errors clearly when the response has no `contents` field (e.g. exceeded --max-bytes) rather than decoding undefined", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({
          downloads: [
            { filename: "big.bin", size: 999_999_999, path: "/tmp/x/big.bin", truncated: true },
          ],
        })),
      });
      const io = fakeIo();
      const code = await runCommand(["browser", "download", "--out", "/tmp/x.bin"], {
        client,
        io,
      });
      expect(code).not.toBe(0);
      expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("no 'contents' field"));
    });
  });
});

describe("runCommand", () => {
  describe("session commands", () => {
    describe("MULLION_SESSION_ID fallback on an auth-disabled host (issue #1457)", () => {
      it("browser click retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("browser.action");
              expect(body).toEqual({ action: "click", ref: "e1" });
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ action: "click", ref: "e1", sessionId: "42" });
            return { ok: true };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["browser", "click", "--ref", "e1"], { client, io });
        expect(calls).toBe(2);
      });

      it("browser click does not retry when --session was already given", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ ok: true })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["browser", "click", "--ref", "e1", "--session", "9"], { client, io });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("browser.action", {
          action: "click",
          ref: "e1",
          sessionId: "9",
        });
      });
    });
  });
});
