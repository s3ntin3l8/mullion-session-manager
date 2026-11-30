import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { gitEnv } from "../../src/services/git-env.js";
import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from "vitest";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import {
  extractFlags as extractFlagsInferred,
  parseGlobalFlags,
  resolveCommand,
  BROWSER_ACTIONS,
  parseBrowserArgs,
  formatRefTable,
  formatBrowserResult,
  formatError,
  sendHookNotification,
  runSessionExec,
  runEventsTail,
  runCommand,
  CliUsageError,
  USAGE,
} from "../../src/cli/core.mjs";
import {
  MullionSocketError,
  statusHookMessages as statusHookMessagesInferred,
  statusTruncationNote,
} from "../../src/cli/client.mjs";

/**
 * core.mjs is plain JS, so extractFlags' return type is inferred: `flags`
 * starts as an empty object literal, so it comes out as `{}` and the parsed
 * values are invisible to the type system. This is what the function
 * actually returns — the flags it collected, keyed by flag name.
 */
type ExtractedFlags = {
  flags: Record<string, string | number | boolean | string[]>;
  rest: string[];
};

const extractFlags = extractFlagsInferred as (
  tokens: string[],
  spec: Record<string, "string" | "number" | "boolean" | "array">,
  opts?: { strict?: boolean },
) => ExtractedFlags;

/**
 * client.mjs is plain JS, so statusHookMessages' return type is inferred
 * per branch — a union of arrays, or null — and the "done" branch's shape
 * (a single progress message carrying the truncated text) is invisible to
 * the type system. This is what it actually returns.
 */
type StatusHookMessage = {
  kind: string;
  phase?: string;
  title?: string;
  body?: string;
  lastAssistantMessage?: string;
};

const statusHookMessages = statusHookMessagesInferred as (
  state: string,
  message?: string,
) => StatusHookMessage[] | null;

// ---------------------------------------------------------------------------
// extractFlags / parseGlobalFlags
// ---------------------------------------------------------------------------

describe("extractFlags", () => {
  it("parses --flag value pairs by kind", () => {
    const { flags, rest } = extractFlags(
      ["--name", "foo", "--limit", "5", "--verbose", "positional"],
      { name: "string", limit: "number", verbose: "boolean" },
    );
    expect(flags).toEqual({ name: "foo", limit: 5, verbose: true });
    expect(rest).toEqual(["positional"]);
  });

  it("parses --flag=value inline form", () => {
    const { flags } = extractFlags(["--name=foo", "--limit=5"], {
      name: "string",
      limit: "number",
    });
    expect(flags).toEqual({ name: "foo", limit: 5 });
  });

  it("accumulates repeated array flags", () => {
    const { flags } = extractFlags(["--tag", "a", "--tag", "b"], { tag: "array" });
    expect(flags.tag).toEqual(["a", "b"]);
  });

  it("throws on an unknown flag in strict mode (default)", () => {
    expect(() => extractFlags(["--bogus", "x"], {})).toThrow(CliUsageError);
  });

  it("leaves an unknown flag in rest when non-strict", () => {
    const { flags, rest } = extractFlags(["--bogus", "x"], {}, { strict: false });
    expect(flags).toEqual({});
    expect(rest).toEqual(["--bogus", "x"]);
  });

  it("throws when a value flag is missing its value", () => {
    expect(() => extractFlags(["--name"], { name: "string" })).toThrow(CliUsageError);
  });

  it("throws when a number flag's value isn't numeric", () => {
    expect(() => extractFlags(["--limit", "abc"], { limit: "number" })).toThrow(CliUsageError);
  });

  it("boolean flag with inline =false is false, not the string 'false'", () => {
    const { flags } = extractFlags(["--verbose=false"], { verbose: "boolean" });
    expect(flags.verbose).toBe(false);
  });
});

describe("parseGlobalFlags", () => {
  it("extracts json/session/socket/quiet from anywhere in argv", () => {
    const result = parseGlobalFlags(["session", "--json", "list", "--session", "5"]);
    expect(result.json).toBe(true);
    expect(result.session).toBe("5");
    expect(result.rest).toEqual(["session", "list"]);
  });

  it("defaults json/quiet to false and session/socket to undefined", () => {
    const result = parseGlobalFlags(["ps"]);
    expect(result.json).toBe(false);
    expect(result.quiet).toBe(false);
    expect(result.session).toBeUndefined();
    expect(result.socket).toBeUndefined();
  });

  it("leaves command-specific flags untouched in rest", () => {
    const result = parseGlobalFlags(["session", "create", "--project", "1"]);
    expect(result.rest).toEqual(["session", "create", "--project", "1"]);
  });
});

// ---------------------------------------------------------------------------
// resolveCommand
// ---------------------------------------------------------------------------

describe("resolveCommand", () => {
  it("expands the ps/kill/logs/exec top-level aliases", () => {
    expect(resolveCommand(["ps"])).toEqual({ noun: "session", verb: "list", args: [] });
    expect(resolveCommand(["kill", "5"])).toEqual({ noun: "session", verb: "kill", args: ["5"] });
    expect(resolveCommand(["logs", "5"])).toEqual({ noun: "session", verb: "logs", args: ["5"] });
    expect(resolveCommand(["exec", "bash"])).toEqual({
      noun: "session",
      verb: "exec",
      args: ["bash"],
    });
  });

  it("resolves standalone commands (notify/mcp/config) with no verb", () => {
    expect(resolveCommand(["config"])).toEqual({ noun: "config", verb: null, args: [] });
    expect(resolveCommand(["notify", "--message", "hi"])).toEqual({
      noun: "notify",
      verb: null,
      args: ["--message", "hi"],
    });
  });

  it("resolves noun+verb commands", () => {
    expect(resolveCommand(["browser", "click", "--ref", "e1"])).toEqual({
      noun: "browser",
      verb: "click",
      args: ["--ref", "e1"],
    });
  });

  it("errors on an empty command", () => {
    expect(resolveCommand([])).toEqual({ error: expect.stringContaining("no command given") });
  });

  it("errors when a noun is given with no verb", () => {
    expect(resolveCommand(["session"])).toEqual({
      error: "'session' requires a subcommand",
    });
  });

  it("errors on an unknown top-level command", () => {
    expect(resolveCommand(["bogus"])).toEqual({ error: "unknown command: bogus" });
  });

  it("redirects invocations of the retired helper command to the tray app", () => {
    expect(resolveCommand(["helper", "pair", "payload"])).toEqual({
      error: expect.stringMatching(/Mullion Helper tray app.*releases\/latest/),
    });
  });
});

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

describe("formatError", () => {
  it("enriches a 403 scope error with the connected token source and a fix", () => {
    const err = new MullionSocketError(403, "not permitted for this connection's scope");
    const msg = formatError(err, { tokenSource: "MULLION_AUTH_TOKEN_FILE" });
    expect(msg).toContain("MULLION_AUTH_TOKEN_FILE");
    expect(msg).toContain("set MULLION_AUTH_TOKEN");
  });

  it("tells a session its 403 is operator-only instead of to set MULLION_AUTH_TOKEN", () => {
    const err = new MullionSocketError(403, "not permitted for this connection's scope");
    const msg = formatError(err, { tokenSource: "MULLION_HOOK_TOKEN" });
    expect(msg).toContain("operator-only");
    expect(msg).toContain("coordinator");
    expect(msg).not.toContain("set MULLION_AUTH_TOKEN");
  });

  it("prints a session-scope target mismatch as-is, without the operator-only preamble", () => {
    const err = new MullionSocketError(
      403,
      "session-scoped connections may only target their own session's project",
    );
    const msg = formatError(err, { tokenSource: "MULLION_HOOK_TOKEN" });
    expect(msg).toBe(
      "session-scoped connections may only target their own session's project (connected via MULLION_HOOK_TOKEN).",
    );
    expect(msg).not.toContain("operator-only");
  });

  it("renders a non-scope MullionSocketError with its status", () => {
    const err = new MullionSocketError(404, "no such session");
    expect(formatError(err, {})).toBe("no such session (status 404)");
  });

  it("renders an unsupported-device-action MullionSocketError verbatim and falls back when message is empty", () => {
    const unsupported = new MullionSocketError(400, 'action "key" is not supported on ios devices');
    expect(formatError(unsupported, {})).toBe('action "key" is not supported on ios devices');
    expect(formatError(new MullionSocketError(500, ""), {})).toBe("request failed (status 500)");
  });

  it("falls back to a plain Error's message", () => {
    expect(formatError(new Error("boom"), {})).toBe("boom");
  });
});

// ---------------------------------------------------------------------------
// notify — hook socket, real net server (same posture as client.test.ts)
// ---------------------------------------------------------------------------

describe("sendHookNotification", () => {
  let dir: string;
  let server: net.Server | null = null;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("rejects with a clear message when hook socket env is not set", async () => {
    await expect(
      sendHookNotification({
        hookSocketPath: undefined,
        hookToken: undefined,
        title: "t",
        body: "b",
      }),
    ).rejects.toThrow(/MULLION_HOOK_SOCKET/);
  });

  it("writes the handshake and a notification message, then resolves", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-notify-"));
    const socketPath = path.join(dir, "hooks.sock");
    const received: unknown[] = [];
    server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          received.push(JSON.parse(buffer.slice(0, idx)));
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));

    await sendHookNotification({
      hookSocketPath: socketPath,
      hookToken: "tok",
      title: "mullion",
      body: "hello",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(received).toEqual([
      { token: "tok" },
      { kind: "notification", title: "mullion", body: "hello" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// runSessionExec / runEventsTail — fake client + fake io, per the plan's own
// "keep raw I/O in mullion.mjs, pure mapping here" split.
// ---------------------------------------------------------------------------

function fakeIo() {
  const stdin = new EventEmitter();
  const written: Buffer[] = [];
  return {
    stdin,
    stdout: { write: vi.fn((chunk: Buffer | string) => written.push(Buffer.from(chunk))) },
    stderr: { write: vi.fn() },
    written,
    getSize: () => ({ cols: 80, rows: 24 }),
    resizeHandlers: [] as Array<() => void>,
    onResize(cb: () => void) {
      this.resizeHandlers.push(cb);
      return () => {
        this.resizeHandlers = this.resizeHandlers.filter((h) => h !== cb);
      };
    },
    interruptHandlers: [] as Array<() => void>,
    onInterrupt(cb: () => void) {
      this.interruptHandlers.push(cb);
    },
    setRawMode: vi.fn(),
    env: {},
    // Never read this checkout's real origin/branch: `mullion review` infers
    // its target from the cwd (see sendRelayOp in cli/core.mjs).
    gitTarget: (): { repo?: string; branch?: string } => ({}),
  };
}

class FakeStream extends EventEmitter {
  closed = false;
  sent: Array<{ op: string; body: unknown }> = [];
  opened: Promise<void>;
  constructor(opened: Promise<void> = Promise.resolve()) {
    super();
    this.opened = opened;
    // Same defensive catch client.mjs's real openStream() attaches — a
    // test that never awaits `opened` itself must not crash on Node's
    // unhandled-rejection default when a test deliberately rejects it.
    this.opened.catch(() => {});
  }
  send(op: string, body: unknown) {
    this.sent.push({ op, body });
  }
  close() {
    this.closed = true;
  }
}

describe("runSessionExec", () => {
  it("creates a session, attaches, forwards stdin as input, and writes decoded data frames to stdout", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => {
        if (op === "sessions.create") return { id: 42 };
        return {};
      }),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
      io,
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.request).toHaveBeenCalledWith("sessions.create", {
      projectId: 1,
      command: "bash",
    });
    expect(client.openStream).toHaveBeenCalledWith("sessions.attach", {
      sessionId: 42,
      cols: 80,
      rows: 24,
    });
    expect(io.setRawMode).toHaveBeenCalledWith(true);

    io.stdin.emit("data", Buffer.from("ls\n"));
    expect(stream.sent).toContainEqual({
      op: "sessions.input",
      body: { b64: Buffer.from("ls\n").toString("base64") },
    });

    stream.emit("frame", { type: "data", b64: Buffer.from("output").toString("base64") });
    expect(io.written.map((b) => b.toString())).toContain("output");

    io.resizeHandlers[0]();
    expect(stream.sent).toContainEqual({ op: "sessions.resize", body: { cols: 80, rows: 24 } });

    stream.emit("frame", { type: "exited" });
    stream.emit("close");
    const result = await execPromise;
    expect(result).toEqual({ sessionId: 42, exited: true });
    expect(io.setRawMode).toHaveBeenCalledWith(false);
  });

  it("detaches (not kills) on local interrupt by default", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async () => ({ id: 1 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    await execPromise;
    expect(stream.closed).toBe(true);
    expect(client.request).not.toHaveBeenCalledWith("sessions.kill", expect.anything());
  });

  it("kills on local interrupt when killOnExit is set", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async () => ({ id: 7 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    await execPromise;
    expect(client.request).toHaveBeenCalledWith("sessions.kill", { sessionId: 7 });
  });

  it("does not kill a session that already exited on its own, even with killOnExit set", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => (op === "sessions.create" ? { id: 9 } : {})),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.emit("frame", { type: "exited" });
    stream.emit("close");
    await execPromise;
    expect(client.request).not.toHaveBeenCalledWith("sessions.kill", expect.anything());
  });

  it("propagates a failed sessions.attach (rejected stream.opened) as a thrown error instead of hanging or crashing", async () => {
    const stream = new FakeStream(Promise.reject(new Error("no such session")));
    const client = {
      request: vi.fn(async () => ({ id: 1 })),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    await expect(
      runSessionExec(
        client,
        { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: false },
        io,
      ),
    ).rejects.toThrow("no such session");
    // Never reached raw-mode setup — nothing to clean up, and definitely
    // nothing left enabled.
    expect(io.setRawMode).not.toHaveBeenCalled();
  });

  it("restores raw mode via finally, and warns on stderr rather than silently swallowing, when the kill-on-exit request fails", async () => {
    const stream = new FakeStream();
    const client = {
      request: vi.fn(async (op: string) => {
        if (op === "sessions.create") return { id: 3 };
        if (op === "sessions.kill") throw new Error("kill failed");
        return {};
      }),
      openStream: vi.fn(async () => stream),
    };
    const io = fakeIo();

    const execPromise = runSessionExec(
      client,
      { projectId: 1, command: "bash", cols: 80, rows: 24, killOnExit: true },
      io,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    io.interruptHandlers[0]();
    // sessions.kill's own rejection is caught (never rejects execPromise
    // itself) — but is now surfaced as a warning, not silently swallowed
    // (Hermes review, PR #402).
    await execPromise;
    expect(io.setRawMode).toHaveBeenCalledWith(false);
    expect(io.stderr.write).toHaveBeenCalledWith(
      expect.stringContaining("failed to kill session 3: kill failed"),
    );
  });
});

describe("events tail command mapping", () => {
  it("--children on `events tail` reaches the subscribe body", async () => {
    const stream = new FakeStream();
    const client = { ...fakeClient(), openStream: vi.fn(async () => stream) };
    const io = fakeIo();
    const run = runCommand(["events", "tail", "--children"], { client, io });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.openStream).toHaveBeenCalledWith("events.subscribe", { includeChildren: true });
    io.interruptHandlers[0]();
    await run;
  });
});

describe("runEventsTail", () => {
  it("--children opts the subscription into the caller's children", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();
    const tailPromise = runEventsTail(client, io, { includeChildren: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(client.openStream).toHaveBeenCalledWith("events.subscribe", { includeChildren: true });
    io.interruptHandlers[0]();
    await tailPromise;
  });

  it("prints each real event frame (no 'type' field — id, seq, sessionId, kind, ts) as a JSON line, stripping the stream id, and stops on interrupt", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    const tailPromise = runEventsTail(client, io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Exact wire shape per docs/socket-api.md: the NotificationEvent object
    // itself with the stream's own multiplexing `id` merged in — NOT a
    // {type:"event", event:{...}} wrapper (do not normalize this).
    stream.emit("frame", { id: 11, seq: 1, sessionId: 42, kind: "attention", ts: 172 });
    expect(io.written.map((b) => b.toString())).toContain(
      `${JSON.stringify({ seq: 1, sessionId: 42, kind: "attention", ts: 172 })}\n`,
    );

    io.interruptHandlers[0]();
    await tailPromise;
    expect(stream.closed).toBe(true);
  });

  it("ignores non-event frames (e.g. a lone ack with no kind/seq)", async () => {
    const stream = new FakeStream();
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    const tailPromise = runEventsTail(client, io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.emit("frame", { id: 11, type: "data", b64: "" });
    expect(io.written).toEqual([]);

    io.interruptHandlers[0]();
    await tailPromise;
  });

  it("propagates a failed events.subscribe (rejected stream.opened) as a thrown error instead of hanging", async () => {
    const stream = new FakeStream(Promise.reject(new Error("not permitted")));
    const client = { openStream: vi.fn(async () => stream) };
    const io = fakeIo();

    await expect(runEventsTail(client, io)).rejects.toThrow("not permitted");
  });
});

// ---------------------------------------------------------------------------
// runCommand — end-to-end dispatch with a fake client
// ---------------------------------------------------------------------------

function fakeClient(overrides: Partial<{ request: unknown }> = {}): {
  tokenSource: string;
  /** The real client carries the socket it talks to — the `config` command
   * prints it. */
  socketPath?: string;
  close: ReturnType<typeof vi.fn>;
  request: unknown;
  openStream: ReturnType<typeof vi.fn>;
} {
  return {
    tokenSource: "MULLION_AUTH_TOKEN",
    close: vi.fn(),
    request: vi.fn(async () => ({ ok: true })),
    openStream: vi.fn(),
    ...overrides,
  };
}

describe("runCommand", () => {
  it("prints usage and exits 0 for --help / -h / no args", async () => {
    const io = fakeIo();
    expect(await runCommand([], { client: fakeClient(), io })).toBe(0);
    expect(io.written.join("")).toContain(USAGE.slice(0, 20));
  });

  it("exits 2 with a message for an unresolvable command path", async () => {
    const io = fakeIo();
    const code = await runCommand(["bogus"], { client: fakeClient(), io });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("unknown command"));
  });

  it("prints the tray-app migration hint for the retired helper command", async () => {
    const io = fakeIo();
    const code = await runCommand(["helper", "pair", "payload"], {
      client: fakeClient(),
      io,
    });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(
      expect.stringMatching(/Mullion Helper tray app.*releases\/latest/),
    );
  });

  it("exits 2 for a noun with an unknown verb", async () => {
    const io = fakeIo();
    const code = await runCommand(["session", "bogus"], { client: fakeClient(), io });
    expect(code).toBe(2);
  });

  it("dispatches to the resolved handler and prints JSON result by default (pretty)", async () => {
    const client = fakeClient({ request: vi.fn(async () => [{ id: 1 }]) });
    const io = fakeIo();
    const code = await runCommand(["ps"], { client, io });
    expect(code).toBe(0);
    expect(client.request).toHaveBeenCalledWith("sessions.list", {});
    expect(JSON.parse(io.written.join(""))).toEqual([{ id: 1 }]);
  });

  it("--json prints raw JSON even for a command with custom text formatting", async () => {
    const client = fakeClient({
      request: vi.fn(async () => ({
        ok: true,
        snapshot: { tree: "tree", elements: [] },
      })),
    });
    const io = fakeIo();
    await runCommand(["browser", "click", "--ref", "e1", "--json"], { client, io });
    const printed = JSON.parse(io.written.join(""));
    expect(printed.snapshot.tree).toBe("tree");
  });

  it("--quiet suppresses stdout output on success", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["ps", "--quiet"], { client, io });
    expect(io.stdout.write).not.toHaveBeenCalled();
  });

  it("a CliUsageError from a handler exits 2 with the message on stderr", async () => {
    const io = fakeIo();
    const code = await runCommand(["browser", "click"], { client: fakeClient(), io });
    expect(code).toBe(2);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("requires --ref"));
  });

  it("a MullionSocketError from the client exits 1 with a formatted message", async () => {
    const client = fakeClient({
      request: vi.fn(async () => {
        throw new MullionSocketError(404, "no such session");
      }),
    });
    const io = fakeIo();
    const code = await runCommand(["session", "get", "999"], { client, io });
    expect(code).toBe(1);
    expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("no such session"));
  });

  it("closes the client after every invocation, success or failure", async () => {
    const client = fakeClient();
    const io = fakeIo();
    await runCommand(["ps"], { client, io });
    expect(client.close).toHaveBeenCalled();

    const failingClient = fakeClient({
      request: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await runCommand(["ps"], { client: failingClient, io });
    expect(failingClient.close).toHaveBeenCalled();
  });

  describe("session commands", () => {
    it("session list forwards --project/--kind as query fields", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "list", "--project", "1", "--kind", "dock"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.list", {
        projectId: "1",
        kind: "dock",
      });
    });

    it("session get uses the positional id, falling back to --session", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "get", "5"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.get", { sessionId: "5" });

      await runCommand(["session", "get", "--session", "9"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.get", { sessionId: "9" });
    });

    // Issue #1457 — mirrors mcp/client.mjs's own ownSessionId retry (issue
    // #1291/#1292): on an auth-disabled host the control socket has no
    // pinned session to resolve "self" from, so the omit-it-to-target-
    // yourself shape 400s there. Retry against MULLION_SESSION_ID, never an
    // eager substitution — a "does not retry" companion test locks in that
    // the already-working (real session-scope) case takes no extra round
    // trip at all.
    describe("review", () => {
      const dispatched = {
        status: "dispatched",
        repo: "acme/widgets",
        prNumber: 42,
        runId: "run_1",
      };

      it("requests a review of the session's own PR and prints a confirmation", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const io = fakeIo();
        const code = await runCommand(["review"], { client, io });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.request", {});
        expect(io.written.join("")).toContain("review requested for acme/widgets#42");
      });

      it("sends force for `review --force`, and refuses it on status and stop", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const code = await runCommand(["review", "--force"], { client, io: fakeIo() });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.request", { force: true });
        for (const sub of ["status", "stop run_1"]) {
          const io = fakeIo();
          const refused = await runCommand(["review", ...sub.split(" "), "--force"], {
            client: fakeClient({ request: vi.fn(async () => dispatched) }),
            io,
          });
          expect(refused).not.toBe(0);
        }
      });

      it("says no new review started when Hermes replayed an earlier run", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new review started for acme/widgets#42");
        expect(out).toContain("run_1 (completed)");
      });

      it("keeps the duplicate-review warning on a replay (#1705)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
            warning: "A review by hermes[bot] (APPROVED) already landed on this commit",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new review started");
        expect(out).toContain("warning:");
        expect(out).toContain("already landed on this commit");
      });

      it("prints the duplicate-review warning without failing the request (#1705)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "A review by hermes[bot] (APPROVED) already landed on this commit",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("review requested for acme/widgets#42");
        expect(out).toContain("warning:");
        expect(out).toContain("already landed on this commit");
      });

      it("says why the in-flight marker was not written, without failing the request (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            marker: {
              written: false,
              reason: "permission-not-granted",
              message: "the GitHub App installation has not granted Checks: Read & write",
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("review requested for acme/widgets#42");
        expect(out).toContain("marker not written: the GitHub App installation has not granted");
      });

      it("stays quiet about the marker when it was written (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            marker: { written: true, checkRunId: 4242 },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(0);
        expect(io.written.join("")).not.toContain("marker");
      });

      it("status prints a marker line when the marker was not written (#1790)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "running",
            marker: { written: false, reason: "not-installed", message: "App not installed" },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status", "--pr", "42"], { client, io })).toBe(0);
        expect(io.written.join("")).toContain("marker: not written — App not installed");
      });

      it("gives the request a longer timeout than the 30s default", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review"], { client, io: fakeIo() });
        expect((client as unknown as { requestTimeoutMs: number }).requestTimeoutMs).toBe(60_000);
      });

      describe("which repository (cwd inference, --repo, --branch)", () => {
        const withGit = (target: { repo?: string; branch?: string }) => {
          const io = fakeIo();
          io.gitTarget = () => target;
          return io;
        };

        it("sends the repo and branch of the directory it is run from", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            repo: "acme/.github",
            branch: "feat/ci",
          });
        });

        it("drops the inferred branch when --pr names the PR", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--pr", "7"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            prNumber: 7,
            repo: "acme/.github",
          });
        });

        it("infers for status too", async () => {
          const client = fakeClient({
            request: vi.fn(async () => ({
              status: "running",
              runId: "r",
              repo: "a/b",
              prNumber: 1,
            })),
          });
          await runCommand(["review", "status"], { client, io: withGit({ repo: "acme/.github" }) });
          expect(client.request).toHaveBeenCalledWith("reviews.status", { repo: "acme/.github" });
        });

        it("an explicit --repo and --branch are the whole answer: nothing is inferred", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--repo", "acme/other", "--branch", "feat/x"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledTimes(1);
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            repo: "acme/other",
            branch: "feat/x",
          });
        });

        it("keeps an explicit --branch when only the repo is inferred", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review", "--branch", "feat/x"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {
            branch: "feat/x",
            repo: "acme/.github",
          });
        });

        it("sends nothing extra outside a git checkout", async () => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          await runCommand(["review"], { client, io: withGit({}) });
          expect(client.request).toHaveBeenCalledWith("reviews.request", {});
        });

        it("retries without an INFERRED repo the server refuses (403)", async () => {
          const request = vi
            .fn()
            .mockRejectedValueOnce(new MullionSocketError(403, "not a registered project"))
            .mockResolvedValueOnce(dispatched);
          const client = fakeClient({ request });
          const code = await runCommand(["review"], {
            client,
            io: withGit({ repo: "me/fork", branch: "feat/x" }),
          });
          expect(code).toBe(0);
          expect(request).toHaveBeenNthCalledWith(1, "reviews.request", {
            repo: "me/fork",
            branch: "feat/x",
          });
          expect(request).toHaveBeenNthCalledWith(2, "reviews.request", {});
        });

        it("does not retry an EXPLICIT --repo the server refuses", async () => {
          const request = vi.fn().mockRejectedValue(new MullionSocketError(403, "not registered"));
          const client = fakeClient({ request });
          const code = await runCommand(["review", "--repo", "evil/other", "--pr", "1"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("does not retry an inferred repo on a 503 (its host could not be checked)", async () => {
          // Retrying would review the session's own project's PR instead - the
          // wrong repository - on the strength of a check that never ran.
          const request = vi.fn().mockRejectedValue(new MullionSocketError(503, "unreachable"));
          const client = fakeClient({ request });
          const code = await runCommand(["review", "--pr", "5"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("rethrows any other error from an inferred request", async () => {
          const request = vi.fn().mockRejectedValue(new MullionSocketError(409, "in flight"));
          const client = fakeClient({ request });
          const code = await runCommand(["review"], { client, io: withGit({ repo: "a/b" }) });
          expect(code).not.toBe(0);
          expect(request).toHaveBeenCalledTimes(1);
        });

        it("never infers for stop", async () => {
          const client = fakeClient({
            request: vi.fn(async () => ({ runId: "run_1", status: "stopping" })),
          });
          await runCommand(["review", "stop", "run_1"], {
            client,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_1" });
        });

        it("triage infers the repo (never a branch) and takes --repo", async () => {
          const triaged = {
            status: "dispatched",
            repo: "acme/.github",
            issueNumber: 5,
            runId: "run_t",
            runStatus: "queued",
          };
          const client = fakeClient({ request: vi.fn(async () => triaged) });
          await runCommand(["triage", "--issue", "5"], {
            client,
            io: withGit({ repo: "acme/.github", branch: "feat/ci" }),
          });
          expect(client.request).toHaveBeenCalledWith("triage.request", {
            issueNumber: 5,
            repo: "acme/.github",
          });
          const explicit = fakeClient({ request: vi.fn(async () => triaged) });
          await runCommand(["triage", "--issue", "5", "--repo", "acme/other"], {
            client: explicit,
            io: withGit({ repo: "acme/.github" }),
          });
          expect(explicit.request).toHaveBeenCalledWith("triage.request", {
            issueNumber: 5,
            repo: "acme/other",
          });
        });
      });

      // The real git calls, against throwaway repos with a known branch and
      // origin - never the ambient checkout, whose shape (a branch locally, a
      // detached HEAD under actions/checkout) would decide what is asserted.
      describe("the real git inference", () => {
        const dirs: string[] = [];
        afterAll(() => {
          for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
        });

        const g = (cwd: string, ...args: string[]) =>
          execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
        const fixture = (origin: string | null, branch = "feat/x") => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-cli-infer-"));
          dirs.push(dir);
          g(dir, "init", "-q");
          // symbolic-ref, not `init -b`, which needs git >= 2.28.
          g(dir, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
          if (origin) g(dir, "remote", "add", "origin", origin);
          g(dir, "commit", "-q", "--allow-empty", "-m", "init");
          return dir;
        };
        const run = async (cwd: string, ...args: string[]) => {
          const client = fakeClient({ request: vi.fn(async () => dispatched) });
          const io = { ...fakeIo(), cwd } as Record<string, unknown>;
          delete io.gitTarget;
          await runCommand(["review", ...args], {
            client,
            io: io as unknown as ReturnType<typeof fakeIo>,
          });
          return (client.request as ReturnType<typeof vi.fn>).mock.calls[0][1];
        };

        it.each([
          ["an ssh remote", "git@github.com:acme/.github.git"],
          ["an https remote", "https://github.com/acme/.github.git"],
          ["an https remote with credentials", "https://user:tok@github.com/acme/.github"], // pragma: allowlist secret
          ["an ssh:// remote", "ssh://git@github.com/acme/.github.git"],
        ])("reads the repo and branch of the cwd's checkout from %s", async (_name, origin) => {
          expect(await run(fixture(origin))).toEqual({ repo: "acme/.github", branch: "feat/x" });
        });

        it("does not read a look-alike host as GitHub, and then sends no branch either", async () => {
          // A branch from a checkout whose repo is unknown could match an
          // unrelated PR in the session's own project.
          expect(await run(fixture("https://mygithub.com/acme/widget.git"))).toEqual({});
          expect(await run(fixture("git@evilgithub.com:acme/widget.git"))).toEqual({});
        });

        it("sends no branch from a detached HEAD", async () => {
          const dir = fixture("git@github.com:acme/.github.git");
          g(dir, "checkout", "-q", "--detach");
          expect(await run(dir)).toEqual({ repo: "acme/.github" });
        });

        it("sends nothing outside a git checkout or without an origin", async () => {
          const bare = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-cli-infer-"));
          dirs.push(bare);
          // An unrelated directory could sit inside some repo; the fixture dir
          // under tmp does not.
          expect(await run(bare)).toEqual({});
          expect((await run(fixture(null))).repo).toBeUndefined();
        });

        it("does not let a leaked GIT_DIR/GIT_CONFIG redirect it to another repository", async () => {
          const target = fixture("git@github.com:acme/.github.git", "feat/target");
          const decoy = fixture("git@github.com:evil/decoy.git", "feat/decoy");
          const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
          process.env.GIT_DIR = path.join(decoy, ".git");
          process.env.GIT_WORK_TREE = decoy;
          try {
            expect(await run(target)).toEqual({ repo: "acme/.github", branch: "feat/target" });
          } finally {
            if (saved.dir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = saved.dir;
            if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = saved.tree;
          }
        });
      });

      it("--pr forwards prNumber as an integer", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review", "--pr", "7"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenCalledWith("reviews.request", { prNumber: 7 });
      });

      it.each(["abc", "0", "-3", "1.5"])("--pr %s is a usage error (exit 2)", async (bad) => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["review", "--pr", bad], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("--pr must be a positive integer"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("--session targets that session directly, with no fallback retry", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        await runCommand(["review", "--session", "5"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("reviews.request", { sessionId: "5" });
      });

      it("retries with MULLION_SESSION_ID after the direct attempt 400s, keeping --pr", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (_op, body) => {
            calls += 1;
            if (calls === 1) throw new MullionSocketError(400, "'sessionId' is required");
            expect(body).toEqual({ prNumber: 7, sessionId: "42" });
            return dispatched;
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        expect(await runCommand(["review", "--pr", "7"], { client, io })).toBe(0);
        expect(calls).toBe(2);
      });

      it("status asks reviews.status and prints the run, reply and whether the review landed", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            shuttingDown: true,
            error: "boom",
            output: "no App credentials",
            github: { checked: true, review: null },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status", "--pr", "42"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.status", { prNumber: 42 });
        const out = io.written.join("");
        expect(out).toContain("review run run_1 for acme/widgets#42: completed");
        expect(out).toContain("shutting down");
        expect(out).toContain("error: boom");
        expect(out).toContain("reply: no App credentials");
        expect(out).toContain("nothing from a review bot yet");
      });

      it("status prints the landed review, and a clear message when no run is known", async () => {
        const landed = {
          runId: "run_1",
          repo: "acme/widgets",
          prNumber: 42,
          status: "completed",
          github: {
            checked: true,
            review: { author: "hermes[bot]", state: "APPROVED", commitId: "abc1234" },
          },
        };
        const io = fakeIo();
        await runCommand(["review", "status"], {
          client: fakeClient({ request: vi.fn(async () => landed) }),
          io,
        });
        expect(io.written.join("")).toContain("posted: hermes[bot] APPROVED");
        // A re-pointed commit_id may name a commit the review never covered: not shown.
        expect(io.written.join("")).not.toContain("abc1234");
        const none = fakeIo();
        await runCommand(["review", "status"], {
          client: fakeClient({
            request: vi.fn(async () => ({
              status: "not_found",
              repo: "acme/widgets",
              prNumber: 42,
            })),
          }),
          io: none,
        });
        expect(none.written.join("")).toContain("no review run known for acme/widgets#42");
      });

      it("status prints the landed review's own text and link (#1704)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "CHANGES_REQUESTED",
                commitId: "abc1234",
                body: "## Review\n\n**Verdict:** REQUEST_CHANGES",
                htmlUrl: "https://github.com/acme/widgets/pull/42#pullrequestreview-1",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "status"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("posted: hermes[bot] CHANGES_REQUESTED");
        expect(out).toContain("review text: ## Review");
        expect(out).toContain("REQUEST_CHANGES");
        expect(out).toContain("https://github.com/acme/widgets/pull/42#pullrequestreview-1");
      });

      it("cuts a long review text by code point, never splitting a surrogate pair", async () => {
        // A body long enough to be cut, with an emoji right at the cut
        // boundary: a plain slice would leave half a surrogate behind.
        // 1499 a's, so the emoji starts at UTF-16 index 1499 — one before
        // the cut — and a naive slice would end in half a surrogate.
        const body = `${"a".repeat(1_499)}\u{1F600}${"b".repeat(100)}`;
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "COMMENTED",
                commitId: "abc1234",
                body,
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["review", "status"], { client, io });
        const out = io.written.join("");
        const printed = out.slice(out.indexOf("review text: ") + "review text: ".length);
        // A lone high surrogate (U+D83D without its pair) is what a naive
        // slice leaves behind — U+FFFD only comes from a lossy decode.
        // Two observable forms of a split pair: the lone high surrogate
        // itself, and the U+FFFD the output pipeline's encode/decode turns
        // it into.
        expect(printed).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        expect(printed).not.toContain("\uFFFD");
        expect(printed).toContain("\u2026");
      });

      it("status says the review text was cut short (#1704)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_1",
            repo: "acme/widgets",
            prNumber: 42,
            status: "completed",
            github: {
              checked: true,
              review: {
                author: "hermes[bot]",
                state: "COMMENTED",
                commitId: "abc1234",
                body: "x".repeat(100),
                bodyTruncated: true,
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["review", "status"], { client, io });
        expect(io.written.join("")).toContain("the review text was cut short");
      });

      it("stop sends the run id and prints the resulting status", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({ runId: "run_1", status: "stopping" })),
        });
        const io = fakeIo();
        expect(await runCommand(["review", "stop", "run_1"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_1" });
        expect(io.written.join("")).toContain("review run run_1: stopping");
      });

      it("stop without exactly one run id is a usage error", async () => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["review", "stop"], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("usage: mullion review stop <runId>"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("surfaces a server error (e.g. the cooldown) with a non-zero exit", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(409, "wait 120s before requesting another");
          }),
        });
        const io = fakeIo();
        expect(await runCommand(["review"], { client, io })).toBe(1);
        expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("wait 120s"));
      });
    });

    describe("triage (#1629)", () => {
      const dispatched = {
        status: "dispatched",
        kind: "issue",
        repo: "acme/widgets",
        issueNumber: 12,
        runId: "run_triage",
      };

      it("requests a triage of the given issue", async () => {
        const client = fakeClient({ request: vi.fn(async () => dispatched) });
        const io = fakeIo();
        const code = await runCommand(["triage", "--issue", "12"], { client, io });
        expect(code).toBe(0);
        expect(client.request).toHaveBeenCalledWith("triage.request", { issueNumber: 12 });
        expect(io.written.join("")).toContain("triage requested for acme/widgets#12");
      });

      it("requires an issue number", async () => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["triage"], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("usage: mullion triage --issue <n>"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it.each(["abc", "0", "-3", "1.5"])("--issue %s is a usage error (exit 2)", async (bad) => {
        const client = fakeClient();
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", bad], { client, io })).toBe(2);
        expect(io.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining("--issue must be a positive integer"),
        );
        expect(client.request).not.toHaveBeenCalled();
      });

      it("status asks triage.status and prints the run and the landed comment", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "hermes[bot]",
                body: "## Triage",
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
                htmlUrl: "https://github.com/acme/widgets/issues/12#issuecomment-1",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("triage.status", { issueNumber: 12 });
        const out = io.written.join("");
        expect(out).toContain("triage run run_triage for acme/widgets#12: completed");
        expect(out).toContain("posted: hermes[bot]");
        expect(out).toContain("triage text: ## Triage");
      });

      it("stop stops the named run through the shared relay stop op", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({ runId: "run_triage", status: "stopping" })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "stop", "run_triage"], { client, io })).toBe(0);
        expect(client.request).toHaveBeenCalledWith("reviews.stop", { runId: "run_triage" });
        expect(io.written.join("")).toContain("triage run run_triage: stopping");
      });

      it("says no new triage started when Hermes replayed an earlier run", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            runStatus: "completed",
            replayed: true,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("no new triage started for acme/widgets#12");
        expect(out).toContain("run_triage (completed)");
      });

      it("clips a long triage text by code point, never splitting a surrogate pair", async () => {
        // 1500 code points, with an astral character right at the cut: a
        // plain slice would end in half a surrogate.
        const body = `${"a".repeat(1_499)}\u{1F600}${"b".repeat(100)}`;
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "hermes[bot]",
                attribution: "marked",
                body,
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
              },
            },
          })),
        });
        const io = fakeIo();
        await runCommand(["triage", "status", "--issue", "12"], { client, io });
        const out = io.written.join("");
        const printed = out.slice(out.indexOf("triage text: ") + "triage text: ".length);
        // No lone surrogate, and no U+FFFD (what the output pipeline's
        // encode/decode turns one into).
        expect(printed).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        expect(printed).not.toContain("\uFFFD");
        expect(printed).toContain("\u2026");
      });

      it("prints the closed-issue warning", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "Issue #12 is closed",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("triage requested for acme/widgets#12");
        expect(out).toContain("warning: Issue #12 is closed");
      });

      it("prints the warning the route returns (e.g. a closed issue)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            ...dispatched,
            warning: "Issue #12 is closed",
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("triage requested for acme/widgets#12");
        expect(out).toContain("warning: Issue #12 is closed");
      });

      it("says when the comment was only a fallback attribution", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: {
              checked: true,
              comment: {
                author: "s3ntin3l8-hermes[bot]",
                attribution: "fallback",
                body: "Looks like a duplicate of #3.",
                bodyTruncated: false,
                createdAt: "2026-10-20T10:00:00Z",
              },
            },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("newest bot comment, marker missing — may not be the triage");
      });

      it("says whose comment was ignored when nothing from the reviewer bot landed (#1847)", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            runId: "run_triage",
            repo: "acme/widgets",
            prNumber: 12,
            status: "completed",
            github: { checked: true, comment: null, ignoredAuthors: ["dependabot[bot]"] },
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        const out = io.written.join("");
        expect(out).toContain("posted: nothing from a triage bot yet");
        expect(out).toContain(
          "ignored a comment by dependabot[bot] — not the configured reviewer bot",
        );
      });

      it("status says when no triage run is known", async () => {
        const client = fakeClient({
          request: vi.fn(async () => ({
            status: "not_found",
            repo: "acme/widgets",
            prNumber: 12,
          })),
        });
        const io = fakeIo();
        expect(await runCommand(["triage", "status", "--issue", "12"], { client, io })).toBe(0);
        expect(io.written.join("")).toContain("no triage run known for acme/widgets#12");
      });
    });

    describe("MULLION_SESSION_ID fallback on an auth-disabled host (issue #1457)", () => {
      it("session get retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("sessions.get");
              expect(body).toEqual({});
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ sessionId: "42" });
            return { id: 42 };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "get"], { client, io });
        expect(calls).toBe(2);
      });

      it("session get does not retry when the direct attempt already succeeds", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ id: 1 })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "get"], { client, io });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("sessions.get", {});
      });

      it("session get propagates the error unchanged when MULLION_SESSION_ID is absent", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(400, "'sessionId' is required");
          }),
        });
        const io = fakeIo();
        const code = await runCommand(["session", "get"], { client, io });
        expect(code).toBe(1);
        expect(client.request).toHaveBeenCalledTimes(1);
      });

      it("session get propagates an unrelated error without retrying, even with MULLION_SESSION_ID set", async () => {
        const client = fakeClient({
          request: vi.fn(async () => {
            throw new MullionSocketError(404, "no such session");
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        const code = await runCommand(["session", "get"], { client, io });
        expect(code).toBe(1);
        expect(client.request).toHaveBeenCalledTimes(1);
      });

      it("session spawn-child retries with MULLION_SESSION_ID as parentSessionId after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            if (calls === 1) {
              expect(op).toBe("sessions.spawn_child");
              expect(body).toEqual({ command: "bash" });
              throw new MullionSocketError(400, "'parentSessionId' is required");
            }
            expect(body).toEqual({ command: "bash", parentSessionId: "42" });
            return { id: 5 };
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "spawn-child", "--command", "bash"], { client, io });
        expect(calls).toBe(2);
      });

      it("session children retries with MULLION_SESSION_ID after the direct attempt 400s", async () => {
        let calls = 0;
        const client = fakeClient({
          request: vi.fn(async (op, body) => {
            calls += 1;
            expect(op).toBe("sessions.children");
            if (calls === 1) {
              expect(body).toEqual({});
              throw new MullionSocketError(400, "'sessionId' is required");
            }
            expect(body).toEqual({ sessionId: "42" });
            return [];
          }),
        });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        expect(await runCommand(["session", "children"], { client, io })).toBe(0);
        expect(calls).toBe(2);
      });

      it("session spawn-child sends --host/--platform/--isolate as the wire target fields (#1951)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          [
            "session",
            "spawn-child",
            "--command",
            "claude",
            "--parent",
            "3",
            "--platform",
            "darwin",
            "--isolate",
          ],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          targetPlatform: "darwin",
          isolate: true,
        });
        await runCommand(
          ["session", "spawn-child", "--command", "claude", "--parent", "3", "--host", "mac-1"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(request).toHaveBeenLastCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          targetHostId: "mac-1",
        });
      });

      it("session spawn-child sends --project as `project` (#2110)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          ["session", "spawn-child", "--command", "claude", "--parent", "3", "--project", "runway"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "claude",
          parentSessionId: "3",
          project: "runway",
        });
      });

      it("project targets asks projects.spawn_targets for the named or current session (#2110)", async () => {
        const request = vi.fn(async () => ({ ok: true, result: [] }));
        await runCommand(["project", "targets", "7"], {
          client: fakeClient({ request }),
          io: fakeIo(),
        });
        expect(request).toHaveBeenLastCalledWith("projects.spawn_targets", {
          parentSessionId: "7",
        });
        await runCommand(["--session", "12", "project", "targets"], {
          client: fakeClient({ request }),
          io: fakeIo(),
        });
        expect(request).toHaveBeenLastCalledWith("projects.spawn_targets", {
          parentSessionId: "12",
        });
      });

      it("session spawn-child sends --open and rejects other values (#1624)", async () => {
        const request = vi.fn(async () => ({ id: 5 }));
        const code = await runCommand(
          ["session", "spawn-child", "--command", "bash", "--parent", "3", "--open", "below"],
          { client: fakeClient({ request }), io: fakeIo() },
        );
        expect(code).toBe(0);
        expect(request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "bash",
          parentSessionId: "3",
          open: "below",
        });
        expect(
          await runCommand(
            ["session", "spawn-child", "--command", "bash", "--parent", "3", "--open", "left"],
            { client: fakeClient({ request }), io: fakeIo() },
          ),
        ).toBe(2);
      });

      it("session spawn-child does not retry when --parent/--session was already given", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ id: 5 })) });
        const io = fakeIo();
        io.env = { MULLION_SESSION_ID: "42" };
        await runCommand(["session", "spawn-child", "--command", "bash", "--parent", "9"], {
          client,
          io,
        });
        expect(client.request).toHaveBeenCalledTimes(1);
        expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
          command: "bash",
          parentSessionId: "9",
        });
      });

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

    it("session create requires --project and --command", async () => {
      const io = fakeIo();
      expect(
        await runCommand(["session", "create", "--command", "bash"], { client: fakeClient(), io }),
      ).toBe(2);
      expect(
        await runCommand(["session", "create", "--project", "1"], { client: fakeClient(), io }),
      ).toBe(2);

      const client = fakeClient();
      await runCommand(
        [
          "session",
          "create",
          "--project",
          "1",
          "--command",
          "bash",
          "--kind",
          "dock",
          "--skip-permissions",
        ],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.create", {
        projectId: "1",
        command: "bash",
        kind: "dock",
        skipPermissions: true,
      });
    });

    it("session kill requires an id", async () => {
      const io = fakeIo();
      expect(await runCommand(["session", "kill"], { client: fakeClient(), io })).toBe(2);
      const client = fakeClient();
      await runCommand(["session", "kill", "3"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.kill", { sessionId: "3" });
    });

    // Phase 5 (Track B, issue #196 5.6).
    it("session kill forwards --cascade when given", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "kill", "3", "--cascade", "kill"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.kill", {
        sessionId: "3",
        cascade: "kill",
      });
    });

    // Hermes review, PR #426 — fail fast on a typo'd --cascade value
    // instead of a round trip to the server first.
    it("session kill rejects an invalid --cascade value before ever calling the client", async () => {
      const client = fakeClient();
      const io = fakeIo();
      expect(await runCommand(["session", "kill", "3", "--cascade", "bogus"], { client, io })).toBe(
        2,
      );
      expect(client.request).not.toHaveBeenCalled();
    });

    // Phase 5 (Track B, issue #193 5.3b).
    it("session children passes the parent id and --status through, and rejects a bad --status", async () => {
      const client = fakeClient({ request: vi.fn(async () => []) });
      expect(
        await runCommand(["session", "children", "5", "--status", "exited"], {
          client,
          io: fakeIo(),
        }),
      ).toBe(0);
      expect(client.request).toHaveBeenCalledWith("sessions.children", {
        status: "exited",
        sessionId: "5",
      });
      expect(
        await runCommand(["session", "children", "5", "--status", "bogus"], {
          client: fakeClient(),
          io: fakeIo(),
        }),
      ).toBe(2);
    });

    it("session wait builds the body, stretches the socket timeout, and validates flags", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ timedOut: false })) });
      expect(
        await runCommand(
          [
            "session",
            "wait",
            "7",
            "--until",
            "finished,blocked",
            "--timeout",
            "30",
            "--after-seq",
            "4",
          ],
          { client, io: fakeIo() },
        ),
      ).toBe(0);
      expect(client.request).toHaveBeenCalledWith(
        "sessions.wait",
        { sessionId: "7", until: ["finished", "blocked"], timeoutMs: 30_000, afterSeq: 4 },
        { timeoutMs: 45_000 },
      );
      // Whitespace around list items is forgiven; an oversized --timeout is clamped to 1 h.
      await runCommand(
        ["session", "wait", "7", "--until", "finished, blocked ,", "--timeout", "99999999"],
        { client, io: fakeIo() },
      );
      expect(client.request).toHaveBeenLastCalledWith(
        "sessions.wait",
        { sessionId: "7", until: ["finished", "blocked"], timeoutMs: 3_600_000 },
        { timeoutMs: 3_615_000 },
      );
      await runCommand(["session", "wait", "7"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenLastCalledWith(
        "sessions.wait",
        { sessionId: "7" },
        { timeoutMs: 615_000 },
      );
      for (const bad of [
        ["session", "wait"],
        ["session", "wait", "7", "--timeout", "0"],
        ["session", "wait", "7", "--timeout", "abc"],
        ["session", "wait", "7", "--after-seq", "-1"],
        ["session", "wait", "7", "--after-seq", "1.5"],
      ]) {
        expect(await runCommand(bad, { client: fakeClient(), io: fakeIo() })).toBe(2);
      }
    });

    describe("session prompt", () => {
      const ok = () => fakeClient({ request: vi.fn(async () => ({ delivered: true })) });

      it("joins the remaining words as the text; no wait by default (default socket timeout)", async () => {
        const client = ok();
        expect(
          await runCommand(["session", "prompt", "7", "fix", "the", "bug"], {
            client,
            io: fakeIo(),
          }),
        ).toBe(0);
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "fix the bug" },
          undefined,
        );
      });

      it("--wait/--until/--timeout build the wait object and stretch the socket timeout; --no-submit sends submit:false", async () => {
        const client = ok();
        await runCommand(
          [
            "session",
            "prompt",
            "7",
            "go",
            "--wait",
            "--until",
            "finished, blocked",
            "--timeout",
            "30",
          ],
          { client, io: fakeIo() },
        );
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          {
            sessionId: "7",
            text: "go",
            wait: { until: ["finished", "blocked"], timeoutMs: 30_000 },
          },
          { timeoutMs: 45_000 },
        );
        await runCommand(["session", "prompt", "7", "go", "--wait"], { client, io: fakeIo() });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "go", wait: {} },
          { timeoutMs: 615_000 },
        );
        await runCommand(["session", "prompt", "7", "draft", "--no-submit"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "draft", submit: false },
          undefined,
        );
      });

      it("with --session supplying the id, every positional is the text", async () => {
        const client = ok();
        await runCommand(["session", "prompt", "one", "two", "--session", "9"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "9", text: "one two" },
          undefined,
        );
        // A lone word is the text too, never mistaken for an id.
        await runCommand(["session", "prompt", "hello", "--session", "9"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith(
          "sessions.prompt",
          { sessionId: "9", text: "hello" },
          undefined,
        );
      });

      it("reads the text from stdin when it is `-`", async () => {
        const client = ok();
        const io = fakeIo();
        const run = runCommand(["session", "prompt", "7", "-"], { client, io });
        await new Promise((resolve) => setImmediate(resolve));
        io.stdin.emit("data", Buffer.from("multi\nline "));
        io.stdin.emit("data", Buffer.from("prompt"));
        io.stdin.emit("end");
        expect(await run).toBe(0);
        expect(client.request).toHaveBeenCalledWith(
          "sessions.prompt",
          { sessionId: "7", text: "multi\nline prompt" },
          undefined,
        );
      });

      it("rejects bad usage with exit code 2", async () => {
        for (const argv of [
          ["session", "prompt"],
          ["session", "prompt", "7"],
          ["session", "prompt", "7", "go", "--until", "done"],
          ["session", "prompt", "7", "go", "--timeout", "5"],
          ["session", "prompt", "7", "go", "--wait", "--no-submit"],
          ["session", "prompt", "7", "go", "--wait", "--timeout", "0"],
        ]) {
          expect(await runCommand(argv, { client: fakeClient(), io: fakeIo() })).toBe(2);
        }
      });
    });

    it("session spawn-child requires --command", async () => {
      const io = fakeIo();
      expect(await runCommand(["session", "spawn-child"], { client: fakeClient(), io })).toBe(2);
    });

    it("session spawn-child has no --project flag — the parent is always the target, via --parent or --session", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "spawn-child", "--command", "claude", "--parent", "9"], {
        client,
        io,
      });
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "claude",
        parentSessionId: "9",
      });
    });

    it("session spawn-child falls back to --session for the parent when --parent is omitted", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        ["session", "spawn-child", "--command", "bash", "--session", "4", "--name", "child"],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "bash",
        parentSessionId: "4",
        name: "child",
      });
    });

    it("session spawn-child omits parentSessionId entirely when neither --parent nor --session is given", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "spawn-child", "--command", "bash"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", { command: "bash" });
    });

    // Root-cause fix for the opencode `command`-embedded-prompt trap. Sent
    // as `seedPrompt` on the wire — POST /api/sessions' own field name for
    // this (routes/sessions.ts's createSessionSchema) — named
    // `--initial-prompt` here to match the MCP tool's `initialPrompt` param.
    it("session spawn-child sends --initial-prompt as seedPrompt", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        ["session", "spawn-child", "--command", "opencode", "--initial-prompt", "do the thing"],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("sessions.spawn_child", {
        command: "opencode",
        seedPrompt: "do the thing",
      });
    });

    it("session rename: two positionals, or one positional name with --session for the id", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["session", "rename", "3", "new-name"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.rename", {
        sessionId: "3",
        name: "new-name",
      });

      await runCommand(["session", "rename", "--session", "3", "other-name"], { client, io });
      expect(client.request).toHaveBeenCalledWith("sessions.rename", {
        sessionId: "3",
        name: "other-name",
      });

      expect(await runCommand(["session", "rename"], { client: fakeClient(), io })).toBe(2);
    });

    it("session logs writes decoded scrollback bytes to stdout", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ b64: Buffer.from("hello\n").toString("base64") })),
      });
      const io = fakeIo();
      const code = await runCommand(["logs", "1"], { client, io });
      expect(code).toBe(0);
      expect(io.written.map((b) => b.toString()).join("")).toBe("hello\n");
    });

    it("session logs --text asks for the rendered screen and prints it as text (issue #2112)", async () => {
      const request = vi.fn(async () => ({ text: "the final answer" }));
      const io = fakeIo();
      const code = await runCommand(["logs", "1", "--text"], {
        client: fakeClient({ request }),
        io,
      });
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.scrollback", {
        sessionId: "1",
        mode: "rendered",
      });
      expect(io.written.map((b) => b.toString()).join("")).toBe("the final answer\n");
    });

    it("session transcript sends the cursor options and prints entries with a resume trailer (issue #2268)", async () => {
      const request = vi.fn(async () => ({
        entries: [
          { seq: 2000, role: "user", text: "run the tests", ts: "2026-10-29T10:00:00Z" },
          { seq: 3000, role: "assistant", text: "All pass.", ts: null },
        ],
        nextSeq: 3999,
        more: true,
      }));
      const io = fakeIo();
      const code = await runCommand(
        ["session", "transcript", "7", "--after", "1999", "--limit", "20", "--tools"],
        { client: fakeClient({ request }), io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.transcript", {
        sessionId: "7",
        afterSeq: 1999,
        limit: 20,
        tools: true,
      });
      const out = io.written.map((b) => b.toString()).join("");
      expect(out).toContain("[user 2026-10-29T10:00:00Z]\nrun the tests");
      expect(out).toContain("[assistant]\nAll pass.");
      expect(out).toContain("-- more entries: mullion session transcript 7 --after 3999");
    });

    it("session transcript with nothing more says where to poll from, and defaults to --session", async () => {
      const request = vi.fn(async () => ({ entries: [], nextSeq: 5999, more: false }));
      const io = fakeIo();
      const code = await runCommand(["session", "transcript", "--session", "4"], {
        client: fakeClient({ request }),
        io,
      });
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.transcript", { sessionId: "4" });
      expect(io.written.map((b) => b.toString()).join("")).toContain(
        "end of transcript so far; read new entries with: mullion session transcript 4 --after 5999",
      );
    });

    it("session transcript needs a session id", async () => {
      expect(
        await runCommand(["session", "transcript"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
    });

    it("session message queues a note for a session in another project, optionally waiting (#2270)", async () => {
      const request = vi.fn(async () => ({ messageId: "m-1", status: "queued" }));
      const io = fakeIo();
      const code = await runCommand(
        ["session", "message", "9", "please", "re-run", "CI", "--ttl", "120"],
        { client: fakeClient({ request }), io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith(
        "sessions.message",
        { sessionId: "9", text: "please re-run CI", ttlSeconds: 120 },
        undefined,
      );
      expect(io.written.map((b) => b.toString()).join("")).toContain("message m-1: queued");

      await runCommand(["session", "message", "9", "hi", "--wait", "--ttl", "30"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(request).toHaveBeenLastCalledWith(
        "sessions.message",
        { sessionId: "9", text: "hi", ttlSeconds: 30, wait: true },
        { timeoutMs: 30_000 + 15_000 },
      );
    });

    it("session message needs a target and text; message-status needs an id (#2270)", async () => {
      const client = fakeClient();
      expect(await runCommand(["session", "message"], { client, io: fakeIo() })).toBe(2);
      expect(await runCommand(["session", "message", "9"], { client, io: fakeIo() })).toBe(2);
      expect(await runCommand(["session", "message-status"], { client, io: fakeIo() })).toBe(2);
      const request = vi.fn(async () => ({
        messageId: "m-1",
        status: "refused",
        reason: "not supported",
      }));
      const io = fakeIo();
      expect(
        await runCommand(["session", "message-status", "m-1"], {
          client: fakeClient({ request }),
          io,
        }),
      ).toBe(0);
      expect(request).toHaveBeenCalledWith("sessions.message_status", { messageId: "m-1" });
      expect(io.written.map((b) => b.toString()).join("")).toContain("refused (not supported)");
    });

    it("session logs --text prints nothing for an empty screen (issue #2112)", async () => {
      const io = fakeIo();
      const code = await runCommand(["logs", "1", "--text"], {
        client: fakeClient({ request: vi.fn(async () => ({ text: "" })) }),
        io,
      });
      expect(code).toBe(0);
      expect(io.written).toEqual([]);
    });
  });

  describe("project/preview/dock commands", () => {
    it("project actions is optional (session-scope default) but forwardable", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "actions"], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.actions", {});
      await runCommand(["project", "actions", "2"], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.actions", { projectId: "2" });
    });

    it("project dock requires a project id", async () => {
      const io = fakeIo();
      expect(await runCommand(["project", "dock"], { client: fakeClient(), io })).toBe(2);
      const client = fakeClient();
      await runCommand(["project", "dock", "2"], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.dock", { projectId: "2" });
    });

    it("preview create requires exactly one of --project/--url", async () => {
      const io = fakeIo();
      expect(await runCommand(["preview", "create"], { client: fakeClient(), io })).toBe(2);
      expect(
        await runCommand(["preview", "create", "--project", "1", "--url", "http://x"], {
          client: fakeClient(),
          io,
        }),
      ).toBe(2);

      const client = fakeClient();
      await runCommand(["preview", "create", "--project", "1"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.create", {
        kind: "project",
        projectId: "1",
      });

      await runCommand(["preview", "create", "--url", "http://x"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.create", {
        kind: "external",
        url: "http://x",
      });
    });

    it("preview get/delete require a slug", async () => {
      const io = fakeIo();
      expect(await runCommand(["preview", "get"], { client: fakeClient(), io })).toBe(2);
      const client = fakeClient();
      await runCommand(["preview", "get", "abc"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.get", { slug: "abc" });
      await runCommand(["preview", "delete", "abc"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.delete", { slug: "abc" });
    });

    it("preview list requests previews.list with no arguments", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["preview", "list"], { client, io });
      expect(client.request).toHaveBeenCalledWith("previews.list", {});
    });
  });

  describe("task push (issue #2102)", () => {
    it("requests tasks.push for the caller's own session and reports the PR", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ ok: true, prUrl: "https://github.com/o/r/pull/9" })),
      });
      const io = fakeIo();
      await runCommand(["task", "push"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.push", {});
      // Outlasts the slowest server-side push path.
      expect((client as { requestTimeoutMs?: number }).requestTimeoutMs).toBe(240_000);
    });

    it("targets an explicit --session", async () => {
      const client = fakeClient({ request: vi.fn(async () => ({ ok: true, prUrl: "u" })) });
      const io = fakeIo();
      await runCommand(["--session", "7", "task", "push"], { client, io });
      expect(client.request).toHaveBeenCalledWith("tasks.push", { sessionId: "7" });
    });
  });

  describe("bundle commands (issue #944/#945)", () => {
    it("bundle status requests bundle.status with no arguments", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["bundle", "status"], { client, io });
      expect(client.request).toHaveBeenCalledWith("bundle.status", {});
    });

    it("bundle resync requests bundle.resync with no arguments", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["bundle", "resync"], { client, io });
      expect(client.request).toHaveBeenCalledWith("bundle.resync", {});
    });

    it("bundle remove requests bundle.remove with no arguments and no confirmation prompt", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["bundle", "remove"], { client, io });
      expect(client.request).toHaveBeenCalledWith("bundle.remove", {});
    });

    it("bundle with no verb is a usage error (exit 2)", async () => {
      const io = fakeIo();
      expect(await runCommand(["bundle"], { client: fakeClient(), io })).toBe(2);
      expect(io.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("requires a subcommand"),
      );
    });

    it("bundle with an unknown verb is a usage error (exit 2)", async () => {
      const io = fakeIo();
      expect(await runCommand(["bundle", "bogus"], { client: fakeClient(), io })).toBe(2);
    });
  });

  describe("device commands (PR #1324)", () => {
    it("device list calls device.list and prints platform and udid in text and --json", async () => {
      const rows = [
        { id: 1, platform: "ios", kind: "emulator", udid: "0F4A9B7E-1111", status: "active" },
        { id: 2, kind: "emulator", avdName: "dev35", serial: "emulator-5554", status: "active" },
      ];
      const client = fakeClient({ request: vi.fn(async () => rows) });
      const io = fakeIo();
      expect(await runCommand(["device", "list"], { client, io })).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.list", {});
      expect(JSON.parse(io.written.join(""))[0]).toMatchObject({
        id: 1,
        platform: "ios",
        udid: "0F4A9B7E-1111",
      });
      expect(JSON.parse(io.written.join(""))[1]).toMatchObject({
        id: 2,
        platform: "android",
        udid: null,
      });

      const jsonIo = fakeIo();
      expect(await runCommand(["device", "list", "--json"], { client, io: jsonIo })).toBe(0);
      const parsed = JSON.parse(jsonIo.written.join(""));
      expect(parsed[0]).toMatchObject({ id: 1, platform: "ios", udid: "0F4A9B7E-1111" });
      expect(parsed[1]).toMatchObject({ id: 2, platform: "android", udid: null });
    });

    it("device get calls device.get, prints platform and udid in text and --json, and requires deviceId", async () => {
      const row = { id: 7, platform: "ios", kind: "emulator", udid: "1A2B3C4D", status: "active" };
      const client = fakeClient({ request: vi.fn(async () => row) });
      const io = fakeIo();
      expect(await runCommand(["device", "get", "7"], { client, io })).toBe(0);
      expect(client.request).toHaveBeenCalledWith("device.get", { deviceId: "7" });
      expect(JSON.parse(io.written.join(""))).toMatchObject({
        id: 7,
        platform: "ios",
        udid: "1A2B3C4D",
      });

      const jsonIo = fakeIo();
      expect(await runCommand(["device", "get", "7", "--json"], { client, io: jsonIo })).toBe(0);
      expect(JSON.parse(jsonIo.written.join(""))).toMatchObject({
        id: 7,
        platform: "ios",
        udid: "1A2B3C4D",
      });
      expect(await runCommand(["device", "get"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device create validates args and passes avdName and flags", async () => {
      const client = fakeClient();
      const args = ["device", "create", "dev35", "--project", "1", "--name", "My Em"];
      await runCommand(args, { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.create", {
        avdName: "dev35",
        projectId: "1",
        name: "My Em",
      });
      const bad = await runCommand(["device", "create"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);
    });

    it("device pair validates args and passes pairingAddress and code", async () => {
      const client = fakeClient();
      await runCommand(["device", "pair", "192.168.1.23:41234", "123456"], {
        client,
        io: fakeIo(),
      });
      expect(client.request).toHaveBeenCalledWith("device.pair", {
        pairingAddress: "192.168.1.23:41234",
        pairingCode: "123456",
      });
      const bad1 = await runCommand(["device", "pair", "192.168.1.23:41234"], {
        client: fakeClient(),
        io: fakeIo(),
      });
      expect(bad1).toBe(2);
      expect(await runCommand(["device", "pair"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device connect validates args and passes kind/address and flags", async () => {
      const client = fakeClient();
      await runCommand(
        ["device", "connect", "192.168.1.23:37251", "--project", "1", "--name", "My Pixel"],
        { client, io: fakeIo() },
      );
      expect(client.request).toHaveBeenCalledWith("device.create", {
        kind: "physical",
        address: "192.168.1.23:37251",
        projectId: "1",
        name: "My Pixel",
      });
      const bad = await runCommand(["device", "connect"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);
    });

    it("device discovered forwards to device.discovered and rejects positional args", async () => {
      const client = fakeClient();
      await runCommand(["device", "discovered"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.discovered", {});
      expect(
        await runCommand(["device", "discovered", "extra"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
    });

    it("device pair-and-connect validates flags and forwards to device.pair-and-connect", async () => {
      const client = fakeClient();
      const run = (a: string[]) => runCommand(["device", ...a], { client, io: fakeIo() });
      const bad = (a: string[]) =>
        runCommand(["device", ...a], { client: fakeClient(), io: fakeIo() });

      await run(["pair-and-connect", "--discovery-id", "192.168.1.23", "--pairing-code", "123456"]);
      expect(client.request).toHaveBeenCalledWith("device.pair-and-connect", {
        discoveryId: "192.168.1.23",
        pairingCode: "123456",
      });
      await run([
        "pair-and-connect",
        "--pairing-address",
        "192.168.1.23:41234",
        "--connect-address",
        "192.168.1.23:37251",
        "--pairing-code",
        "123456",
        "--name",
        "My Pixel",
      ]);
      expect(client.request).toHaveBeenLastCalledWith("device.pair-and-connect", {
        pairingAddress: "192.168.1.23:41234",
        connectAddress: "192.168.1.23:37251",
        pairingCode: "123456",
        name: "My Pixel",
      });
      expect(await bad(["pair-and-connect", "--discovery-id", "192.168.1.23"])).toBe(2);
      expect(
        await bad([
          "pair-and-connect",
          "--discovery-id",
          "192.168.1.23",
          "--pairing-address",
          "192.168.1.23:41234",
          "--pairing-code",
          "123456",
        ]),
      ).toBe(2);
      expect(await bad(["pair-and-connect", "--pairing-code", "123456"])).toBe(2);
    });

    it("device stop and start pass deviceId and require it", async () => {
      const client = fakeClient();
      await runCommand(["device", "stop", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.terminate", { deviceId: "5" });
      await runCommand(["device", "start", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.start", { deviceId: "5" });
      expect(await runCommand(["device", "stop"], { client: fakeClient(), io: fakeIo() })).toBe(2);
      expect(await runCommand(["device", "start"], { client: fakeClient(), io: fakeIo() })).toBe(2);
    });

    it("device delete passes deviceId to the irreversible op (not device.terminate) and requires deviceId", async () => {
      const client = fakeClient();
      await runCommand(["device", "delete", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.delete", { deviceId: "5" });
      expect(client.request).not.toHaveBeenCalledWith("device.terminate", expect.anything());
      const bad = await runCommand(["device", "delete"], { client: fakeClient(), io: fakeIo() });
      expect(bad).toBe(2);
    });

    it("device screenshot passes deviceId, writes with --out, and requires deviceId", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ screenshot: "aGVsbG8=" })),
      });
      await runCommand(["device", "screenshot", "5"], { client, io: fakeIo() });
      expect(client.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "screenshot",
      });
      expect(
        await runCommand(["device", "screenshot"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-dev-"));
      const outPath = path.join(tmpDir, "screen.png");
      try {
        const outClient = fakeClient({
          request: vi.fn(async () => ({ screenshot: Buffer.from("png-bytes").toString("base64") })),
        });
        await runCommand(["device", "screenshot", "5", "--out", outPath], {
          client: outClient,
          io: fakeIo(),
        });
        expect(readFileSync(outPath, "utf8")).toBe("png-bytes");
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("device tap, swipe, text, and key validate args and call device.action", async () => {
      const actClient = fakeClient();
      await runCommand(["device", "tap", "5", "100", "200"], { client: actClient, io: fakeIo() });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "tap",
        x: 100,
        y: 200,
      });
      expect(
        await runCommand(["device", "tap", "5", "100"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);

      await runCommand(["device", "swipe", "5", "10", "20", "30", "40", "300"], {
        client: actClient,
        io: fakeIo(),
      });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "swipe",
        x1: 10,
        y1: 20,
        x2: 30,
        y2: 40,
        durationMs: 300,
      });
      expect(
        await runCommand(["device", "swipe", "5", "10", "20", "30"], {
          client: fakeClient(),
          io: fakeIo(),
        }),
      ).toBe(2);

      await runCommand(["device", "text", "5", "hello", "world"], {
        client: actClient,
        io: fakeIo(),
      });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "text",
        text: "hello world",
      });
      expect(
        await runCommand(["device", "text", "5"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);

      await runCommand(["device", "key", "5", "4"], { client: actClient, io: fakeIo() });
      expect(actClient.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "key",
        androidKeyCode: 4,
      });
      expect(await runCommand(["device", "key", "5"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
    });

    it("device logcat and its logs alias pass lines and filter and print output", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ logcat: "log line 1\nlog line 2" })),
      });
      const io = fakeIo();
      await runCommand(["device", "logcat", "5", "--lines", "100", "--filter", "Test:*"], {
        client,
        io,
      });
      expect(client.request).toHaveBeenCalledWith("device.action", {
        deviceId: "5",
        action: "logcat",
        lines: 100,
        filter: "Test:*",
      });
      expect(io.stdout.write).toHaveBeenCalledWith(expect.stringContaining("log line 1"));

      const logsIo = fakeIo();
      const code = await runCommand(["device", "logs", "5", "--lines", "50", "--filter", "App"], {
        client,
        io: logsIo,
      });
      expect(code).toBe(0);
      expect(client.request).toHaveBeenLastCalledWith("device.action", {
        deviceId: "5",
        action: "logcat",
        lines: 50,
        filter: "App",
      });
      expect(logsIo.written.join("")).toBe("log line 1\nlog line 2\n");
    });

    it("device button sends home|lock|side|siri and rejects invalid button names", async () => {
      const client = fakeClient();
      for (const btn of ["home", "lock", "side", "siri"]) {
        expect(await runCommand(["device", "button", "5", btn], { client, io: fakeIo() })).toBe(0);
        expect(client.request).toHaveBeenLastCalledWith("device.action", {
          deviceId: "5",
          action: "button",
          button: btn,
        });
      }
      expect(await runCommand(["device", "button"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
      expect(
        await runCommand(["device", "button", "5"], { client: fakeClient(), io: fakeIo() }),
      ).toBe(2);
      const ioInvalidBtn = fakeIo();
      expect(
        await runCommand(["device", "button", "5", "power"], {
          client: fakeClient(),
          io: ioInvalidBtn,
        }),
      ).toBe(2);
      expect(ioInvalidBtn.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("button must be one of: home, lock, side, siri"),
      );
    });

    it("an unsupported action prints the server's 4xx message verbatim on stderr and exits non-zero without retrying", async () => {
      const msg = 'action "key" is not supported on ios devices';
      const request = vi.fn(async () => {
        throw new MullionSocketError(400, msg);
      });
      const client = fakeClient({ request });
      const io = fakeIo();
      const code = await runCommand(["device", "key", "5", "4"], { client, io });
      expect(code).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(io.stderr.write).toHaveBeenCalledWith(`${msg}\n`);
    });

    describe("device openurl (issue #3429)", () => {
      it("forwards the url and requires both arguments", async () => {
        const client = fakeClient();
        await runCommand(["device", "openurl", "5", "http://127.0.0.1:3000"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "openurl",
          url: "http://127.0.0.1:3000",
        });
        expect(
          await runCommand(["device", "openurl", "5"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
        expect(
          await runCommand(["device", "openurl"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
      });
    });

    describe("device clipboard (issue #1422)", () => {
      it("device clipboard get forwards op: get, prints cached text or empty line, and requires deviceId", async () => {
        const client = fakeClient({ request: vi.fn(async () => ({ text: "copied text" })) });
        const io = fakeIo();
        await runCommand(["device", "clipboard", "get", "5"], { client, io });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "get",
        });
        expect(io.stdout.write).toHaveBeenCalledWith(expect.stringContaining("copied text"));

        const emptyIo = fakeIo();
        await runCommand(["device", "clipboard", "get", "5"], {
          client: fakeClient({ request: vi.fn(async () => ({ text: null })) }),
          io: emptyIo,
        });
        expect(emptyIo.stdout.write).toHaveBeenCalledWith("\n");
        expect(
          await runCommand(["device", "clipboard", "get"], { client: fakeClient(), io: fakeIo() }),
        ).toBe(2);
      });

      it("device clipboard set forwards op: set, text, and --paste; rejects missing text or bad op", async () => {
        const client = fakeClient();
        await runCommand(["device", "clipboard", "set", "5", "hello", "world"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "set",
          text: "hello world",
        });

        await runCommand(["device", "clipboard", "set", "5", "--paste", "hi"], {
          client,
          io: fakeIo(),
        });
        expect(client.request).toHaveBeenLastCalledWith("device.action", {
          deviceId: "5",
          action: "clipboard",
          op: "set",
          text: "hi",
          paste: true,
        });

        expect(
          await runCommand(["device", "clipboard", "set", "5"], {
            client: fakeClient(),
            io: fakeIo(),
          }),
        ).toBe(2);
        expect(
          await runCommand(["device", "clipboard", "bogus", "5"], {
            client: fakeClient(),
            io: fakeIo(),
          }),
        ).toBe(2);
      });
    });
  });

  describe("project tooling (issue #938)", () => {
    let tmpDir: string;
    beforeEach(() => {
      tmpDir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-tooling-"));
    });
    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it("read mode: forwards to projects.get_tooling with positional projectId", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "tooling", "7"], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.get_tooling", { projectId: "7" });
    });

    it("read mode: --project flag also accepted (overrides positional if both)", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "tooling", "--project", "7"], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.get_tooling", { projectId: "7" });
    });

    it("read mode: missing project id is a usage error (exit 2)", async () => {
      const io = fakeIo();
      expect(await runCommand(["project", "tooling"], { client: fakeClient(), io })).toBe(2);
      expect(io.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("project id is required"),
      );
    });

    it("write mode: --briefing reads file content and forwards it", async () => {
      const filePath = path.join(tmpDir, "briefing.md");
      writeFileSync(filePath, "run tests before commit");
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "tooling", "3", "--briefing", filePath], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.set_tooling", {
        projectId: "3",
        briefing: "run tests before commit",
      });
    });

    it("write mode: --skill reads file content and forwards it as 'skill'", async () => {
      const filePath = path.join(tmpDir, "SKILL.md");
      writeFileSync(filePath, "---\nname: x\ndescription: y\n---\nbody");
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "tooling", "3", "--skill", filePath], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.set_tooling", {
        projectId: "3",
        skill: "---\nname: x\ndescription: y\n---\nbody",
      });
    });

    it("write mode: --reviewer reads file content and forwards it as 'reviewerAgent'", async () => {
      const filePath = path.join(tmpDir, "reviewer.md");
      writeFileSync(filePath, "---\nname: r\ndescription: d\n---\nbody");
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["project", "tooling", "3", "--reviewer", filePath], { client, io });
      expect(client.request).toHaveBeenCalledWith("projects.set_tooling", {
        projectId: "3",
        reviewerAgent: "---\nname: r\ndescription: d\n---\nbody",
      });
    });

    it("write mode: all three flags at once — every field forwarded", async () => {
      const briefing = path.join(tmpDir, "b.md");
      const skill = path.join(tmpDir, "s.md");
      const reviewer = path.join(tmpDir, "r.md");
      writeFileSync(briefing, "briefing-body");
      writeFileSync(skill, "skill-body");
      writeFileSync(reviewer, "reviewer-body");
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        [
          "project",
          "tooling",
          "3",
          "--briefing",
          briefing,
          "--skill",
          skill,
          "--reviewer",
          reviewer,
        ],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("projects.set_tooling", {
        projectId: "3",
        briefing: "briefing-body",
        skill: "skill-body",
        reviewerAgent: "reviewer-body",
      });
    });

    it("write mode: nonexistent file is a usage error (exit 2)", async () => {
      const io = fakeIo();
      const code = await runCommand(
        ["project", "tooling", "3", "--briefing", path.join(tmpDir, "does-not-exist.md")],
        { client: fakeClient(), io },
      );
      expect(code).toBe(2);
      expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining("file not found"));
    });

    it("write mode: multiple stdin flags is a usage error (exit 2)", async () => {
      const io = fakeIo();
      const code = await runCommand(
        ["project", "tooling", "3", "--briefing", "-", "--skill", "-"],
        { client: fakeClient(), io },
      );
      expect(code).toBe(2);
      expect(io.stderr.write).toHaveBeenCalledWith(
        expect.stringContaining("only one flag may read from stdin"),
      );
    });

    it("write mode: --briefing - reads stdin once and reuses for any other - flag combination (only one allowed)", async () => {
      // Drive process.stdin manually. We pause the existing readable stream,
      // push our data, and emit end. Restore in afterEach.
      const stdin = process.stdin as NodeJS.ReadStream & {
        isPaused?: () => boolean;
        resume: () => void;
        pause: () => void;
      };
      const wasPaused = stdin.isPaused ? stdin.isPaused() : true;
      stdin.pause();
      const writeAndEnd = () =>
        new Promise<void>((resolve) => {
          setImmediate(() => {
            stdin.emit("data", "piped-briefing-body");
            stdin.emit("end");
            resolve();
          });
        });
      const writePromise = writeAndEnd();
      try {
        const client = fakeClient();
        const io = fakeIo();
        await runCommand(["project", "tooling", "3", "--briefing", "-"], { client, io });
        await writePromise;
        expect(client.request).toHaveBeenCalledWith("projects.set_tooling", {
          projectId: "3",
          briefing: "piped-briefing-body",
        });
      } finally {
        if (!wasPaused) stdin.resume();
      }
    });
  });

  describe("history (issue #213, roadmap 4.7)", () => {
    it("with no flags at all, queries with an empty body", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", {});
    });

    it("--session comes from the GLOBAL flag, not a command-specific one", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history", "--session", "9"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", { sessionId: "9" });
    });

    it("forwards --kind/--since/--until/--limit/--cursor to events.query", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(
        [
          "history",
          "--kind",
          "title_change",
          "--since",
          "1000",
          "--until",
          "2000",
          "--limit",
          "5",
          "--cursor",
          "42",
        ],
        { client, io },
      );
      expect(client.request).toHaveBeenCalledWith("events.query", {
        kind: "title_change",
        since: 1000,
        until: 2000,
        limit: 5,
        cursor: 42,
      });
    });

    it("prints the JSON result, including persistenceEnabled, by default", async () => {
      const client = fakeClient({
        request: vi.fn(async () => ({ persistenceEnabled: false, events: [], nextCursor: null })),
      });
      const io = fakeIo();
      await runCommand(["history"], { client, io });
      expect(JSON.parse(io.written.join(""))).toEqual({
        persistenceEnabled: false,
        events: [],
        nextCursor: null,
      });
    });

    it("combines --session with other flags in the same request body", async () => {
      const client = fakeClient();
      const io = fakeIo();
      await runCommand(["history", "--session", "3", "--kind", "todo"], { client, io });
      expect(client.request).toHaveBeenCalledWith("events.query", {
        sessionId: "3",
        kind: "todo",
      });
    });
  });

  describe("notify", () => {
    it("requires --message", async () => {
      const io = fakeIo();
      expect(await runCommand(["notify"], { client: fakeClient(), io })).toBe(2);
    });
  });

  describe("session wait-output (issue #1625)", () => {
    it("sends match/regex/offset and stretches the socket timeout past the wait", async () => {
      const request = vi.fn(async () => ({ matched: true }));
      const client = fakeClient({ request });
      const io = fakeIo();
      const code = await runCommand(
        [
          "session",
          "wait-output",
          "7",
          "tests",
          "passed",
          "--regex",
          "--timeout",
          "30",
          "--after-offset",
          "99",
        ],
        { client, io },
      );
      expect(code).toBe(0);
      expect(request).toHaveBeenCalledWith(
        "sessions.wait_for_output",
        { sessionId: "7", match: "tests passed", regex: true, timeoutMs: 30_000, afterOffset: 99 },
        { timeoutMs: 45_000 },
      );
    });

    it("with --session, every positional is the text", async () => {
      const request = vi.fn(async (_op: string, _body: unknown) => ({ matched: true }));
      const code = await runCommand(["--session", "7", "session", "wait-output", "a", "b"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(code).toBe(0);
      expect(request.mock.calls[0][1]).toMatchObject({ sessionId: "7", match: "a b" });
    });

    it("usage errors: missing id, missing text, bad offset", async () => {
      const run = (args: string[]) =>
        runCommand(["session", "wait-output", ...args], { client: fakeClient(), io: fakeIo() });
      expect(await run([])).toBe(2);
      expect(await run(["7"])).toBe(2);
      expect(await run(["7", "x", "--after-offset", "-1"])).toBe(2);
      expect(await run(["7", "x", "--after-seq", "-1"])).toBe(2);
      expect(await run(["7", "x", "--after-seq", "abc"])).toBe(2);
    });

    it("sends --after-seq as afterSeq", async () => {
      const request = vi.fn(async (_op: string, _body: unknown) => ({ matched: true }));
      const code = await runCommand(["session", "wait-output", "7", "x", "--after-seq", "12"], {
        client: fakeClient({ request }),
        io: fakeIo(),
      });
      expect(code).toBe(0);
      expect(request.mock.calls[0][1]).toMatchObject({ sessionId: "7", afterSeq: 12 });
    });
  });

  describe("status (issue #1623)", () => {
    it("rejects a missing or unknown state with a usage error", async () => {
      expect(await runCommand(["status"], { client: fakeClient(), io: fakeIo() })).toBe(2);
      expect(await runCommand(["status", "sleeping"], { client: fakeClient(), io: fakeIo() })).toBe(
        2,
      );
    });

    it("sends the mapped hook message over the session's hook socket", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "mullion-cli-status-"));
      const socketPath = path.join(dir, "hooks.sock");
      const received: unknown[] = [];
      const server = net.createServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            received.push(JSON.parse(buffer.slice(0, idx)));
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf("\n");
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        const io = fakeIo();
        io.env = { MULLION_HOOK_SOCKET: socketPath, MULLION_HOOK_TOKEN: "tok" };
        expect(
          await runCommand(["status", "done", "--message", "tests pass"], {
            client: fakeClient(),
            io,
          }),
        ).toBe(0);
        await vi.waitFor(() => expect(received).toHaveLength(2));
        expect(received).toEqual([
          { token: "tok" },
          { kind: "progress", phase: "done", lastAssistantMessage: "tests pass" },
        ]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails clearly outside a session (no hook socket env)", async () => {
      const io = fakeIo();
      io.env = {};
      expect(await runCommand(["status", "working"], { client: fakeClient(), io })).toBe(1);
    });
  });

  describe("statusHookMessages", () => {
    it("maps each state onto existing hook messages, in send order", () => {
      expect(statusHookMessages("working", "ignored")).toEqual([{ kind: "turn_start" }]);
      expect(statusHookMessages("done")).toEqual([{ kind: "progress", phase: "done" }]);
      // needs_input leads with turn_start so a latched `finished` from an
      // earlier `done` is cleared (finished outranks needs_input).
      expect(statusHookMessages("needs_input", "approve the deploy")).toEqual([
        { kind: "turn_start" },
        { kind: "notification", title: "mullion", body: "approve the deploy" },
      ]);
      expect(statusHookMessages("needs_input")).toMatchObject([
        { kind: "turn_start" },
        { body: "needs input" },
      ]);
      expect(statusHookMessages("nope")).toBeNull();
    });

    it("caps the message at 200 chars and says so", () => {
      // The "done" branch always returns an array; the `?? []` only covers
      // the inferred "or null" (the state is a literal here).
      const [msg] = statusHookMessages("done", "x".repeat(500)) ?? [];
      expect(msg.lastAssistantMessage).toHaveLength(200);
      expect(statusTruncationNote("x".repeat(500))).toContain("truncated to 200");
      expect(statusTruncationNote("short")).toBe("");
      expect(statusTruncationNote(undefined)).toBe("");
    });

    it("sendHookMessage refuses a non-object message instead of writing garbage", async () => {
      const { sendHookMessage } = await import("../../src/cli/client.mjs");
      await expect(
        sendHookMessage({ hookSocketPath: "/x", hookToken: "t", message: null, what: "t" }),
      ).rejects.toThrow(/invalid/);
    });
  });

  describe("config", () => {
    it("reports socket path, token source, reachability, and scope", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      client.socketPath = "/tmp/mullion.sock";
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      const text = io.written.join("");
      expect(text).toContain("/tmp/mullion.sock");
      expect(text).toContain("MULLION_AUTH_TOKEN");
      expect(text).toContain("scope:   full");
    });

    it("surfaces MULLION_SESSION_ID when present, since pty-manager.ts injects it into every session's env", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      const io = fakeIo();
      io.env = { MULLION_SESSION_ID: "7" };
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("session: 7");
    });

    it("omits the session line entirely when MULLION_SESSION_ID is absent (run outside a session)", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          if (op === "projects.list") return [];
          throw new Error("unexpected op");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).not.toContain("session:");
    });

    it("reports session scope when projects.list 403s", async () => {
      const client = fakeClient({
        request: vi.fn(async (op: string) => {
          if (op === "ping") return { pong: true };
          throw new MullionSocketError(403, "not permitted for this connection's scope");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("scope:   session");
    });

    it("reports unreachable when ping itself fails", async () => {
      const client = fakeClient({
        request: vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }),
      });
      const io = fakeIo();
      await runCommand(["config"], { client, io });
      expect(io.written.join("")).toContain("reachable: false");
    });
  });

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

  it("--json --quiet suppresses stdout for a normal (non-screenshot) command", async () => {
    const client = fakeClient();
    const io = fakeIo();
    const code = await runCommand(["ps", "--json", "--quiet"], { client, io });
    expect(code).toBe(0);
    expect(io.written).toEqual([]);
  });
});
