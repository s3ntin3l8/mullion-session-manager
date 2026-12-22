import { describe, it, expect, vi } from "vitest";
import { parseMcpServers, resolveMcpServers } from "../../src/shared/mcp-servers.js";

describe("parseMcpServers", () => {
  it("accepts a command server and a url server, defaulting enabled to true", () => {
    const { servers, errors } = parseMcpServers({
      fs: { command: "npx", args: ["-y", "pkg"], env: { TOKEN: "${TOKEN}" } },
      "remote-1": { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
    });
    expect(errors).toEqual([]);
    expect(servers.fs).toEqual({
      enabled: true,
      command: "npx",
      args: ["-y", "pkg"],
      env: { TOKEN: "${TOKEN}" },
    });
    expect(servers["remote-1"]).toMatchObject({ enabled: true, url: "https://example.com/mcp" });
  });

  it.each([
    "Upper",
    "has space",
    "dot.ted",
    "a/b",
    "",
    "x".repeat(65),
    "ünï",
    "$(id)",
    "__proto__",
  ])("refuses the name %j", (name) => {
    const raw = Object.fromEntries([[name, { command: "x" }]]);
    const { servers, errors } = parseMcpServers(raw);
    expect(Object.keys(servers)).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("reserves the name mullion", () => {
    const { servers, errors } = parseMcpServers({ mullion: { command: "x" } });
    expect(servers).toEqual({});
    expect(errors[0]).toMatch(/reserved/);
  });

  it("keeps the valid entries when another is refused", () => {
    const { servers, errors } = parseMcpServers({
      good: { command: "x" },
      bad: { url: "ftp://h" },
    });
    expect(Object.keys(servers)).toEqual(["good"]);
    expect(errors).toHaveLength(1);
  });

  it.each([
    ["both command and url", { command: "x", url: "https://h" }],
    ["neither", { enabled: true }],
    ["a non-boolean enabled", { command: "x", enabled: "yes" }],
    ["control characters in the command", { command: "x\ny" }],
    ["a non-string arg", { command: "x", args: [1] }],
    ["a bad env name", { command: "x", env: { "A B": "1" } }],
    ["env on a url server", { url: "https://h", env: { A: "1" } }],
    ["headers on a command server", { command: "x", headers: { A: "1" } }],
    ["a bad header name", { url: "https://h", headers: { "X Bad": "1" } }],
    ["a header value with a newline", { url: "https://h", headers: { A: "1\r\nX: 2" } }],
    ["a non-http url", { url: "file:///etc/passwd" }],
    ["an unparsable url", { url: "not a url" }],
  ])("refuses %s", (_label, entry) => {
    const { servers, errors } = parseMcpServers({ s: entry });
    expect(servers).toEqual({});
    expect(errors).toHaveLength(1);
  });

  it("treats a non-object as nothing, with an error", () => {
    expect(parseMcpServers([]).errors).toHaveLength(1);
    expect(parseMcpServers(undefined)).toEqual({ servers: {}, errors: [] });
  });
});

describe("resolveMcpServers", () => {
  const raw = {
    a: { command: "node", args: ["s.js"], env: { KEY: "${SECRET}", FIXED: "p-${SECRET}-q" } },
    b: { url: "https://h/mcp", headers: { Authorization: "Bearer ${SECRET}" } },
    off: { enabled: false, command: "nope" },
  };

  it("resolves ${VAR} in env and header values and drops disabled servers", () => {
    const warn = vi.fn();
    const out = resolveMcpServers(raw, { SECRET: "s3" }, warn);
    expect(out).toEqual([
      { name: "a", command: "node", args: ["s.js"], env: { KEY: "s3", FIXED: "p-s3-q" } },
      { name: "b", url: "https://h/mcp", headers: { Authorization: "Bearer s3" } },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips a server with an unset variable and warns with the name, not a value", () => {
    const warn = vi.fn();
    const out = resolveMcpServers(raw, {}, warn);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain("${SECRET}");
  });

  it("treats a name inherited from Object.prototype as unset", () => {
    const warn = vi.fn();
    const out = resolveMcpServers(
      { a: { command: "x", env: { K: "${toString}" } } },
      { B: "b" },
      warn,
    );
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not re-scan a resolved value", () => {
    const out = resolveMcpServers(
      { a: { command: "x", env: { K: "${A}" } } },
      { A: "${B}", B: "boom" },
      vi.fn(),
    );
    expect(out[0]).toMatchObject({ env: { K: "${B}" } });
  });

  it("re-validates what it is given, as a remote host must", () => {
    const warn = vi.fn();
    const out = resolveMcpServers({ ok: { command: "x" }, Bad: { command: "y" } }, {}, warn);
    expect(out.map((s) => s.name)).toEqual(["ok"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
