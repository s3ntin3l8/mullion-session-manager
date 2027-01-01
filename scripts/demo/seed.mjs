import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { GIT_NO_AUTO_GC, gitEnv } from "../git-env.mjs";
import { DEMO_GITHUB_OWNER } from "./fake-github.mjs";
import { addBranchDepth, addWorktree, widenHistory, writeDockControl } from "./git-fixtures.mjs";
import { ptySizeFile } from "./geometry.mjs";

/**
 * The demo dataset: scratch git repos, synthetic agent-transcript scripts,
 * projects, live sessions and Task Master tasks, all created through the
 * running backend's REST API (nothing written to its database directly).
 * Shared by `make demo` and the screenshot pipeline.
 */

const execFileAsync = promisify(execFile);

// aurora-web's dev server: the port its dock control listens on.
const DEV_SERVER_PORT = 3958;

// The loop session's pause after its release (see agentTranscriptScript's leadMs).
const LOOP_LEAD_MS = 1500;

// Identity comes from the env, not `git config`: nothing is written to any
// config file, so a leaked GIT_DIR/GIT_CONFIG can't make this pollute a real
// checkout (issue #1649).
const DEMO_IDENTITY = {
  GIT_AUTHOR_NAME: "Demo",
  GIT_AUTHOR_EMAIL: "demo@example.com",
  GIT_COMMITTER_NAME: "Demo",
  GIT_COMMITTER_EMAIL: "demo@example.com",
};

async function git(cwd, ...args) {
  await execFileAsync("git", [...GIT_NO_AUTO_GC, ...args], {
    cwd,
    env: { ...gitEnv(), ...DEMO_IDENTITY },
  });
}

async function seedGitRepo(dir, { readme, files, commitMessages }) {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await writeFile(path.join(dir, "README.md"), readme);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", commitMessages[0]);
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, relPath)), { recursive: true });
    await writeFile(path.join(dir, relPath), content);
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", commitMessages[1]);
  // Leave one tracked file modified and one new file untracked, so the Git
  // panel's Changes section has real content instead of "Working tree
  // clean".
  const [firstFile] = Object.keys(files);
  await writeFile(path.join(dir, firstFile), files[firstFile] + "\nconsole.log('debug');\n");
  await writeFile(path.join(dir, "src", "scratch.ts"), "// TODO: wire up the API client\n");
}

/**
 * Gives a seeded checkout a github.com origin (what parseGitRemote reads to
 * pick the repo the backend asks GitHub about) while keeping every git
 * operation offline: a bare clone next to the checkout stands in for the
 * remote, and a repo-local `insteadOf` rewrites the github.com URL to it, so
 * the background `git fetch` never leaves the scratch dir.
 */
async function connectOrigin(dir, name, bareRoot) {
  const bare = path.join(bareRoot, `${name}.git`);
  await mkdir(bareRoot, { recursive: true });
  await git(bareRoot, "clone", "-q", "--bare", dir, bare);
  const url = `https://github.com/${DEMO_GITHUB_OWNER}/${name}.git`;
  await git(dir, "remote", "add", "origin", url);
  await git(dir, "config", `url.${bare}.insteadOf`, url);
  await git(dir, "fetch", "-q", "origin");
  await git(dir, "branch", "-q", "--set-upstream-to=origin/main", "main");
}

// A plausible-looking agent transcript, entirely synthetic — printed with
// small delays so it looks live rather than dumped instantly.
// Single-quoted, not JSON.stringify'd (double-quoted): several transcript
// lines below contain literal `$`/backtick characters (e.g. template-literal
// snippets in the fake diffs), and bash still expands `$…`/`` ` `` inside
// double quotes — a JSON-stringified `echo "..."` line reads those as real
// parameter expansions ("bad substitution") instead of printing them
// verbatim. Single quotes disable all of that; only a literal `'` needs
// escaping, via the standard close-quote/escaped-quote/reopen-quote trick.
function shellSingleQuote(s) {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

// Once the transcript is out, the script keeps the session "working" the way
// a real agent's spinner does, by writing an SGR reset (an invisible no-op)
// every KEEPALIVE_INTERVAL_S. Without it the session falls silent after a
// sustained streak and the backend's silence watchdog (pty-manager.ts's
// SUSTAINED_SILENCE_MS, 10 s) raises a "Gone quiet — <last line>" attention
// badge, which then sits in the sidebar and the kanban's ad-hoc list of
// every later shot and through the landing loop. The interval stays under
// the backend's IDLE_THRESHOLD_MS (2 s) so the row keeps reading "Working".
export const KEEPALIVE_INTERVAL_S = 1;

// The idle session's keepalive: slow, but under the backend's 10 s
// SUSTAINED_SILENCE_MS (pty-manager.ts). A hookless `.sh` demo script is held
// to that bound, so a longer gap would depend on how the output streaks happen
// to fall. The row still reads Idle: that comes from the Stop hook's finished
// latch, not from the output going quiet.
export const IDLE_KEEPALIVE_INTERVAL_S = 8;

// `releaseFile`, when given, holds the transcript until the screenshot
// pipeline has opened the session and fitted its terminal. A resize only
// affects output printed after it lands (xterm doesn't reflow scrollback).
// Once released, the script records its PTY size so the capture can check
// the geometry the transcript printed at.
/**
 * @param {{
 *   lines: string[];
 *   releaseFile?: string;
 *   hookEvent?: { kind: string; payload?: object };
 *   exitAfter?: boolean;
 *   idle?: boolean;
 *   leadMs?: number;
 * }} options
 */
export function agentTranscriptScript({
  lines,
  releaseFile,
  hookEvent,
  exitAfter = false,
  idle = false,
  leadMs = 0,
}) {
  const hold = releaseFile
    ? `while [ ! -e ${shellSingleQuote(releaseFile)} ]; do sleep 0.1; done\n` +
      `stty size > ${shellSingleQuote(ptySizeFile(releaseFile))} 2>/dev/null || true\n`
    : "";
  // `leadMs` pauses after the release, before the first line. A recorded loop
  // is released while the page is still settling, so without it the opening
  // lines can print before the recording starts.
  const lead = leadMs > 0 ? `sleep ${(leadMs / 1000).toFixed(2)}\n` : "";
  const body = lines
    .map((l) => (l === "" ? "echo" : `echo ${shellSingleQuote(l)}`))
    .join("\nsleep 0.25\n");
  // `hookEvent` ({ kind: "Notification" | "Stop", payload }) sends the same
  // hook message a real Claude Code session's hook would, through the shipped
  // forwarder and the session's own MULLION_HOOK_* env — so the session reaches
  // Needs Attention / Idle for real instead of by a seeded flag.
  const hook = hookEvent
    ? `\n"\${MULLION_FORWARDER_NODE:-node}" "\${MULLION_FORWARDER_PATH:-}" claude-code ${hookEvent.kind} ` +
      `<<< ${shellSingleQuote(JSON.stringify(hookEvent.payload ?? {}))} >/dev/null 2>&1 || true`
    : "";
  // `exitAfter` ends the script (and so the session) once it has printed.
  // `idle` keeps the session alive with a SLOW keepalive (see
  // IDLE_KEEPALIVE_INTERVAL_S), unlike the default 1 s one that pins it to Working.
  const keepalive = exitAfter
    ? "exit 0"
    : `while :; do printf '\\033[0m'; sleep ${idle ? IDLE_KEEPALIVE_INTERVAL_S : KEEPALIVE_INTERVAL_S}; done`;
  return `#!/usr/bin/env bash\nset -u\nclear\n${hold}${lead}${body}${hook}\n${keepalive}\n`;
}

/**
 * The last non-blank line of a transcript. Once it is in the scrollback the text is complete, but not the
 * output: the script prints a blank line 0.25 s after the line before it, so a transcript that ends with
 * blank lines is still moving the cursor. Wait for `transcriptEnd` when a shot depends on where it sits.
 */
export function lastTranscriptLine(lines) {
  const last = lines.findLast((l) => l.trim() !== "");
  if (last === undefined) throw new Error("transcript has no non-blank line");
  return last;
}

/**
 * What the scrollback ends with once the whole transcript has been printed: the last non-blank line and the
 * number of line breaks after it (its own plus one per trailing blank line).
 */
export function transcriptEnd(lines) {
  const last = lastTranscriptLine(lines);
  const trailingBlanks = lines.length - 1 - lines.findLastIndex((l) => l.trim() !== "");
  return { last, lineBreaks: 1 + trailingBlanks };
}

/**
 * A pattern for the scrollback text of a finished transcript: the last non-blank line followed by every line
 * break the transcript ends with (`\r\n` from a PTY, `\n` from a file). Unanchored, so output that follows
 * the transcript (the keepalive's escape codes) does not matter.
 */
export function transcriptEndPattern(lines) {
  const { last, lineBreaks } = transcriptEnd(lines);
  return new RegExp(`${last.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\r?\\n){${lineBreaks}}`);
}

export const AUTH_TRANSCRIPT = [
  "Claude Code v2.1.0",
  "",
  "> Review the auth middleware and add rate limiting to the login route",
  "",
  "I'll look at the auth middleware first.",
  "",
  "  Read src/middleware/auth.ts",
  "  Read src/routes/login.ts",
  "",
  "Found it — the login route has no rate limiting. Adding a sliding-window",
  "limiter scoped to the IP + username pair, 5 attempts per 15 minutes.",
  "",
  "  Edit src/middleware/rate-limit.ts",
  "    12   export function loginRateLimit(req: Request): boolean {",
  "    13 +   const key = `${req.ip}:${req.body.username}`;",
  "    14 +   return slidingWindow.check(key, 5, 15 * 60_000);",
  "    15   }",
  "",
  "  Edit src/routes/login.ts",
  '     8   router.post("/login", async (req, res) => {',
  "     9 +   if (!loginRateLimit(req)) {",
  '    10 +     return res.status(429).json({ error: "too many attempts" });',
  "    11 +   }",
  "    12     const user = await authenticate(req.body);",
  "",
  "Running the auth test suite...",
  "  ✓ authenticates valid credentials",
  "  ✓ rejects invalid password",
  "  ✓ rate-limits after 5 failed attempts",
  "  ✓ resets the window after 15 minutes",
  "",
  "4 passed (4)",
  "",
  "Rate limiting is in place and tested. Want me to open a PR?",
  "",
];

// Deliberately short lines (well under the ~20-25 visible columns a 375px
// phone screen fits) — unlike the two transcripts above, which are fine at
// desktop width. Long lines here would run off-screen regardless of
// whether the terminal's own reflow is working correctly for a
// freshly-attached mobile client, and this script has no reliable way to
// assert that from the outside; keeping every line short sidesteps the
// question entirely rather than risking a misleading screenshot.
export const MOBILE_TRANSCRIPT = [
  "Claude Code v2.1.0",
  "",
  "> fix the flaky login test",
  "",
  "Looking at the test file.",
  "",
  "  Read auth.test.ts",
  "",
  "Found it — a race on the",
  "mock clock. Awaiting the",
  "timer flush now.",
  "",
  "  Edit auth.test.ts",
  "    12 + await flush();",
  "",
  "Running the suite...",
  "  ✓ 12 passed",
  "",
  "Fixed and green. Want a",
  "PR opened?",
  "",
];

export const ORDERS_TRANSCRIPT = [
  "Codex CLI",
  "",
  "> Add an index on orders.customer_id, queries are slow",
  "",
  "Checking the current schema...",
  "  Read db/schema.sql",
  "",
  "  Edit db/migrations/0012_add_customer_id_index.sql",
  "     1 + CREATE INDEX idx_orders_customer_id ON orders (customer_id);",
  "",
  "Migration written. Running it against the dev database...",
  "Applying migration 0012_add_customer_id_index... done (38ms)",
  "",
];

/**
 * Seeds the demo through `api` (a fetch wrapper bound to the backend) with all
 * files under `root`. The sessions it starts keep running (dtach under systemd
 * scopes) until the demo instance is torn down.
 */
/**
 * `holdTranscripts`: the aurora-web agent (fake-agent.sh) waits for
 * `authReleaseFile` (returned) before printing; see agentTranscriptScript.
 * Off for `make demo`, where nothing would ever release it (visual-kit does,
 * through visual/host-hooks.sh). `heldSessions` seeds `mobile-demo.sh` and
 * `loop-demo.sh`, held behind release files the same way, for the mobile
 * terminal still and the landing loop. Pair it with `holdTranscripts`: nothing
 * else releases them.
 * `now` (ms) is the instant the fixture tasks' timestamps count back from.
 */
export async function seedDemo({
  api,
  root,
  holdTranscripts = false,
  heldSessions = false,
  now = Date.now(),
}) {
  const scratchRoot = root;
  const scriptsDir = path.join(scratchRoot, "scripts");
  await mkdir(scriptsDir, { recursive: true });

  // --- Seed data ---------------------------------------------------------
  await seedGitRepo(path.join(scratchRoot, "aurora-web"), {
    readme: "# Aurora Web\n\nA demo project used only to generate PWA install screenshots.\n",
    files: { "src/index.ts": 'export function hello() {\n  return "hello";\n}\n' },
    commitMessages: ["Initial commit", "Add version export"],
  });
  await seedGitRepo(path.join(scratchRoot, "orbit-api"), {
    readme: "# Orbit API\n\nA demo project used only to generate PWA install screenshots.\n",
    files: { "src/index.ts": 'export const version = "1.0.0";\n' },
    commitMessages: ["Initial commit", "Bump version"],
  });
  for (const name of ["aurora-web", "orbit-api"])
    await connectOrigin(path.join(scratchRoot, name), name, `${scratchRoot}-remotes`);
  // Git depth on aurora-web: ahead/behind/gone/merged branches, a merge on
  // main, topic branches (one with a long name) for the History graph and one worktree (the "Dark mode palette" session cuts its own).
  const auroraDir = path.join(scratchRoot, "aurora-web");
  await addBranchDepth(auroraDir);
  await widenHistory(auroraDir, 4);
  await addWorktree(auroraDir, "feat/search-filters", "Add search filters");
  await writeDockControl(auroraDir, { port: DEV_SERVER_PORT, scriptDir: scriptsDir });
  // A third repo, deliberately never registered as a project below — the
  // sidebar's project-discovery panel (Sidebar.tsx's "Configure search
  // roots" empty state) needs at least one genuinely undiscovered
  // candidate under the project folders to show real "add this project" content
  // instead of an empty/unconfigured state.
  await seedGitRepo(path.join(scratchRoot, "beacon-cli"), {
    readme: "# Beacon CLI\n\nA demo project used only to generate PWA install screenshots.\n",
    files: { "src/index.ts": 'export const name = "beacon";\n' },
    commitMessages: ["Initial commit", "Add CLI entrypoint"],
  });

  // A real install always has at least one workspace; without one the
  // dashboard has nowhere to persist (or count) its tiled layout. GET seeds
  // "Default" itself on an empty table (issue #1618) — POSTing one here
  // would add a second if the browser's own first load won the race.
  await api("/api/workspaces");

  // Workspace groups for the rail's workspace picker: two with workspaces, one
  // empty (shown as a drop box), plus the ungrouped "Default" and "Scratchpad"
  // (the "No group" section). Names and colours are fixed so renders repeat.
  const seedGroups = [
    { name: "Product", color: "#4f8cff", workspaces: ["Web app", "Mobile app"] },
    { name: "Platform", color: "#3fb68b", workspaces: ["API"] },
    { name: "Experiments", color: "#e0a030", workspaces: [] },
  ];
  for (const g of seedGroups) {
    const group = await api("/api/groups", {
      method: "POST",
      body: JSON.stringify({ name: g.name, color: g.color }),
    });
    for (const name of g.workspaces) {
      const ws = await api("/api/workspaces", { method: "POST", body: JSON.stringify({ name }) });
      await api(`/api/workspaces/${ws.id}`, {
        method: "PATCH",
        body: JSON.stringify({ groupId: group.id }),
      });
    }
  }
  await api("/api/workspaces", { method: "POST", body: JSON.stringify({ name: "Scratchpad" }) });

  await api("/api/hosts/local/settings", {
    method: "PUT",
    body: JSON.stringify({ projectsRoots: [scratchRoot] }),
  });
  await api("/api/settings", {
    method: "PATCH",
    body: JSON.stringify({
      // The Tasks board's saved views (tasks-saved-views scene).
      taskBoard: {
        savedViews: [
          {
            id: "demo-startable",
            name: "Can start now",
            filters: { view: "startable" },
            groupBy: "none",
            hideDone: true,
          },
          {
            id: "demo-waiting",
            name: "Waiting for a slot",
            filters: { waitKinds: ["slot"] },
            groupBy: "project",
            hideDone: false,
          },
        ],
      },
      mcpServers: {
        docs: {
          enabled: true,
          command: "npx",
          args: ["-y", "@example/docs-mcp"],
          env: { DOCS_API_KEY: "${DOCS_API_KEY}" },
        },
        search: {
          enabled: false,
          url: "https://search.example.com/mcp",
          headers: { Authorization: "Bearer ${SEARCH_TOKEN}" },
        },
      },
    }),
  });

  // Connect "GitHub": the backend validates this against the fake's /user and
  // then reads PRs/issues for the origins above from it. The value is a
  // placeholder the fake accepts, not a credential.
  await api("/api/integrations/github/token", {
    method: "PUT",
    body: JSON.stringify({ token: "demo-placeholder" }), // pragma: allowlist secret
  });

  const auroraProject = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({ name: "aurora-web", cwd: path.join(scratchRoot, "aurora-web") }),
  });
  // POST ignores devServerUrl; only PATCH sets it.
  await api(`/api/projects/${auroraProject.id}`, {
    method: "PATCH",
    // autoApprove: for the held, approved task on the Task Master board below.
    body: JSON.stringify({ devServerUrl: String(DEV_SERVER_PORT), autoApprove: true }),
  });
  const orbitProject = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({ name: "orbit-api", cwd: path.join(scratchRoot, "orbit-api") }),
  });

  const authScriptPath = path.join(scriptsDir, "fake-agent.sh");
  const authReleaseFile = path.join(scriptsDir, "fake-agent.release");
  const ordersScriptPath = path.join(scriptsDir, "fake-agent2.sh");
  await writeFile(
    authScriptPath,
    agentTranscriptScript({
      lines: AUTH_TRANSCRIPT,
      releaseFile: holdTranscripts ? authReleaseFile : undefined,
    }),
    { mode: 0o755 },
  );
  await writeFile(ordersScriptPath, agentTranscriptScript({ lines: ORDERS_TRANSCRIPT }), {
    mode: 0o755,
  });
  const authSession = await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      projectId: auroraProject.id,
      command: authScriptPath,
      name: "Add login rate limiting",
    }),
  });
  // An agent chart (`show_html`) for that session: the dashboard announces it
  // with a chip and the "html-pane" scene opens it.
  await api("/api/demo/fixtures/html-item", {
    method: "POST",
    body: JSON.stringify({ sessionId: authSession.id }),
  });
  await api("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      command: ordersScriptPath,
      name: "Speed up orders query",
    }),
  });

  // The mobile terminal still and the landing loop each need a session whose
  // transcript waits for its own release file, so the capture releases it once
  // the right client is attached and settled. Opt-in: `make demo` would show two
  // sessions nothing can release.
  if (heldSessions) {
    for (const [name, title, lines, extra] of [
      ["mobile-demo", "mobile demo", MOBILE_TRANSCRIPT, {}],
      ["loop-demo", "Add login rate limiting", AUTH_TRANSCRIPT, { leadMs: LOOP_LEAD_MS }],
    ]) {
      const script = path.join(scriptsDir, `${name}.sh`);
      await writeFile(
        script,
        agentTranscriptScript({
          lines,
          releaseFile: path.join(scriptsDir, `${name}.release`),
          ...extra,
        }),
        { mode: 0o755 },
      );
      await api("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ projectId: auroraProject.id, command: script, name: title }),
      });
    }
  }

  // More sessions, so the kanban lanes, the notifications bell and the
  // right-sidebar origin markers have something to show. Each ends differently:
  // one asks for attention, one goes idle, one exits, and one is a hand-started
  // session on a worktree whose branch is a fake PR's head, which is what makes
  // that PR's row read "manual".
  const session = (projectId, name, lines, extra = {}, scriptOptions = {}) =>
    writeFile(
      path.join(scriptsDir, `${name.toLowerCase().replace(/\W+/g, "-")}.sh`),
      agentTranscriptScript({ lines, ...scriptOptions }),
      { mode: 0o755 },
    ).then(() =>
      api("/api/sessions", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          name,
          command: path.join(scriptsDir, `${name.toLowerCase().replace(/\W+/g, "-")}.sh`),
          ...extra,
        }),
      }),
    );
  await session(
    auroraProject.id,
    "Document the cookie lifetime",
    [
      "Claude Code v2.1.0",
      "",
      "> Document how long the session cookie lives",
      "",
      "  Read src/auth/session.ts",
      "",
    ],
    {},
    {
      hookEvent: {
        kind: "Notification",
        payload: {
          message: "Claude needs your permission to run: git push origin docs/cookie-lifetime",
        },
      },
    },
  );
  await session(
    orbitProject.id,
    "Add a health endpoint",
    [
      "Codex CLI",
      "",
      "> Expose GET /healthz",
      "",
      "  Edit src/routes/health.ts",
      "",
      "Done. /healthz returns 200 with the build version.",
      "",
    ],
    {},
    {
      idle: true,
      hookEvent: { kind: "Stop", payload: { last_assistant_message: "Added GET /healthz." } },
    },
  );
  await session(
    auroraProject.id,
    "Fix flaky login test",
    [
      "Claude Code v2.1.0",
      "",
      "> fix the flaky login test",
      "",
      "  Edit auth.test.ts",
      "  ✓ 12 passed",
      "",
      "Fixed.",
      "",
    ],
    {},
    { exitAfter: true },
  );
  // A parent with two live children, for the session-kill-cascade scene: its
  // kill controls offer "this session only" and "with its children".
  const splitParent = await session(
    auroraProject.id,
    "Split the auth refactor",
    ["Claude Code v2.1.0", "", "> Split the auth refactor across two agents", ""],
    {},
    { idle: true },
  );
  for (const name of ["Refactor token storage", "Refactor login form"]) {
    await session(
      auroraProject.id,
      name,
      ["Claude Code v2.1.0", "", `> ${name}`, ""],
      { parentSessionId: splitParent.id },
      { idle: true },
    );
  }
  // The link to the PR comes from the session's liveBranch, which only an agent
  // hook sets (here: the PostToolUse a real agent sends after `git worktree
  // add`), not from the worktree existing.
  const paletteWorktree = path.join(
    scratchRoot,
    "aurora-web",
    ".mullion-worktrees",
    "feat-dark-palette",
  );
  const paletteSession = await session(
    auroraProject.id,
    "Dark mode palette",
    ["Claude Code v2.1.0", "", "> Draft the dark palette", "", "  Edit src/ui/theme.ts", ""],
    // The PR "WIP: dark mode palette" (#15 in fake-github.mjs) has this head
    // branch; a worktree on it links the session to that PR.
    // The server cuts this branch at main's tip, so the Git panel may chip it
    // "merged" beside its open PR. Cosmetic: worktree branches are never pruned.
    // The row's title is the worktree branch (`feat/dark-palette`), not the
    // launch name: the name is not name-locked, so sessionDisplayTitle falls
    // through to worktreeBranch. Scenes select this row by that title.
    { worktree: { baseRef: "main", branchName: "feat/dark-palette" } },
    {
      hookEvent: {
        kind: "PostToolUse",
        payload: {
          tool_name: "Bash",
          tool_input: {
            command: `git worktree add ${paletteWorktree} -b feat/dark-palette main`,
          },
        },
      },
    },
  );
  // Best effort: the merge base's app may not accept `watchPr` yet.
  await api(`/api/sessions/${paletteSession.id}`, {
    method: "PATCH",
    body: JSON.stringify({ watchPr: true }),
  }).catch(() => {});

  // A second execution host, "mac-mini", so the multi-host UI renders: host
  // chips on the board and the Task Details Host picker and placement preview
  // (tasks-host-choice scene). POST /api/hosts is gone (#3535), so the row
  // comes from the demo-only fixture route: paired and approved, but it never
  // connects, and a host is reached only over the channel it dials itself, so
  // nothing ever contacts it. The projects stay pinned to this machine, so no
  // session, worktree or task placement ever targets it. Against the merge
  // base's app (visual-kit's base render) the route may not exist yet; a 404
  // there only means a single-host demo.
  const fixtureHost = await api("/api/demo/fixtures/hosts", { method: "POST", body: "{}" }).catch(
    (err) => {
      if (!String(err).includes("-> 404")) throw err;
      return null;
    },
  );
  // Issue #4016 — give "mac-mini" a per-host task worker cap, so the
  // settings-hosts scene shows one host with a limit and one ("This machine")
  // without. Best effort: the merge base's app has no such field and refuses it.
  if (fixtureHost?.host?.id) {
    await api(`/api/hosts/${encodeURIComponent(fixtureHost.host.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ maxConcurrentTasks: 2 }),
    }).catch(() => {});
  }

  // Task Master board. Backlog/ready tasks are plain REST creates. Every
  // other status is a real lifecycle transition that spins up a worker
  // session and worktree, so those come from the demo-only fixture route
  // (src/routes/demo-fixtures.ts, registered because instance.mjs sets
  // MULLION_DEMO): it inserts rows describing the state, nothing runs.
  const backlogTasks = [
    "feat(settings): add dark mode toggle",
    "fix(sessions): stabilise the flaky session-reconciler test",
    "docs(webhooks): document the retry policy",
    "refactor(github): migrate PR badge polling to WS push",
    "fix(previews): investigate slow cold-start",
    "feat(palette): add keyboard shortcut for history",
  ];
  for (const title of backlogTasks) {
    await api("/api/tasks", {
      method: "POST",
      body: JSON.stringify({ projectId: auroraProject.id, title, status: "backlog" }),
    });
  }
  await api("/api/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      title: "perf(db): speed up orders query with an index",
      body: "Priority: high",
      status: "ready",
    }),
  });

  // Task Master on, with auto-claim paused: the watcher must never spawn a
  // real worker for the demo's ready tasks.
  // A settings "on" overrides the demo env's refusal of
  // MULLION_TASK_MASTER_ENABLED, so the pause is what keeps real automation
  // out. Read it back and refuse to go on without it: a PATCH that dropped or
  // lost the pause would turn the demo into an auto-claiming instance.
  await api("/api/settings", {
    method: "PATCH",
    // maxConcurrent 1, under the fixtures' running tasks, keeps the queued
    // fixture (tasks-queued scene) waiting: dispatch must never start it.
    body: JSON.stringify({
      taskMaster: { enabled: "on", autoClaimPaused: true, maxConcurrent: 1 },
      // A model only one of the demo's hosts offers (settings-agent scenes).
      models: { tiers: { codex: { max: "gpt-6-astra" } } },
    }),
  });
  const { taskMaster } = await api("/api/settings");
  if (
    taskMaster?.enabled !== "on" ||
    taskMaster?.autoClaimPaused !== true ||
    taskMaster?.maxConcurrent !== 1
  )
    throw new Error("demo seed: Task Master must be on with auto-claim paused and one worker slot");

  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const issueUrl = (repo, n) => `https://github.com/${DEMO_GITHUB_OWNER}/${repo}/issues/${n}`;
  const prUrl = (repo, n) => `https://github.com/${DEMO_GITHUB_OWNER}/${repo}/pull/${n}`;
  // The issue/PR numbers match scripts/demo/fake-github.mjs, so the rows in
  // the GitHub tab carry Task Master markers and the Tasks tab links through.
  await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: auroraProject.id,
      tasks: [
        {
          title: "Document the session cookie lifetime",
          status: "ready",
          issueNumber: 11,
          htmlUrl: issueUrl("aurora-web", 11),
        },
        {
          // Marked "Do next": the card above it reads "Needed for #13".
          title: "Publish the session policy page",
          status: "ready",
          issueNumber: 13,
          htmlUrl: issueUrl("aurora-web", 13),
          doNextAt: ago(3),
          dependencyCount: 1,
          blockedBy: JSON.stringify([
            {
              owner: DEMO_GITHUB_OWNER,
              repo: "aurora-web",
              number: 11,
              title: "Document the session cookie lifetime",
              htmlUrl: issueUrl("aurora-web", 11),
            },
          ]),
          blockedByCheckedAt: ago(0),
        },
        {
          title: "Add rate limiting to the login route",
          status: "in_progress",
          issueNumber: 10,
          htmlUrl: issueUrl("aurora-web", 10),
          prNumber: 12,
          prUrl: prUrl("aurora-web", 12),
          branchName: "feat/login-rate-limit",
          agent: "claude",
          claimedAt: ago(110),
          startedAt: ago(105),
          // One continuation typed since the claim: the board card's
          // "Nudged the worker to continue (1/2)" note (#3179, kanban scene).
          nudgeCount: 1,
          lastNudgedAt: ago(4),
        },
        {
          // Queued, waiting for the one worker slot (tasks-queued scene).
          title: "feat(auth): Expire idle sessions after a week",
          status: "ready",
          queuedAt: ago(2),
        },
        {
          title: "Cache the session lookup",
          status: "reviewing",
          prNumber: 17,
          prUrl: prUrl("aurora-web", 17),
          branchName: "perf/session-cache",
          agent: "claude",
          claimedAt: ago(70),
          startedAt: ago(65),
          reviewingAt: ago(10),
        },
        {
          title: "Fix focus loss in the login form",
          status: "reviewing",
          issueNumber: 7,
          htmlUrl: issueUrl("aurora-web", 7),
          prNumber: 14,
          prUrl: prUrl("aurora-web", 14),
          branchName: "fix/login-focus",
          agent: "claude",
          claimedAt: ago(300),
          startedAt: ago(295),
          reviewingAt: ago(40),
          lastReviewVerdict: "approved",
          lastReviewVerdictAt: ago(20),
          reviewRunId: "demo-run-1",
          reviewRunIngestedId: "demo-run-1",
          reviewFindings:
            "## Round 1\n\nApproved. The focus handling matches the other form fields.",
          // aurora-web auto-approves: this keeps the card waiting on a human.
          lastReviewUnfinished: true,
        },
        {
          // Approved, and held by auto-approve: fake-github answers 403 for
          // this PR's check runs, so the live sweep records the same reason.
          title: "Show the last sign-in time on the account page",
          status: "reviewing",
          prNumber: 26,
          prUrl: prUrl("aurora-web", 26),
          branchName: "feat/last-sign-in",
          agent: "claude",
          claimedAt: ago(240),
          startedAt: ago(235),
          reviewingAt: ago(35),
          lastReviewVerdict: "approved",
          lastReviewVerdictAt: ago(18),
          reviewRunId: "demo-run-2",
          reviewRunIngestedId: "demo-run-2",
          reviewFindings: "## Round 1\n\nApproved.",
          autoApproveHold: "check-runs-unreadable",
        },
        {
          // "Changes or rebase" in Reviewing (tasks-groups scenes).
          title: "fix(auth): Lock the account after repeated failures",
          status: "reviewing",
          branchName: "fix/account-lockout",
          agent: "claude",
          claimedAt: ago(180),
          startedAt: ago(175),
          reviewingAt: ago(15),
          lastReviewVerdict: "changes-requested",
          lastReviewVerdictAt: ago(8),
          reviewFindings: "## Round 1\n\nChanges requested: the lockout never expires.",
        },
        {
          // "Waiting for CI or merge": approved, and fake-github keeps this
          // PR's CI running, so the live sweep records the same hold.
          title: "feat(auth): Email a notice after a password change",
          status: "reviewing",
          prNumber: 27,
          prUrl: prUrl("aurora-web", 27),
          branchName: "feat/password-notice",
          agent: "claude",
          claimedAt: ago(200),
          startedAt: ago(195),
          reviewingAt: ago(25),
          lastReviewVerdict: "approved",
          lastReviewVerdictAt: ago(12),
          reviewRunId: "demo-run-3",
          reviewRunIngestedId: "demo-run-3",
          reviewFindings: "## Round 1\n\nApproved.",
          autoApproveHold: "ci-pending",
        },
        {
          // "On hold" in Ready: a dependency GitHub counts but nobody has read
          // yet (fake-github lists no issue 16, so nothing resolves it).
          title: "feat(auth): Remember the last used sign-in method",
          status: "ready",
          issueNumber: 16,
          htmlUrl: issueUrl("aurora-web", 16),
          dependencyCount: 1,
          // Far ahead, so the watcher never reads it as due for a re-check.
          blockedByCheckedAt: "2099-01-01T00:00:00Z",
        },
        {
          title: "refactor(uiux): Rework the settings page layout",
          status: "failed",
          prNumber: 18,
          prUrl: prUrl("aurora-web", 18),
          branchName: "feat/settings-layout",
          agent: "claude",
          claimedAt: ago(1600),
          startedAt: ago(1590),
          failureReason: "The worker used up its 45 minute budget",
        },
        {
          title: "Dark mode: low contrast on disabled buttons",
          status: "done",
          issueNumber: 9,
          htmlUrl: issueUrl("aurora-web", 9),
          mergeError: "required check failing on main",
          completedAt: ago(200),
        },
        {
          // Approved, and a required check blocks the merge (tasks-pr-blocked
          // scene). fake-github has no PR 36, so the sweep leaves the note.
          title: "Sanitise the avatar upload file name",
          status: "done",
          prNumber: 36,
          prUrl: prUrl("aurora-web", 36),
          branchName: "fix/avatar-file-name",
          agent: "claude",
          claimedAt: ago(350),
          startedAt: ago(345),
          completedAt: ago(45),
          prBlockedNote: "CodeQL: 1 new alert including 1 critical severity security vulnerability",
          prBlockedKind: "code-scanning",
        },
        {
          // Its issue was closed by a PR stacked on it, so its own PR was
          // closed with nothing left (tasks-merge-pending scene).
          title: "Show the session count on the project row",
          status: "done",
          issueNumber: 33,
          htmlUrl: issueUrl("aurora-web", 33),
          prNumber: 34,
          prUrl: prUrl("aurora-web", 34),
          branchName: "feat/session-count",
          agent: "claude",
          claimedAt: ago(500),
          startedAt: ago(495),
          completedAt: ago(60),
          endedSupersededAt: ago(60),
          supersededByPrNumber: 35,
          supersededLeftoverFiles: 0,
        },
        {
          // Approved, PR open, merge requested and not yet landed: the task
          // sidebar's merge-pending actions (tasks-merge-pending scene).
          title: "Tighten the session cookie flags",
          status: "done",
          issueNumber: 12,
          htmlUrl: issueUrl("aurora-web", 12),
          prNumber: 19,
          prUrl: prUrl("aurora-web", 19),
          branchName: "fix/cookie-flags",
          agent: "claude",
          claimedAt: ago(400),
          startedAt: ago(395),
          completedAt: ago(30),
          mergeRequestedAt: ago(25),
          // The fake GitHub has no PR 19, so the merge sweep records this very
          // error on its first pass; seeding it keeps the scene from racing it.
          mergeError:
            'Merge attempt failed: GitHub API error (HTTP 404) for GET /repos/acme/aurora-web/pulls/19: {"message":"Not Found"}',
        },
      ],
    }),
  });
  await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "Orders list is slow with more than 10k rows",
          status: "in_progress",
          issueNumber: 3,
          htmlUrl: issueUrl("orbit-api", 3),
          prNumber: 5,
          prUrl: prUrl("orbit-api", 5),
          branchName: "perf/orders-query",
          agent: "claude",
          claimedAt: ago(80),
          startedAt: ago(75),
          // An epic and a chosen remote host: with its PR and the task it blocks,
          // the fullest card there is (fold-tasks-board-cards scene). fake-github
          // gives issue 3 the same parent, so the issue sync keeps it.
          parentIssueNumber: 15,
          parentIssueRepo: `${DEMO_GITHUB_OWNER}/orbit-api`,
          parentIssueTitle: "Make the orders API fast",
          ...(fixtureHost?.host?.id && { hostOverride: fixtureHost.host.id }),
          // A held workflow push, for the tasks-workflow-approval scene.
          workflowChange: JSON.stringify({
            sha: "0123456789abcdef0123456789abcdef01234567", // pragma: allowlist secret
            files: [".github/workflows/ci-cd.yml"],
          }),
        },
        {
          // Blocked by the task above: its card reads "Unblocks 1" and the
          // Filter menu counts one task waiting for a blocker. fake-github serves
          // this blocker (BLOCKED_BY) but lists no issue 8, so the issue sync
          // leaves this row alone.
          title: "feat(export): Paginate the orders export",
          status: "ready",
          issueNumber: 8,
          htmlUrl: issueUrl("orbit-api", 8),
          // Claimed while blocked: "Starts by itself once clear".
          queuedAt: ago(4),
          dependencyCount: 1,
          blockedBy: JSON.stringify([
            {
              owner: DEMO_GITHUB_OWNER,
              repo: "orbit-api",
              number: 3,
              title: "Orders list is slow with >10k rows",
              htmlUrl: issueUrl("orbit-api", 3),
            },
          ]),
          blockedByCheckedAt: ago(0),
        },
        // An epic with one Ready and one Backlog task (tasks-epic-next scene).
        // fake-github lists no issue 31 or 32, so the issue sync leaves them alone.
        {
          title: "feat(export): Stream large exports to disk",
          status: "ready",
          issueNumber: 31,
          htmlUrl: issueUrl("orbit-api", 31),
          parentIssueNumber: 30,
          parentIssueRepo: `${DEMO_GITHUB_OWNER}/orbit-api`,
          parentIssueTitle: "Faster order exports",
        },
        {
          title: "feat(export): Show export progress",
          status: "backlog",
          issueNumber: 32,
          htmlUrl: issueUrl("orbit-api", 32),
          parentIssueNumber: 30,
          parentIssueRepo: `${DEMO_GITHUB_OWNER}/orbit-api`,
          parentIssueTitle: "Faster order exports",
        },
      ],
    }),
  });
  // The rest of the Ready groups (tasks-one-queue scene): a project with
  // auto-claim off, a claimed task whose host is full, and continued work.
  await api(`/api/projects/${orbitProject.id}`, {
    method: "PATCH",
    body: JSON.stringify({ autoClaim: false }),
  });
  await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "feat(export): Offer CSV next to JSON",
          status: "ready",
          queuedAt: ago(1),
          failureReason: "Waiting for a free worker slot on desktop",
        },
      ],
    }),
  });
  // Best effort: the merge base's app has no `resumeQueued` fixture field.
  await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "fix(export): Resume an interrupted export",
          status: "ready",
          resumeQueued: true,
          branchName: "fix/export-resume",
        },
      ],
    }),
  }).catch(() => {});
  // A running task whose worker's setup run failed (tasks-setup-failed
  // scene). Archived, so no other scene's board or lists show it.
  const setupRun = await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "feat(export): Compress the orders export",
          status: "in_progress",
          agent: "claude",
          branchName: "feat/export-gzip",
          archivedAt: ago(1),
        },
      ],
    }),
  });
  // Its worker is a session of its own, made only where the app can link it
  // to the task: a linked session leaves the sidebar, and an unlinked one would
  // show in every other scene. An app with the route refuses the empty probe
  // with 400; the merge base has no such route.
  const canLinkSetupRun = await api("/api/demo/fixtures/setup-failed", {
    method: "POST",
    body: "{}",
  }).then(
    () => false,
    (err) => String(err).includes("-> 400"),
  );
  if (canLinkSetupRun) {
    const setupWorker = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        projectId: orbitProject.id,
        command: ordersScriptPath,
        name: "Compress the orders export",
      }),
    });
    await api("/api/demo/fixtures/setup-failed", {
      method: "POST",
      body: JSON.stringify({ taskId: setupRun.tasks?.[0]?.id, sessionId: setupWorker.id }),
    });
  }

  // A task running on the second provider (tasks-provider-fallback scene).
  // Archived, like the two around it. Best effort: the merge base's app has no
  // `providerSwitch` fixture field.
  const change = {
    from: "claude",
    to: "codex",
    cause: "limit",
    until: new Date(now + 3 * 60 * 60_000).toISOString(),
    tier: "high",
  };
  await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "feat(export): Stream large order exports",
          status: "in_progress",
          branchName: "feat/export-stream",
          providerSwitch: JSON.stringify({ change, outs: {} }),
          archivedAt: ago(1),
        },
      ],
    }),
  }).catch(() => {});

  // A review held at the reviewer's usage limit (tasks-reviewer-limited
  // scene). Archived, so only a view that shows archived tasks lists it.
  const limited = await api("/api/demo/fixtures/tasks", {
    method: "POST",
    body: JSON.stringify({
      projectId: orbitProject.id,
      tasks: [
        {
          title: "fix(export): Keep the column order in exported orders",
          status: "reviewing",
          agent: "claude",
          branchName: "fix/export-columns",
          reviewingAt: ago(20),
          archivedAt: ago(1),
        },
      ],
    }),
  });
  // The merge base's app has no such route.
  await api("/api/demo/fixtures/reviewer-limited", {
    method: "POST",
    body: JSON.stringify({ taskId: limited.tasks?.[0]?.id, resetAt: ago(-342) }),
  }).catch((err) => {
    if (!String(err).includes("-> 404")) throw err;
  });

  // One project ahead of the others, and one epic marked "Do next" (auto-claim
  // is paused, so the mark queues nothing). The merge base's app has neither:
  // it refuses the field and has no such route.
  await api(`/api/projects/${orbitProject.id}`, {
    method: "PATCH",
    body: JSON.stringify({ priority: "high" }),
  }).catch((err) => {
    if (!String(err).includes("-> 400")) throw err;
  });
  await api("/api/epic-marks", {
    method: "POST",
    body: JSON.stringify({ repo: `${DEMO_GITHUB_OWNER}/orbit-api`, number: 30 }),
  }).catch((err) => {
    if (!String(err).includes("-> 404")) throw err;
  });

  // Merged tasks for the stats page (tasks-stats scenes), archived so the board
  // does not list them. Like the devices below, a 404 is the merge base's app.
  await api("/api/demo/fixtures/stats", {
    method: "POST",
    body: JSON.stringify({ projectId: auroraProject.id }),
  }).catch((err) => {
    if (!String(err).includes("-> 404")) throw err;
  });

  // Settings → Devices: an Android emulator, a physical phone and an iOS
  // Simulator. The demo has no adb or Xcode; the backend answers the hosts and
  // simulator routes from fixtures when MULLION_DEMO is set (settings-devices scene).
  // visual-kit renders the base with THIS seed against the merge base's app, which
  // has no such route yet: a 404 there only means there are no device fixtures.
  await api("/api/demo/fixtures/devices", { method: "POST", body: "{}" }).catch((err) => {
    if (!String(err).includes("-> 404")) throw err;
  });

  return { scratchRoot, scriptsDir, auroraProject, orbitProject, authReleaseFile };
}
