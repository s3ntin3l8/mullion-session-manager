import { describe, it, expect, afterEach, vi } from "vitest";
import { Readable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { main, parseArgs, readFirstLine, type MainDeps } from "../../src/host-cli/main.js";
import { ExitCode } from "../../src/host-cli/exit-codes.js";
import { latestReleaseCheck, releaseByTag } from "../../src/host-cli/github.js";
import { githubApiBase, setGitHubApiBase } from "../../src/services/github-fetch.js";
import { clearUpdateCheckCacheForTests } from "../../src/services/update-checker.js";
import { makeHome, rmAll } from "./fixtures.js";

// Issue #2194 — `mullion-host`'s command line: argument handling (a pairing
// code is never echoed), JSON output with schemaVersion, and exit codes.

const dirs: string[] = [];
afterEach(() => {
  rmAll(dirs);
  vi.unstubAllGlobals();
  setGitHubApiBase("");
  clearUpdateCheckCacheForTests();
});

const CODE = "ef".repeat(32); // pragma: allowlist secret

function io(stdin = "") {
  let out = "";
  let err = "";
  return {
    io: {
      stdin: Readable.from([stdin]),
      stdout: { write: (s: string) => ((out += s), true) },
      stderr: { write: (s: string) => ((err += s), true) },
    },
    out: () => out,
    err: () => err,
  };
}

const quiet: MainDeps = {
  status: {
    probe: async () => null,
    checkLatest: async () => {
      throw new Error("offline");
    },
  },
};

describe("mullion-host command line", () => {
  it("parses flags and refuses a pairing code on the command line without echoing it", () => {
    expect(
      parseArgs(["pair", "https://p.example", "--name", "box", "--force", "--json"]),
    ).toMatchObject({
      command: "pair",
      positionals: ["https://p.example"],
      name: "box",
      force: true,
      json: true,
    });
    for (const argv of [
      ["pair", "https://p", CODE],
      ["pair", `--code=${CODE}`],
    ]) {
      expect(() => parseArgs(argv)).toThrow(/read from stdin/);
      try {
        parseArgs(argv);
      } catch (err) {
        expect(String(err)).not.toContain(CODE);
      }
    }
    expect(() => parseArgs(["status", "--home"])).toThrow(/needs a value/);
    for (const flag of ["--name", "--advertise-url", "--home"]) {
      expect(() => parseArgs(["pair", "https://p", flag, CODE])).toThrow(/read from stdin/);
    }
    expect(() => parseArgs(["status", "--secret=x"])).toThrow(/unknown option --secret$/);
  });

  it("prints usage: exit 0 for --help, 2 for bad arguments", async () => {
    const help = io();
    expect(await main(["--help"], help.io)).toBe(ExitCode.Ok);
    expect(help.err()).toMatch(/Usage: mullion-host/);
    const bad = io();
    expect(await main(["pair", "https://p", CODE], bad.io)).toBe(ExitCode.BadArguments);
    expect(bad.err()).not.toContain(CODE);
    expect(await main(["frobnicate"], io().io, { home: null })).toBe(ExitCode.BadArguments);
    // A code in the command position, or behind a dash, is not echoed either.
    for (const argv of [[CODE], [`-${CODE}`], ["status", `-${CODE}`], ["status", "--x=y"]]) {
      const t = io();
      expect(await main(argv, t.io, { home: null })).toBe(ExitCode.BadArguments);
      expect(t.err()).not.toMatch(/[0-9a-f]{16}/);
    }
    expect(await main(["status", "extra"], io().io, { home: null })).toBe(ExitCode.BadArguments);
    expect(await main(["update", "extra"], io().io, { home: null })).toBe(ExitCode.BadArguments);
  });

  it("status --json carries schemaVersion and exits 0 when nothing is running", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    const t = io();
    expect(await main(["status", "--json", "--home", home], t.io, quiet)).toBe(0);
    expect(JSON.parse(t.out())).toMatchObject({
      schemaVersion: 1,
      installed: true,
      running: false,
    });
    const human = io();
    expect(await main(["status"], human.io, { ...quiet, home: null })).toBe(0);
    expect(human.out()).toMatch(/not installed/);
  });

  it("pair --json reads the code from stdin and ends with a done line", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    const redeem = vi.fn(async () => ({ hostId: "host-7" }));
    const t = io(`${CODE}\nsecond line\n`);
    const code = await main(
      ["pair", "https://p.example.com/", "--json", "--no-restart", "--home", home],
      t.io,
      {
        pair: { redeem },
      },
    );
    expect(code).toBe(0);
    expect(redeem).toHaveBeenCalledWith(
      expect.objectContaining({ code: CODE, primaryUrl: "https://p.example.com" }),
    );
    const lines = t
      .out()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.every((l) => l.schemaVersion === 1)).toBe(true);
    expect(lines.at(-1)).toEqual({
      schemaVersion: 1,
      step: "done",
      status: "ok",
      exitCode: 0,
      hostId: "host-7",
    });
    expect(t.out()).not.toContain(CODE);
  });

  it("pair: human output, bad origins, and a missing install", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" }, identity: true });
    const t = io(`${CODE}\n`);
    expect(await main(["pair", "https://p.example.com", "--home", home], t.io)).toBe(
      ExitCode.AlreadyPaired,
    );
    expect(t.err()).toMatch(/already paired/);
    for (const origin of [
      "https://u:p@p.example.com", // pragma: allowlist secret
      "ftp://p",
      "https://p.example.com/?x=1",
      "https://p.example.com/#x",
    ]) {
      const t = io();
      expect(await main(["pair", origin, "--home", home], t.io)).toBe(ExitCode.BadArguments);
      // The reason is the LAST stderr line, bare: install.sh reports it as is.
      expect(t.err().trim().split("\n").at(-1)).toMatch(/^the primary must be an http\(s\) URL/);
      expect(t.err()).not.toMatch(/Usage:/);
    }
    expect(await main(["pair"], io().io)).toBe(ExitCode.BadArguments);
    // A path prefix is a base URL install.sh accepts: kept, not dropped.
    const redeem = vi.fn(async () => ({ hostId: "h" }));
    const sub = io(`${CODE}\n`);
    expect(
      await main(
        ["pair", "https://p.example.com/mullion/", "--force", "--no-restart", "--home", home],
        sub.io,
        {
          pair: { redeem },
        },
      ),
    ).toBe(0);
    expect(redeem).toHaveBeenCalledWith(
      expect.objectContaining({ primaryUrl: "https://p.example.com/mullion" }),
    );
    const none = io();
    expect(await main(["pair", "https://p.example.com", "--json"], none.io, { home: null })).toBe(
      ExitCode.NotInstalled,
    );
    expect(JSON.parse(none.out().trim().split("\n").at(-1)!)).toMatchObject({
      status: "fail",
      exitCode: 3,
    });
  });

  it("update --json reports a start or a failure with its exit code", async () => {
    const home = makeHome(dirs, {
      env: { MULLION_ROLE: "agent" },
      agentStatus: { state: "ready", updatedAt: 1, primaryVersion: "1.3.0" },
    });
    const spawn = vi.fn(async () => ({
      ok: true as const,
      status: 202 as const,
      body: { phase: "downloading" as const, version: "1.3.0" },
    }));
    const update = {
      releaseByTag: async () => ({
        version: "1.3.0",
        releaseUrl: null,
        assetUrl: "https://github.com/a",
        checksumUrl: "https://github.com/c",
      }),
      spawn,
    };
    const t = io();
    expect(await main(["update", "--json", "--home", home], t.io, { update })).toBe(0);
    expect(JSON.parse(t.out())).toEqual({
      schemaVersion: 1,
      status: "started",
      exitCode: 0,
      version: "1.3.0",
      phase: "downloading",
    });
    const h = io();
    expect(await main(["update", "--home", home], h.io, { update })).toBe(0);
    expect(h.out()).toMatch(/Updating to 1\.3\.0/);
    const none = io();
    expect(await main(["update"], none.io, { home: null })).toBe(ExitCode.NotInstalled);
    expect(none.err()).toMatch(/not installed/);
  });

  it("reads only the first stdin line", async () => {
    expect(await readFirstLine(Readable.from(["ab", "c\r\nrest"]))).toBe("abc");
    expect(await readFirstLine(Readable.from([]))).toBe("");
  });

  it("GitHub lookups honour the install's MULLION_GITHUB_API_URL", async () => {
    const home = makeHome(dirs, { env: { MULLION_GITHUB_API_URL: "http://127.0.0.1:9/api" } });
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify(url.includes("/tags/") ? { tag_name: "v1.3.0", assets: [] } : []),
        {
          status: 200,
        },
      );
    });
    await latestReleaseCheck(home)("o/r", "1.2.3");
    await releaseByTag(home)("o/r", "1.3.0");
    expect(githubApiBase()).toBe("http://127.0.0.1:9/api");
    expect(urls[0]).toMatch(/^http:\/\/127\.0\.0\.1:9\/api\/repos\/o\/r\/releases/);
    expect(urls[1]).toMatch(/releases\/tags\/v1\.3\.0$/);
  });
  it("agent configure: JSON and human output, flag parsing, usage errors", async () => {
    const home = makeHome(dirs, { env: { MULLION_ROLE: "agent" } });
    const restart = vi.fn(async () => ({ ok: true as const }));
    const deps: MainDeps = { configure: { restart, readRootsOverride: () => null } };
    const t = io();
    const argv = ["agent", "configure", "--home", home, "--name", "Mac", "--json"];
    const roots = ["--projects-roots", "/a", "--projects-roots", "/b"];
    expect(await main([...argv, ...roots], t.io, deps)).toBe(0);
    expect(JSON.parse(t.out())).toMatchObject({
      schemaVersion: 1,
      status: "ok",
      exitCode: 0,
      changed: ["MULLION_AGENT_NAME", "PROJECTS_ROOTS"],
      restarted: true,
      effective: { name: "Mac", projectsRoots: ["/a", "/b"], primaryUrl: null },
    });
    const h = io();
    expect(await main(["agent", "configure", "--home", home], h.io, deps)).toBe(0);
    expect(h.out()).toMatch(/No change[\s\S]*Name: +Mac[\s\S]*Projects roots: \/a, \/b/);
    const bad = io();
    const badArgs = ["agent", "configure", "--home", home, "--primary-url", "ftp://x"];
    expect(await main(badArgs, bad.io, deps)).toBe(ExitCode.BadArguments);
    expect(bad.err()).toMatch(/--primary-url must be/);
    expect(await main(["agent", "--home", home], io().io, deps)).toBe(ExitCode.BadArguments);
    const adv = ["agent", "configure", "--advertise-url", "http://x"];
    expect(await main(adv, io().io, deps)).toBe(ExitCode.BadArguments);
    expect(await main(["agent", "configure"], io().io, { home: null })).toBe(ExitCode.NotInstalled);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("wrapper refresh: macOS only, exit 2 elsewhere; reports a rebuild", async () => {
    const home = makeHome(dirs, { env: {} });
    const linux = io();
    const argv = ["wrapper", "refresh", "--home", home, "--json"];
    expect(await main(argv, linux.io, { platform: "linux" })).toBe(ExitCode.BadArguments);
    expect(JSON.parse(linux.out())).toMatchObject({ status: "fail", error: /macOS-only/ });
    expect(await main(["wrapper", "--home", home], io().io, {})).toBe(ExitCode.BadArguments);
    for (const extra of [["--force"], ["--name", "x"], ["--projects-roots", "/a"]]) {
      const flags = ["wrapper", "refresh", ...extra];
      expect(await main(flags, io().io, { platform: "darwin" })).toBe(ExitCode.BadArguments);
    }
    expect(await main(["wrapper", "refresh"], io().io, { home: null, platform: "darwin" })).toBe(
      ExitCode.NotInstalled,
    );
    const answers: Record<string, string> = {
      check:
        '{"exists":true,"signatureValid":true,"plistPointsAtWrapper":true,"state":"active","nodeSource":"/n","currentNode":"/n","stale":true}',
      build: '{"path":"/h/Mullion Server.app","state":"active","rebuilt":true,"nodeSource":"/n"}',
    };
    fs.mkdirSync(path.join(home, "current", "scripts"));
    fs.writeFileSync(path.join(home, "current", "scripts", "macos-app-wrapper.sh"), "");
    const wrapper = {
      run: async (_f: string, args: string[]) => ({
        code: 0,
        stdout: answers[args[0]!]!,
        stderr: "",
      }),
      restart: async () => ({ ok: true as const }),
    };
    const mac = io();
    expect(
      await main(["wrapper", "refresh", "--home", home], mac.io, { platform: "darwin", wrapper }),
    ).toBe(0);
    expect(mac.out()).toMatch(
      /Replaced the launcher .*Full Disk Access again[\s\S]*Restarted the job/,
    );
    const json = io();
    expect(await main(argv, json.io, { platform: "darwin", wrapper })).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({ status: "ok", rebuilt: true, restarted: true });
  });
});
