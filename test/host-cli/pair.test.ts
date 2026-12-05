import { describe, it, expect, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { effectivePrimaryBase, runPair, type PairOptions } from "../../src/host-cli/pair.js";
import { loadLayout } from "../../src/host-cli/layout.js";
import { restartCommand, restartService } from "../../src/host-cli/service.js";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { PairingError, type PairingErrorKind } from "../../src/services/agent-pairing-redeem.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #2194 — `mullion-host pair`: force semantics, the .env rewrite, each
// failure's exit code and the per-platform restart.

const dirs: string[] = [];
afterEach(() => rmAll(dirs));

const CODE = "ab".repeat(32); // pragma: allowlist secret
const ORIGIN = "https://primary.example.com";
const opts = (o: Partial<PairOptions> = {}): PairOptions => ({
  origin: ORIGIN,
  force: false,
  restart: true,
  ...o,
});

function recorder() {
  const lines: Array<[string, string, string | undefined]> = [];
  return { lines, emit: (s: string, st: string, d?: string) => void lines.push([s, st, d]) };
}

const okRedeem = vi.fn(async () => ({ hostId: "host-9" }));
const okRestart = vi.fn(async () => ({ ok: true as const }));

describe("mullion-host pair", () => {
  it("redeems, rewrites only MULLION_PRIMARY_URL in the .env, and restarts", async () => {
    const home = makeHome(dirs, {
      env: { MULLION_ROLE: "agent", MULLION_PRIMARY_URL: "https://old.example.com", PORT: "3100" },
    });
    fs.appendFileSync(path.join(home, ".env"), "# a comment\nMULLION_PRIMARY_URL=dup\n");
    const before = fs.readFileSync(path.join(home, ".env"), "utf8");
    const { lines, emit } = recorder();
    const redeem = vi.fn(async () => ({ hostId: "host-9" }));
    const out = await runPair(loadLayout(home, "linux"), CODE, opts({ name: "box" }), emit, {
      redeem,
      restart: okRestart,
    });
    expect(out).toEqual({ exitCode: ExitCode.Ok, hostId: "host-9" });
    expect(redeem).toHaveBeenCalledWith(
      expect.objectContaining({ primaryUrl: ORIGIN, code: CODE, name: "box" }),
    );
    const after = fs.readFileSync(path.join(home, ".env"), "utf8");
    expect(after.split("\n").filter((l) => l.startsWith("MULLION_PRIMARY_URL="))).toEqual([
      `MULLION_PRIMARY_URL=${ORIGIN}`,
    ]);
    for (const kept of ["MULLION_ROLE=agent", "PORT=3100", "# a comment"])
      expect(after).toContain(kept);
    expect(after).not.toBe(before);
    expect(fs.statSync(path.join(home, ".env")).mode & 0o777).toBe(0o600);
    expect(okRestart).toHaveBeenCalledWith("mullion-agent.service");
    expect(lines.map(([s, st]) => `${s}:${st}`)).toEqual([
      "pair:start",
      "pair:ok",
      "env:ok",
      "restart:start",
      "restart:ok",
    ]);
    expect(JSON.stringify(lines)).not.toContain(CODE);
  });

  it("leaves an .env that already names the primary, and a missing .env, alone", async () => {
    const same = makeHome(dirs, {
      env: { MULLION_ROLE: "agent", MULLION_PRIMARY_URL: `${ORIGIN}/` },
    });
    const r1 = recorder();
    await runPair(loadLayout(same), CODE, opts({ restart: false }), r1.emit, { redeem: okRedeem });
    expect(r1.lines).toContainEqual([
      "env",
      "skip",
      "MULLION_PRIMARY_URL already names this primary",
    ]);
    expect(r1.lines).toContainEqual(["restart", "skip", "--no-restart"]);
    const none = makeHome(dirs, { env: null });
    const r2 = recorder();
    const out = await runPair(loadLayout(none), CODE, opts({ restart: false }), r2.emit, {
      redeem: okRedeem,
    });
    expect(out.exitCode).toBe(ExitCode.Ok);
    expect(fs.existsSync(path.join(none, ".env"))).toBe(false);
  });

  it("refuses an already-paired agent unless --force", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" }, identity: true });
    const redeem = vi.fn(async () => ({ hostId: "h" }));
    const r = recorder();
    expect((await runPair(loadLayout(home), CODE, opts(), r.emit, { redeem })).exitCode).toBe(
      ExitCode.AlreadyPaired,
    );
    expect(redeem).not.toHaveBeenCalled();
    const forced = await runPair(
      loadLayout(home),
      CODE,
      opts({ force: true, restart: false }),
      r.emit,
      {
        redeem,
      },
    );
    expect(forced.exitCode).toBe(ExitCode.Ok);
  });

  it("refuses a primary, an empty code, and warns about plain http", async () => {
    const primary = makeHome(dirs, { installJson: { role: "primary" } });
    const r = recorder();
    expect((await runPair(loadLayout(primary), CODE, opts(), r.emit)).exitCode).toBe(
      ExitCode.NotAnAgent,
    );
    const agent = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    expect((await runPair(loadLayout(agent), "", opts(), r.emit)).exitCode).toBe(
      ExitCode.BadArguments,
    );
    const w = recorder();
    await runPair(
      loadLayout(agent),
      CODE,
      opts({ origin: "http://10.0.0.5:3000", restart: false }),
      w.emit,
      {
        redeem: okRedeem,
      },
    );
    expect(w.lines[0]).toEqual(["pair", "log", expect.stringMatching(/plain http/)]);
  });

  it.each<[PairingErrorKind | "other", number]>([
    ["invalid-code", ExitCode.InvalidCode],
    ["rate-limited", ExitCode.RateLimited],
    ["network", ExitCode.Network],
    ["invalid-response", ExitCode.Network],
    ["login-gateway", ExitCode.LoginGateway],
    ["other", ExitCode.Unexpected],
  ])("maps a %s failure to exit %i", async (kind, code) => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    const r = recorder();
    const redeem = async () => {
      throw kind === "other" ? new Error("boom") : new PairingError(kind, `failed: ${kind}`);
    };
    expect((await runPair(loadLayout(home), CODE, opts(), r.emit, { redeem })).exitCode).toBe(code);
    expect(r.lines.at(-1)?.[1]).toBe("fail");
  });

  it("reports a failed restart with its own exit code", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    const r = recorder();
    const out = await runPair(loadLayout(home), CODE, opts(), r.emit, {
      redeem: okRedeem,
      restart: async () => ({ ok: false, message: "unit not found" }),
    });
    expect(out).toEqual({ exitCode: ExitCode.RestartFailed, hostId: "host-9" });
  });
});

describe("the base URL a pair redeems against", () => {
  it("is the .env's prefixed base when given the bare origin a pairing link carries", () => {
    const h = "https://h.example.com";
    expect(effectivePrimaryBase(`${h}/base/`, h)).toBe(`${h}/base`);
    expect(effectivePrimaryBase(`${h}/base`, `${h}/base`)).toBe(`${h}/base`);
    expect(effectivePrimaryBase(`${h}/a`, `${h}/b`)).toBe(`${h}/b`);
    expect(effectivePrimaryBase("https://other.example.com/base", h)).toBe(h);
    expect(effectivePrimaryBase("", h)).toBe(h);
  });

  it("redeems against the prefixed base and leaves the .env alone", async () => {
    const home = makeHome(dirs, {
      env: { MULLION_ROLE: "agent", MULLION_PRIMARY_URL: "https://h.example.com/base" },
    });
    const before = fs.readFileSync(path.join(home, ".env"), "utf8");
    const redeem = vi.fn(async () => ({ hostId: "h" }));
    const r = recorder();
    const out = await runPair(
      loadLayout(home),
      CODE,
      opts({ origin: "https://h.example.com", restart: false }),
      r.emit,
      { redeem },
    );
    expect(out.exitCode).toBe(ExitCode.Ok);
    expect(redeem).toHaveBeenCalledWith(
      expect.objectContaining({ primaryUrl: "https://h.example.com/base" }),
    );
    expect(fs.readFileSync(path.join(home, ".env"), "utf8")).toBe(before);
    expect(r.lines).toContainEqual([
      "env",
      "skip",
      "MULLION_PRIMARY_URL already names this primary",
    ]);
  });
});

describe("restarting the service", () => {
  it("uses each platform's own service manager", async () => {
    expect(restartCommand("com.mullion.agent", "darwin", 501)).toEqual({
      file: "launchctl",
      args: ["kickstart", "-k", "gui/501/com.mullion.agent"],
    });
    expect(restartCommand("mullion-agent.service", "linux", 1000)).toEqual({
      file: "systemctl",
      args: ["--user", "restart", "mullion-agent.service"],
    });
    const win = restartCommand("Mullion-agent", "win32", null);
    expect(win.file).toBe("powershell.exe");
    expect(win.args.at(-1)).toBe(
      "Stop-ScheduledTask -TaskName 'Mullion-agent'; Start-ScheduledTask -TaskName 'Mullion-agent'",
    );
    expect(() => restartCommand("x'; rm -rf /", "win32", null)).toThrow(/unexpected name/);
    expect(() => restartCommand("com.mullion.agent", "darwin", null)).toThrow(/uid/);
  });

  it("runs the command and reports a failure with its output", async () => {
    const run = vi.fn(async () => ({ code: 0, output: "" }));
    expect(await restartService("mullion.service", { platform: "linux", run })).toEqual({
      ok: true,
    });
    expect(run).toHaveBeenCalledWith("systemctl", ["--user", "restart", "mullion.service"]);
    const fail = async () => ({ code: 5, output: "Unit not found" });
    expect(await restartService("mullion.service", { platform: "linux", run: fail })).toEqual({
      ok: false,
      message: "systemctl exited 5: Unit not found",
    });
    expect(await restartService("bad name", { platform: "linux", run })).toMatchObject({
      ok: false,
    });
  });
});
