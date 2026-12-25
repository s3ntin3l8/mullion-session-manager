import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitEnv } from "../../scripts/git-env.mjs";
import { parseSttySize, ptySizeFile } from "../../scripts/demo/geometry.mjs";
import {
  IDLE_KEEPALIVE_INTERVAL_S,
  KEEPALIVE_INTERVAL_S,
  agentTranscriptScript,
  lastTranscriptLine,
  seedDemo,
  transcriptEnd,
  transcriptEndPattern,
} from "../../scripts/demo/seed.mjs";
import { pinnedPath } from "../helpers/pinned-path.js";

// The demo's fake agents must never fall silent after their transcript, or
// the backend's silence watchdog flags them "Gone quiet" in every screenshot.

const dir = mkdtempSync(path.join(tmpdir(), "mullion-demo-seed-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * How long a spawned script may take to produce the output a test waits for.
 *
 * The wait is on the OUTPUT (see `runUntil`), so this only has to cover the
 * script actually starting — and starting is what a loaded CI runner is
 * slowest at. A fixed 2 s window was not enough there: the pty-manager split
 * (issue #3277) moved six heavy suites into the same CI shard as this file,
 * and on a saturated runner the spawned shell had not printed its first line
 * inside that window, so the transcript assertion failed with an empty
 * string. Kept under the suite's 20 s per-test timeout.
 */
const SPAWN_WAIT_MS = 12_000;

/**
 * Spawns a generated script and collects everything it writes.
 *
 * `ready(out)` ends the wait as soon as it holds; `ms` is only the deadline
 * for that wait. A script that exits has said all it is going to say, so its
 * exit ends the wait too.
 */
function spawnScript(script: string, ms: number, ready: (out: string) => boolean): Promise<string> {
  const file = path.join(dir, `agent-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(file, script, { mode: 0o755 });
  return new Promise((resolve, reject) => {
    // TERM=dumb so `clear` prints nothing we have to strip.
    const child = spawn(file, { env: { PATH: pinnedPath(), TERM: "dumb" } });
    let out = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve(out);
    };
    // The deadline timer is unref'd: it must never be the reason the process
    // stays alive. A wait that ends early leaves it pending, but it fires
    // once, finds the wait already settled, and does nothing.
    const timer = setTimeout(finish, ms);
    timer.unref();
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      if (ready(out)) finish();
    });
    child.on("error", (err) => {
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", finish);
  });
}

/** Runs a generated script for `ms` and returns everything it wrote. */
function runFor(script: string, ms: number): Promise<string> {
  return spawnScript(script, ms, () => false);
}

/**
 * Runs a generated script until `ready(out)` holds, and returns everything it
 * wrote. The assertions are about what the script PRINTS, so the wait is on
 * the output rather than on a clock — a slow start must not read as "the
 * script printed nothing".
 */
function runUntil(
  script: string,
  ready: (out: string) => boolean,
  ms: number = SPAWN_WAIT_MS,
): Promise<string> {
  return spawnScript(script, ms, ready);
}

/** What the script wrote after its last transcript line. */
function keepaliveTail(out: string): string {
  const at = out.indexOf("done\n");
  return at < 0 ? "" : out.slice(at + "done\n".length);
}

/** The keepalive resets in the script's tail. */
function keepaliveResets(out: string): number {
  return keepaliveTail(out).split("\u001b[0m").length - 1;
}

describe("agentTranscriptScript options", () => {
  const lines = ["hello"];

  it("sends a hook event through the shipped forwarder, tolerating its absence", () => {
    const script = agentTranscriptScript({
      lines,
      hookEvent: { kind: "Notification", payload: { message: "needs you" } },
    });
    expect(script).toContain('claude-code Notification <<< \'{"message":"needs you"}\'');
    // `set -u` would abort on an unset variable, so both must have defaults.
    expect(script).toContain("${MULLION_FORWARDER_PATH:-}");
    expect(script).toContain("${MULLION_FORWARDER_NODE:-node}");
    expect(script).toContain("|| true");
    expect(agentTranscriptScript({ lines })).not.toContain("claude-code");
  });

  it("exits after the transcript when asked, and never loops", () => {
    const script = agentTranscriptScript({ lines, exitAfter: true });
    expect(script.trimEnd().endsWith("exit 0")).toBe(true);
    expect(script).not.toContain("while :");
  });

  it("idles on a slow keepalive: past the idle threshold, under the silence bound", () => {
    const script = agentTranscriptScript({ lines, idle: true });
    expect(script).toContain(`sleep ${IDLE_KEEPALIVE_INTERVAL_S}; done`);
    // pty-manager.ts's SUSTAINED_SILENCE_MS: what governs a hookless `.sh` demo
    // script. Past it, "Gone quiet" would depend on how the output streaks fall.
    expect(IDLE_KEEPALIVE_INTERVAL_S).toBeLessThan(10);
    expect(IDLE_KEEPALIVE_INTERVAL_S).toBeGreaterThan(KEEPALIVE_INTERVAL_S);
    expect(agentTranscriptScript({ lines })).toContain(`sleep ${KEEPALIVE_INTERVAL_S}; done`);
  });
});

describe("agentTranscriptScript", () => {
  it("prints the transcript verbatim, including shell metacharacters", async () => {
    const lines = ["Claude Code v2.1.0", "", "const key = `${req.ip}`;", "it's done"];
    const transcript = "Claude Code v2.1.0\n\nconst key = `${req.ip}`;\nit's done\n";
    // `releaseFile` is optional in the implementation (`releaseFile ? ... :
    // ""`), but scripts/demo/seed.mjs is plain JS — its options destructuring
    // has no default, so TypeScript infers the field as required. Pass it
    // explicitly as undefined where the test means "no release file".
    const out = await runUntil(agentTranscriptScript({ lines, releaseFile: undefined }), (o) =>
      o.includes(transcript),
    );
    expect(out).toContain(transcript);
  });

  it("keeps writing an invisible SGR reset after the transcript", async () => {
    // Two keepalives at a 1 s cadence. The wait ends on the second reset
    // arriving — and on a COMPLETE one, so the tail never ends mid-escape.
    const out = await runUntil(
      agentTranscriptScript({ lines: ["done"], releaseFile: undefined }),
      (o) => keepaliveResets(o) >= 2 && keepaliveTail(o).endsWith("\u001b[0m"),
    );
    const tail = keepaliveTail(out);
    // Nothing but keepalives after the last line, and more than one of them.
    expect(tail.replaceAll("\u001b[0m", "")).toBe("");
    expect(tail.split("\u001b[0m").length - 1).toBeGreaterThanOrEqual(2);
  });

  it("holds the transcript until its release file exists", async () => {
    const releaseFile = path.join(dir, "release-me");
    const script = agentTranscriptScript({ lines: ["held line"], releaseFile });
    // Nothing to wait for before the release: the script prints nothing at
    // all until the file exists, so this half is a fixed window by nature.
    const before = runFor(script, 1_500);
    expect(await before).not.toContain("held line");
    writeFileSync(releaseFile, "");
    // After the release the wait is on the line itself, not on a clock.
    expect(await runUntil(script, (o) => o.includes("held line"))).toContain("held line");
  });

  it("records its size next to the release file and prints even without a tty", async () => {
    const releaseFile = path.join(dir, "release-sized");
    writeFileSync(releaseFile, "");
    // The script writes the size file BEFORE it prints the transcript, so
    // the line's arrival is also the size file's arrival.
    const out = await runUntil(agentTranscriptScript({ lines: ["sized line"], releaseFile }), (o) =>
      o.includes("sized line"),
    );
    expect(out).toContain("sized line");
    // No tty here, so stty fails: the file exists but holds no size.
    expect(parseSttySize(readFileSync(ptySizeFile(releaseFile), "utf8"))).toBeNull();
  });

  it("writes keepalives faster than the backend's 2 s idle threshold", () => {
    expect(KEEPALIVE_INTERVAL_S).toBeLessThan(2);
  });
});

describe("lastTranscriptLine", () => {
  it("skips trailing blank lines", () => {
    expect(lastTranscriptLine(["first", "last", "", "  "])).toBe("last");
  });

  it("throws on an all-blank transcript", () => {
    expect(() => lastTranscriptLine(["", "  "])).toThrow("no non-blank line");
  });
});

describe("transcriptEnd", () => {
  it("counts the line break of the last line plus one per trailing blank line", () => {
    expect(transcriptEnd(["first", "last", "", "  "])).toEqual({ last: "last", lineBreaks: 3 });
    expect(transcriptEnd(["first", "last"])).toEqual({ last: "last", lineBreaks: 1 });
  });

  it("throws on an all-blank transcript", () => {
    expect(() => transcriptEnd(["", "  "])).toThrow("no non-blank line");
  });
});

describe("transcriptEndPattern", () => {
  const lines = ["a", "Total: $5 (done). [ok]", ""];

  it("matches the last line followed by exactly the transcript's line breaks, in a PTY's or a file's flavour", () => {
    const pattern = transcriptEndPattern(lines);
    expect(pattern.test("a\r\nTotal: $5 (done). [ok]\r\n\r\n")).toBe(true);
    expect(pattern.test("a\nTotal: $5 (done). [ok]\n\n")).toBe(true);
    expect(pattern.test("Total: $5 (done). [ok]\r\n\r\n\u001b[0m")).toBe(true);
  });

  it("does not match while a line break is still missing", () => {
    const pattern = transcriptEndPattern(lines);
    expect(pattern.test("a\r\nTotal: $5 (done). [ok]\r\n")).toBe(false);
    expect(pattern.test("a\r\nTotal: $5 (done). [ok]")).toBe(false);
  });

  it("treats regex metacharacters in the last line literally", () => {
    expect(transcriptEndPattern(lines).test("Total: $X (done). [ok]\r\n\r\n")).toBe(false);
  });
});

// Every call answers with an id; GET /api/settings also reports the Task Master
// state the seed reads back (`paused: false` simulates a lost pause).
const stubApi =
  (paused = true) =>
  async () => ({
    id: 1,
    taskMaster: { enabled: "on", autoClaimPaused: paused, maxConcurrent: 1 },
  });

describe("seedDemo holdTranscripts", () => {
  // Seeds against a stub API (every call answers with an id) so only the
  // generated scripts and the returned release path are under test.
  const seed = (holdTranscripts?: boolean) => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    return seedDemo({ api: stubApi(), root, holdTranscripts });
  };

  it("gates fake-agent.sh on the returned release file when holding", async () => {
    const seeded = await seed(true);
    const script = readFileSync(path.join(seeded.scriptsDir, "fake-agent.sh"), "utf8");
    expect(seeded.authReleaseFile).toBe(path.join(seeded.scriptsDir, "fake-agent.release"));
    expect(script).toContain(`while [ ! -e '${seeded.authReleaseFile}' ]`);
  });

  it("starts printing immediately by default, as `make demo` expects", async () => {
    const seeded = await seed();
    const script = readFileSync(path.join(seeded.scriptsDir, "fake-agent.sh"), "utf8");
    expect(script).not.toContain("fake-agent.release");
  });
});

describe("seedDemo Task Master pin", () => {
  it("refuses to go on when auto-claim is not paused", async () => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    await expect(seedDemo({ api: stubApi(false), root })).rejects.toThrow(
      /Task Master must be on with auto-claim paused/,
    );
  });
});

describe("seedDemo sessions", () => {
  it("seeds sessions in four end states and one manual worktree session on a PR's branch", async () => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
      return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
    };
    await seedDemo({ api, root });
    const sessions = calls.filter((c) => c.url === "/api/sessions").map((c) => c.body);
    expect(sessions.map((b) => b.name)).toEqual([
      "Add login rate limiting",
      "Speed up orders query",
      "Document the cookie lifetime",
      "Add a health endpoint",
      "Fix flaky login test",
      "Split the auth refactor",
      "Refactor token storage",
      "Refactor login form",
      "Dark mode palette",
    ]);
    // The stub answers every create with id 1, which is the parent's id.
    for (const name of ["Refactor token storage", "Refactor login form"]) {
      expect(sessions.find((b) => b.name === name)!.parentSessionId).toBe(1);
    }
    expect(
      sessions.find((b) => b.name === "Split the auth refactor")!.parentSessionId,
    ).toBeUndefined();
    const script = (name: string) =>
      readFileSync(String(sessions.find((b) => b.name === name)!.command), "utf8");
    expect(script("Document the cookie lifetime")).toContain("claude-code Notification");
    expect(script("Add a health endpoint")).toContain("claude-code Stop");
    expect(script("Add a health endpoint")).toContain(`sleep ${IDLE_KEEPALIVE_INTERVAL_S}; done`);
    expect(script("Fix flaky login test").trimEnd().endsWith("exit 0")).toBe(true);
    const palette = sessions.at(-1)!;
    expect(palette.worktree).toEqual({ baseRef: "main", branchName: "feat/dark-palette" });
    const paletteScript = script("Dark mode palette");
    expect(paletteScript).toContain("PostToolUse");
    expect(paletteScript).toContain("git worktree add");
    expect(paletteScript).toContain("-b feat/dark-palette");
  });
});

describe("seedDemo workspace groups", () => {
  it("seeds groups (one empty), their workspaces and an ungrouped workspace", async () => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    const calls: { url: string; method?: string; body: Record<string, unknown> }[] = [];
    // POSTs to a collection answer with that collection's next id, the way the
    // backend does (workspace 1 is the seeded "Default"), so a wrong id or a
    // workspace filed under the wrong group shows up in the assertions.
    const nextId = { "/api/groups": 0, "/api/workspaces": 1 } as Record<string, number>;
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : {} });
      if (init?.method === "POST" && url in nextId) return { id: ++nextId[url] };
      return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
    };
    await seedDemo({ api, root });
    const groups = calls.filter((c) => c.url === "/api/groups").map((c) => c.body.name);
    expect(groups).toEqual(["Product", "Platform", "Experiments"]);
    const created = calls
      .filter((c) => c.url === "/api/workspaces" && c.method === "POST")
      .map((c) => c.body.name);
    expect(created).toEqual(["Web app", "Mobile app", "API", "Scratchpad"]);
    const grouped = calls.filter(
      (c) => /^\/api\/workspaces\/\d+$/.test(c.url) && c.method === "PATCH",
    );
    expect(grouped.map((c) => [c.url, c.body.groupId])).toEqual([
      ["/api/workspaces/2", 1],
      ["/api/workspaces/3", 1],
      ["/api/workspaces/4", 2],
    ]);
  });
});

describe("seedDemo git depth and dock", () => {
  it("gives aurora-web branches, a worktree, a dev-server port and a dock control", async () => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    const calls: { url: string; method?: string; body: Record<string, unknown> }[] = [];
    const api = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : {} });
      return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
    };
    await seedDemo({ api, root });
    const aurora = path.join(root, "aurora-web");
    const tracks = execFileSync(
      "git",
      ["for-each-ref", "--format=%(refname:short) %(upstream:track)", "refs/heads"],
      { cwd: aurora, env: gitEnv() },
    ).toString();
    expect(tracks).toContain("feat/ahead [ahead 1]");
    expect(tracks).toContain("feat/behind [behind 1]");
    expect(tracks).toContain("feat/gone [gone]");
    expect(existsSync(path.join(aurora, ".mullion-worktrees", "feat-search-filters"))).toBe(true);
    expect(existsSync(path.join(aurora, ".crs", "dock.json"))).toBe(true);
    const patch = calls.find((c) => c.method === "PATCH" && c.url.startsWith("/api/projects/"));
    // The palette session asks the server to create its own worktree; a
    // pre-made branch or path of that name would make the server refuse it.
    expect(existsSync(path.join(aurora, ".mullion-worktrees", "feat-dark-palette"))).toBe(false);
    expect(tracks).not.toContain("feat/dark-palette");
    // autoApprove: for the held, approved task on the demo Task Master board.
    expect(patch?.body).toEqual({ devServerUrl: "3958", autoApprove: true });
  });
});

describe("agentTranscriptScript leadMs", () => {
  it("pauses after the release, before the first line", () => {
    const script = agentTranscriptScript({
      lines: ["first"],
      releaseFile: "/tmp/x.release",
      leadMs: 2500,
    });
    const release = script.indexOf("while [ ! -e");
    const lead = script.indexOf("sleep 2.50");
    expect(release).toBeGreaterThan(-1);
    expect(lead).toBeGreaterThan(release);
    expect(lead).toBeLessThan(script.indexOf("echo 'first'"));
  });

  it("adds no pause by default", () => {
    expect(agentTranscriptScript({ lines: ["a"] })).not.toMatch(/sleep 0\.00|sleep 2/);
  });
});

describe("seedDemo held sessions", () => {
  const sessionsFor = async (opts: {
    holdTranscripts?: boolean;
    heldSessions?: boolean;
    now?: number;
  }) => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const api = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
      return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
    };
    const seeded = await seedDemo({ api, root, ...opts });
    return { calls, seeded };
  };

  it("seeds the mobile and loop sessions only when asked", async () => {
    const held = await sessionsFor({ holdTranscripts: true, heldSessions: true });
    const names = held.calls.filter((c) => c.url === "/api/sessions").map((c) => c.body.name);
    expect(names).toContain("mobile demo");
    expect(names.filter((n) => n === "Add login rate limiting")).toHaveLength(2);
    const loop = readFileSync(path.join(held.seeded.scriptsDir, "loop-demo.sh"), "utf8");
    expect(loop).toContain("loop-demo.release");
    expect(loop).toMatch(/sleep 1\.50/);
    expect(readFileSync(path.join(held.seeded.scriptsDir, "mobile-demo.sh"), "utf8")).toContain(
      "mobile-demo.release",
    );

    // Holding alone must not add them: they are their own opt-in.
    const plain = await sessionsFor({ holdTranscripts: true });
    const plainNames = plain.calls.filter((c) => c.url === "/api/sessions").map((c) => c.body.name);
    expect(plainNames).not.toContain("mobile demo");
    expect(plainNames.filter((n) => n === "Add login rate limiting")).toHaveLength(1);
  });

  it("counts the fixture tasks' timestamps back from `now`", async () => {
    const now = Date.parse("2026-10-01T09:00:00Z");
    const { calls } = await sessionsFor({ now });
    const stamps = calls
      .filter((c) => c.url === "/api/demo/fixtures/tasks")
      .flatMap((c) => c.body.tasks as Record<string, unknown>[])
      .flatMap((t) => [t.claimedAt, t.startedAt])
      .filter((v): v is string => typeof v === "string");
    expect(stamps.length).toBeGreaterThan(0);
    for (const stamp of stamps) expect(Date.parse(stamp)).toBeLessThan(now);
    // 80 minutes before `now`: the orbit task's claim.
    expect(stamps).toContain("2026-10-01T07:40:00.000Z");
  });
});

describe("seedDemo remote host", () => {
  const seedWith = async (hostsError?: string) => {
    const root = mkdtempSync(path.join(dir, "seed-"));
    const calls: { url: string; method?: string }[] = [];
    const api = async (url: string, init?: { method?: string }) => {
      calls.push({ url, method: init?.method });
      if (hostsError && url === "/api/demo/fixtures/hosts") throw new Error(hostsError);
      return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
    };
    await seedDemo({ api, root });
    return calls;
  };

  it("posts the second-host fixture the tasks-host-choice scene needs", async () => {
    const calls = await seedWith();
    expect(calls).toContainEqual({ url: "/api/demo/fixtures/hosts", method: "POST" });
    // Once, and after every demo session: a host row that existed earlier
    // could let auto-claim place a session on it.
    const urls = calls.map((c) => c.url);
    expect(urls.filter((u) => u === "/api/demo/fixtures/hosts")).toHaveLength(1);
    expect(urls.lastIndexOf("/api/sessions")).toBeGreaterThan(-1);
    expect(urls.indexOf("/api/demo/fixtures/hosts")).toBeGreaterThan(
      urls.lastIndexOf("/api/sessions"),
    );
  });

  it("tolerates a merge base without the route, but no other failure", async () => {
    await expect(seedWith("POST /api/demo/fixtures/hosts -> 404")).resolves.toBeDefined();
    await expect(seedWith("POST /api/demo/fixtures/hosts -> 500")).rejects.toThrow("-> 500");
  });
});

describe("seedDemo failed setup run", () => {
  it("makes the tasks-setup-failed worker only where the app can link it", async () => {
    for (const [probe, sessions] of [
      ["-> 400", 1],
      ["-> 404", 0],
    ] as const) {
      const root = mkdtempSync(path.join(dir, "seed-"));
      const calls: { url: string; body: string }[] = [];
      const api = async (url: string, init?: { body?: string }) => {
        calls.push({ url, body: init?.body ?? "" });
        if (url === "/api/demo/fixtures/setup-failed" && init?.body === "{}") {
          throw new Error(`POST ${url} ${probe}`);
        }
        return { id: 1, taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 } };
      };
      await seedDemo({ api, root });
      expect(
        calls.filter((c) => c.url === "/api/sessions" && c.body.includes("Compress the orders")),
      ).toHaveLength(sessions);
    }
  });
});
