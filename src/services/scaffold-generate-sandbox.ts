// The bwrap sandbox for a scaffold generation turn, split out of
// scaffold-generate.ts (issue #3888) so that file stays under the line ceiling.
// Move-only: the invocation is unchanged.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentLogLabel } from "./scaffold-failure.js";
import { homeMaskArgs } from "./scaffold-sandbox-home.js";

export class UnsupportedGenerationAgentError extends Error {
  constructor(agentCommand: string) {
    super(
      `"${agentCommand}" has no non-interactive generation mode wired up yet — ` +
        `supported: claude, codex, opencode, agy`,
    );
    this.name = "UnsupportedGenerationAgentError";
  }
}

/** Per-agent argv for a single, non-interactive, read-restricted turn.
 * Every flag here is a REAL, documented flag of that CLI — `-p`/`exec`/
 * `run` are all independently confirmed against each adapter's own
 * `initialPromptArgs` comment in hook-adapters/*.ts (see this module's
 * header). What is NOT independently verified against a live binary for
 * every one of these four CLIs is that the tool-restriction flag actually
 * blocks every write path (`--allowedTools` is confirmed Claude Code
 * surface). Issue #1081's own re-check (this module's header has the full
 * detail): codex's `--sandbox read-only` is a real, accepted flag but its
 * write-blocking behavior is unverified (usage-limited account, quota
 * resets 2026-09-28); agy DOES have a `--sandbox` flag as of 1.1.27, but it
 * blocks nothing once tool calls are enabled at all (this module's header
 * has the live `echo pwned` detail) — containment for it rests entirely on
 * `wrapWithSandbox`'s bwrap wrap, same as the other three; opencode's plain
 * `run` still has no write-restriction flag at all. The worktree-isolation
 * design above is what the actual "never reaches disk" guarantee rests on
 * regardless of whether any of these flags hold in practice.
 *
 * `agy`'s own argv (issue #1130) needs two things together, not one:
 * `-p=<prompt>` — NOT `-p <prompt>` or `-p -i=<prompt>` (a previous,
 * shipped form of this function) — because agy's own flag parser treats
 * whatever token immediately follows a bare `-p` as an unrelated
 * positional, silently dropping the real prompt (agy's own error message,
 * reproduced live: `-p took "-i=..." as its prompt, so the intended prompt
 * was left as an argument and ignored`); and
 * `--dangerously-skip-permissions`, because agy auto-denies every tool
 * call in headless/print mode without it — including the read-only ones
 * this module's prompt requires (`buildGenerationPrompt`: "your entire job
 * is to READ the codebase") — confirmed live: a tool-using prompt without
 * this flag returns empty stdout, sandboxed and unsandboxed alike, so a
 * turn that merely stops erroring but still lacks this flag can complete
 * having read nothing and silently author content blind.
 *
 * Deliberately does NOT also add `--mode accept-edits`, unlike
 * `launch-plan.ts`'s SKIP_PERMISSION_FLAGS.agy entry for a different,
 * interactive, write-capable spawn path. That entry's own comment records
 * a real incident (Task Master trial 220921 / PR #743): agy has a
 * SEPARATE, sticky, global `agentMode` setting
 * (`~/.gemini/antigravity-cli/settings.json`) that
 * `--dangerously-skip-permissions` alone does NOT override, and a host
 * left in `agentMode: "plan"` silently refuses every `write_to_file` even
 * with that flag set. This module's own turn is read-only by prompt
 * design (`buildGenerationPrompt`: "Do not create, edit, or delete any
 * file"), so that failure mode should not apply here — and this was
 * checked, not merely assumed: this repo's own dev box had
 * `agentMode: "plan"` at verification time (2026-09-07,
 * test/e2e/scaffold-generate-agy.e2e.test.ts's own live run), and agy's
 * READ tool calls still succeeded under `-p=<prompt>
 * --dangerously-skip-permissions` alone — the write-refusal in the
 * `launch-plan.ts` incident is specific to write tool calls, not reads. If
 * a future change to this module's own prompt ever asks the agent to
 * write anything, this reasoning no longer holds and `--mode accept-edits`
 * would need to be re-evaluated the same way.
 *
 * `opts.sandboxed` (#2472): true only when the turn is wrapped in Mullion's
 * bwrap. Codex then runs with `--sandbox danger-full-access`, since its own
 * nested sandbox cannot start there; otherwise it keeps `--sandbox read-only`. */
// Hermes review, PR #1152 — exported (was module-private) so the exact
// argv can be pinned by a real, CI-enforced unit test rather than relying
// solely on the agy-gated e2e (test/e2e/scaffold-generate-agy.e2e.test.ts),
// which skips wherever agy isn't installed, including CI's own test-e2e
// job. Issue #1130's whole bug was a subtle argv mistake (a bare `-p`
// swallowing the next token as its own prompt) that this module's own
// mocked-spawn tests couldn't have caught either — a plain equality
// assertion on this function's return value closes that gap for any
// future accidental reorder/typo.
export function buildInvocation(
  agentCommand: string,
  prompt: string,
  opts: { sandboxed?: boolean } = {},
): { bin: string; args: string[] } {
  switch (agentCommand) {
    case "claude":
      return {
        bin: "claude",
        args: [
          "-p",
          "--allowedTools",
          "Read,Grep,Glob,Bash(git log:*),Bash(git diff:*),Bash(git show:*),Bash(find:*),Bash(ls:*)",
          "--",
          prompt,
        ],
      };
    case "codex":
      return {
        bin: "codex",
        // Inside Mullion's bwrap, codex's own bwrap-based sandbox cannot start
        // (nested bwrap: "Read-only file system"; its Landlock mode refuses
        // too: "filesystem-restricted execution requires bubblewrap"), so
        // every tool call fails while the turn still exits 0 (#2472). Mullion's
        // bwrap is the real containment (ro root, only the scratch worktree
        // writable), so codex's own sandbox is switched off there.
        args: opts.sandboxed
          ? ["exec", "--sandbox", "danger-full-access", "--", prompt]
          : ["exec", "--sandbox", "read-only", "--", prompt],
      };
    case "opencode":
      return {
        bin: "opencode",
        args: ["run", "--", prompt],
      };
    case "agy":
      return {
        bin: "agy",
        args: [`-p=${prompt}`, "--dangerously-skip-permissions"],
      };
    default:
      throw new UnsupportedGenerationAgentError(agentCommand);
  }
}

/** Result shape for `wrapWithSandbox` — deliberately the same `{ bin, args
 * }` shape `buildInvocation` returns, so a caller can treat "wrapped" and
 * "unwrapped" invocations identically. Issue #1101 (a later, stacked PR)
 * reuses this exact function for a new agent-side remote-generation-turn
 * handler — keep the first three parameters (`bin`, `args`, `worktreePath`
 * — no dependency on this module's own types) stable for that reuse; the
 * fourth (`extraWritablePaths`) is additive and defaults to empty, so a
 * caller with none can still invoke this exactly as before. */
export interface SandboxedInvocation {
  bin: string;
  args: string[];
}

/** Shared by `wrapWithSandbox` (real invocations) and
 * `buildBwrapSmokeTestInvocation` (the capability probe, and the test
 * suite's own sync gate for the live tests — see that test file) so the
 * two can never silently drift apart: a future flag change only has to
 * happen in this one place. `worktreePath` is bound with a hard `--bind`
 * (it is guaranteed to exist — `generateScaffoldContent` only ever calls
 * this after `createWorktree` succeeds — so a missing path here SHOULD be
 * a loud failure, not a silent skip). `extraWritablePaths` are bound with
 * `--bind-try` instead: these are optional, may not exist on a given host
 * (e.g. an agent CLI that has never run there yet), and a missing one
 * should never turn into a sandbox failure. Bind order matters and must
 * not be changed casually: the more specific, writable binds only
 * override the broader `--ro-bind / /` because they are listed after it —
 * bwrap applies bind mounts in argument order. Reordering would silently
 * make every bound-writable path read-only again. */
function buildBwrapBaseArgs(
  worktreePath: string,
  extraWritablePaths: string[],
  fakeHome?: string,
  homeMask: string[] = [],
): string[] {
  return [
    "--ro-bind",
    "/",
    "/",
    // Issue #2489 — hides the operator's real HOME (see scaffold-sandbox-home.ts).
    // Must stay right after the root bind and before every bind below, which
    // are re-established on top of the tmpfs.
    ...homeMask,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--bind",
    worktreePath,
    worktreePath,
    ...extraWritablePaths.flatMap((p) => ["--bind-try", p, p]),
    // When a fakeHome is provided, bind it writable and set HOME so the
    // CLI resolves all $HOME-relative writes (state dirs, credentials,
    // tmp) inside the disposable worktree instead of the operator's real
    // HOME. This is the mechanism that makes the narrowed binds actually
    // work: without it, the CLI would write to the real ~/.codex/ or
    // ~/.local/share/opencode/ regardless of what --bind-try targets.
    ...(fakeHome
      ? [
          "--bind",
          fakeHome,
          fakeHome,
          "--setenv",
          "HOME",
          fakeHome,
          // /tmp is read-only here (--ro-bind / /); point TMPDIR at a directory
          // inside the writable fake HOME instead.
          "--setenv",
          "TMPDIR",
          path.join(fakeHome, "tmp"),
        ]
      : []),
    // Own PID namespace (#3089): `--die-with-parent` alone only ties bwrap's
    // direct child to bwrap, and on bubblewrap/kernel combinations such as
    // Ubuntu 26.04 an `execFile` timeout left the inner process alive. With
    // its own PID namespace the sandbox's init dies with bwrap and the kernel
    // then kills every remaining process in the namespace. `--proc` above is
    // mounted after the unshare, so /proc matches the new namespace.
    "--unshare-pid",
    "--die-with-parent",
  ];
}

/** Per-agent extra writable binds, additive to the scratch worktree bind.
 * Issue #1081's live re-check (this module's own header) found the bare
 * worktree bind is NOT sufficient for every agent this module supports —
 * `codex` and `opencode` both write to their own state/log directories
 * under `$HOME` on every invocation and hard-fail (EROFS) if they can't,
 * even for a read-only generation turn. Verified live on a real dev
 * sandbox (2026-09-06): `codex exec` fails with "failed to initialize
 * in-process app-server client: Read-only file system" unless `~/.codex`
 * is writable; `opencode run` fails with "Unknown: FileSystem.open
 * (~/.local/share/opencode/log/opencode.log)" unless that directory is
 * writable. Both were re-verified live after adding the corresponding
 * bind below — codex proceeded to a real (rate-limited, no-cost) turn,
 * opencode proceeded to a real model call. `claude -p` needed no extra
 * bind to complete successfully (confirmed live, no `--bind-try`
 * entries) — but it is not silent about it: `strace` on that same live
 * run shows Claude Code repeatedly attempting several housekeeping
 * writes under `$HOME` (plugin-cache `.in_use` lock files, MCP
 * auth-cache, a per-run `session-env/<uuid>` directory,
 * `.claude.json`/`.claude.json.lock` atomic-rename writes) that all fail
 * silently with EROFS and are tolerated — this is "doesn't need to
 * write," not "doesn't try to." `agy`'s own PRE-EXISTING argument-parsing
 * quirk (fixed in `buildInvocation`, issue #1130) originally blocked
 * verifying its filesystem needs the same way here. Re-verified live after
 * that fix (2026-09-07, same box, same production bwrap argv `agy` runs
 * under today): `agy` also needs no extra bind — it completed cleanly
 * (exit 0, correct stdout) with the bare worktree bind alone, same
 * "doesn't need to write" class as `claude` above (22 tolerated EROFS
 * events under `~/.gemini/antigravity-cli/`: log, crashes, conversations,
 * cache, mcp, presence). This is now a verified result, not an
 * undiscovered gap.
 *
 * Be honest about the tradeoff this makes: these are directory-level binds
 * (`~/.codex`, `~/.local/share/opencode`), not narrowed to just the one
 * file each agent was observed writing — which means each agent's own
 * credential file (`~/.codex/auth.json`, `~/.local/share/opencode/
 * auth.json`) is writable inside the sandbox too, not just its log/session
 * state. A compromised or badly-behaved generation turn could corrupt the
 * operator's real, non-sandboxed codex/opencode auth on this host — a
 * genuinely smaller but real mutation surface than "the entire
 * filesystem" (the pre-#1081 baseline), not a zero one. Narrowing this
 * further (e.g. bind-mounting only the exact session/log file each CLI
 * needs) was deliberately not attempted: opencode's own session state
 * lives in `opencode.db` (confirmed via file mtime, not just the log
 * directory the first error message named), so a log-only bind would
 * likely just move the EROFS failure rather than remove it, and codex's
 * mid-turn (not just startup) write behavior can't be verified further
 * until its rate limit resets (2026-09-28, see this module's header) —
 * so a narrower bind can't be verified either. Tracked as real follow-up
 * work, not silently accepted scope creep (issue #1131).
 *
 * Issue #1131's eventual write-surface audit must NOT narrow these binds
 * by simply shadowing the credential file read-only (e.g. keeping the
 * directory `--bind-try` and adding a later, more-specific `--ro-bind-try`
 * over just the credential file). That was prototyped: it works
 * mechanically (opencode completed a real turn with `auth.json`
 * read-only), but both CLIs rotate their own credentials in place —
 * `~/.codex/auth.json` carries `tokens.refresh_token` + `last_refresh`,
 * and `~/.local/share/opencode/auth.json` carries an OAuth provider entry
 * with `refresh`/`access`/`expires` — so a read-only credential file
 * breaks the agent the first time its access token expires mid-turn: a
 * "works for two weeks, then breaks for everyone at once" failure. Any
 * narrower bind the audit lands on must leave the credential file
 * writable.
 *
 * Issue #1131's strace audit (2026-09-15) narrowed these from whole-
 * directory binds to the minimal file set each agent actually writes to
 * during a non-interactive generation turn. The audit found:
 *
 * codex writes to: `queue_1.sqlite` + WAL, `state_5.sqlite` + WAL,
 * `cache/remote_plugin_catalog/` (temp files), `thread-writer-locks/`
 * (coordination lock), `sessions/<date>/rollout-*.jsonl` (session
 * rollout), and unlinks `shell_snapshots/`, `*-sqlite-shm`,
 * `*-sqlite-wal` for cleanup. It does NOT write to `auth.json` (read-
 * only during generation), `config.toml`, `hooks.json`, or `skills/`.
 *
 * opencode writes to: `log/opencode.log`, `opencode.db` + WAL + SHM,
 * `snapshot/<hash>/` (git snapshot data). It does NOT write to
 * `auth.json` (read-only during generation), `account.json`, or
 * `mcp-auth.json`.
 *
 * Both CLIs' credential files (`auth.json`) MUST remain writable for
 * token rotation even though they're not written during a typical
 * generation turn — an access token expiring mid-turn triggers an
 * in-place credential update. */
export type AgentSandboxWritablePaths = { dirs: string[]; files: string[] };

export function agentSandboxWritablePaths(
  agentCommand: string,
  homeOverride?: string,
): AgentSandboxWritablePaths {
  const home = homeOverride ?? os.homedir();
  switch (agentCommand) {
    case "codex": {
      const codexHome = path.join(home, ".codex");
      return {
        dirs: [
          path.join(codexHome, "cache", "remote_plugin_catalog"),
          path.join(codexHome, "thread-writer-locks"),
          // sessions/<date>/rollout-*.jsonl — dynamic date subdirectories
          // created by codex at runtime; bwrap lacks glob support, so the
          // parent dir is the narrowest practical bind.
          path.join(codexHome, "sessions"),
          // sqlite files experience unlink+recreate cycles (journal, tmp)
          // that break under single-file --bind-try: unlinking detaches
          // the source inode, and recreate lands on the read-only rootfs.
          // Binding the parent dir is the narrowest option that survives
          // this pattern while still excluding config.toml, hooks.json,
          // and skills/.
          codexHome,
        ],
        files: [path.join(codexHome, "auth.json")],
      };
    }
    case "opencode": {
      const opencodeData = path.join(home, ".local", "share", "opencode");
      return {
        dirs: [
          path.join(opencodeData, "log"),
          // snapshot/<hash>/ — dynamic hash subdirectories created by
          // opencode at runtime; same dir-level bind rationale as codex's
          // sessions/ above.
          path.join(opencodeData, "snapshot"),
          // repos/ — created on first run; discovered via narrowed-set
          // live test (the original strace ran under the wide dir bind
          // where this directory already existed).
          path.join(opencodeData, "repos"),
        ],
        files: [
          path.join(opencodeData, "opencode.db"),
          path.join(opencodeData, "opencode.db-wal"),
          path.join(opencodeData, "opencode.db-shm"),
          path.join(opencodeData, "auth.json"),
        ],
      };
    }
    case "claude": {
      // Claude Code's OAuth login. Without it the sandboxed turn starts logged
      // out ("Not logged in · Please run /login", exit 1). Only this one file is
      // seeded: the operator's real ~/.claude (settings, hooks, session
      // history) is never bound into the sandbox.
      return { dirs: [], files: [path.join(home, ".claude", ".credentials.json")] };
    }
    default:
      return { dirs: [], files: [] };
  }
}

/** `wrapWithSandbox`'s `extraWritablePaths` are bound with `--bind-try`
 * (see `buildBwrapBaseArgs`'s own comment), which bwrap defines as
 * skipping the bind ENTIRELY when the source is missing — it does not
 * create anything. That is correct for a path that has never existed and
 * never will, but WRONG for these specific per-agent state directories: a
 * freshly provisioned host (or one where this particular agent has simply
 * never run before) genuinely has no `~/.codex`/`~/.local/share/opencode`
 * yet, `--bind-try` would then silently skip the bind, and the directory
 * would stay read-only under the broader `--ro-bind / /` — so the very
 * first `mkdir`/write codex or opencode does there fails with EROFS all
 * over again, on exactly the hosts where the fix in
 * `agentSandboxWritablePaths` was supposed to help most. Called before
 * `wrapWithSandbox` so the path is guaranteed to exist by the time bwrap's
 * `--bind-try` runs. Best-effort (`mkdirSync`'s own error is swallowed,
 * not surfaced) — if directory creation somehow still fails (e.g. a
 * permissions oddity unrelated to sandboxing), the behavior degrades to
 * exactly the pre-existing `--bind-try`-skips-a-missing-path case, not a
 * new failure mode.
 *
 * `mkdirSync` and `writeFileSync` here are filesystem-write sinks, and
 * every path reaching them comes from `agentSandboxWritablePaths(fakeHome)`
 * — a hardcoded literal subpath under the disposable HOME, whose own root
 * derives from the scratch worktree path (CodeQL js/path-injection, alert
 * #302). `root` enforces that containment at the sink itself: each entry
 * is `path.resolve`d and skipped unless it sits strictly inside `root`, so
 * a future entry that escaped the disposable HOME (an absolute literal, a
 * `..` segment) is dropped rather than created on the real filesystem.
 *
 * Issue #1131 narrowed `agentSandboxWritablePaths` from whole-directory
 * binds to specific files (e.g. `opencode.db`, `auth.json`) and
 * subdirectories (e.g. `log/`, `snapshot/`). This function now handles
 * both: directories via `mkdirSync(p, { recursive: true })` (unchanged),
 * and files via `mkdirSync` on the parent directory + `writeFileSync` to
 * create an empty file if missing. The file MUST be created (not just the
 * parent dir) because `--bind-try` binds the exact source path — if the
 * source file doesn't exist, the bind is skipped entirely, and the
 * destination stays read-only under `--ro-bind / /`. Creating an empty
 * file is safe: the agent CLI will overwrite it on first write. */
export function ensureSandboxWritablePathsExist(
  paths: { dirs: string[]; files: string[] },
  root: string,
): void {
  const rootPrefix = path.resolve(root) + path.sep;
  for (const entry of paths.dirs) {
    const p = path.resolve(entry);
    if (!p.startsWith(rootPrefix)) continue;
    try {
      fs.mkdirSync(p, { recursive: true });
    } catch {
      // Best-effort — see this function's own comment.
    }
  }
  for (const entry of paths.files) {
    const p = path.resolve(entry);
    if (!p.startsWith(rootPrefix)) continue;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      // A symlink checked out of the repo must not redirect the placeholder.
      if (!resolvesInside(root, path.dirname(p))) continue;
      // createFile if missing — not writeFileSync (which would clobber
      // existing content). `wx` fails with EEXIST if the file already
      // exists, which is the desired outcome.
      fs.writeFileSync(p, "", { flag: "wx" });
    } catch {
      // Best-effort — same degradation as the dir case above.
    }
  }
}

/** True when `dir`, with every symlink resolved, is still inside `root`. */
function resolvesInside(root: string, dir: string): boolean {
  try {
    const realRoot = fs.realpathSync(root);
    const realDir = fs.realpathSync(dir);
    return realDir === realRoot || realDir.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

/** The credential files `createAgentSandboxHome` seeds into the disposable
 * HOME and `persistAgentSandboxAuth` copies back (codex/opencode `auth.json`,
 * claude `.credentials.json`). */
function isSeededCredentialFile(file: string): boolean {
  const base = path.basename(file);
  return base === "auth.json" || base === ".credentials.json";
}

/** Every account identifier in a parsed credential file, with where it sits:
 * codex's `tokens.account_id`, opencode's per-provider `accountId`, claude's
 * `organizationUuid`. */
function accountIds(doc: unknown, at = ""): string[] {
  if (typeof doc !== "object" || doc === null) return [];
  return Object.entries(doc).flatMap(([key, value]) =>
    ["account_id", "accountId", "organizationUuid"].includes(key)
      ? [JSON.stringify([at, key, value])]
      : accountIds(value, `${at}/${key}`),
  );
}

/** Creates a disposable HOME directory inside the scratch worktree for a
 * sandboxed generation turn, seeding it with only the files the CLI needs
 * to write to. The operator's real ~/.codex or ~/.local/share/opencode
 * is never mounted inside the sandbox — all writes land here instead.
 *
 * This is the mechanism that makes the narrowed binds actually protect
 * the operator's state: without a fake HOME, the CLI resolves all
 * $HOME-relative writes to the real HOME regardless of what
 * `--bind-try` targets are specified.
 *
 * Returns the fake HOME path and the writable paths (dirs + files)
 * relative to it, ready for `ensureSandboxWritablePathsExist` and
 * `wrapWithSandbox`.
 *
 * CodeQL's js/path-injection flags `worktreePath` here (the same
 * "real mitigation, not a CodeQL-recognized sanitizer shape" pattern
 * documented at defaultSpawnGenerationTurn's own comment, lines
 * 1036-1049): `worktreePath` is always `cwd` from
 * `defaultSpawnGenerationTurn`, which is the scratch generation worktree
 * from `createWorktree` — never user-controlled; the only
 * request-derived input is `slug`, gated by `isValidScaffoldSlug` at the
 * route boundary. All paths here are `path.join(worktreePath,
 * ".agent-home")` + hardcoded literal subpaths from
 * `agentSandboxWritablePaths`, which itself joins a home override with
 * hardcoded `[A-Za-z0-9/-_]+` subpaths. Dismissed in GHAS as a false
 * positive via the Security API rather than reshaping already-verified-
 * safe code to chase a query that doesn't model manual containment
 * checks as sanitizers. */
export function createAgentSandboxHome(
  worktreePath: string,
  agentCommand: string,
): {
  fakeHome: string;
  writablePaths: { dirs: string[]; files: string[] };
  /** The credential files this call actually copied in, each with the exact
   * content it wrote. Held in memory, out of the sandboxed agent's reach. */
  seeded: Map<string, string>;
} {
  const fakeHome = path.join(worktreePath, ".agent-home");
  // MUST materialize .agent-home unconditionally — bwrap's `--bind`
  // (unlike `--bind-try`) refuses to start when its source is missing.
  // For agy the writablePaths list is empty (confirmed live to need none),
  // so ensureSandboxWritablePathsExist alone wouldn't create it and every
  // sandboxed agy turn would hard-fail at bwrap startup.
  // Best-effort: if the parent worktree doesn't exist or isn't writable
  // (e.g. in tests that pass a nonexistent cwd to exercise error paths),
  // bwrap's own spawn will surface the real failure — we don't mask it
  // here. Non-recursive for exactly that reason, and the writable-path
  // creation below is skipped unless .agent-home now exists: its own
  // `recursive: true` mkdirs would otherwise materialize a missing
  // worktree themselves and mask that failure all the same.
  // The scratch worktree is a CHECKOUT OF THE PROJECT REPO, so whatever the repo
  // tracks under `.agent-home` (a symlink, or a planted
  // `.claude/.credentials.json`) is already there. The sandbox HOME must be
  // ours alone: remove it first. rmSync does not follow a symlink, it removes
  // the link itself.
  try {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  } catch {
    // Fall through — the mkdir below / bwrap's --bind surface a real problem.
  }
  let homeReady = true;
  try {
    fs.mkdirSync(fakeHome);
  } catch {
    // Fall through — bwrap's --bind will produce the real error.
    homeReady = false;
  }
  const writablePaths = agentSandboxWritablePaths(agentCommand, fakeHome);
  // Credential files THIS call copied in. Only these are ever copied back by
  // persistAgentSandboxAuth: a file the sandbox merely contains is not ours.
  const seeded = new Map<string, string>();
  // Seed the real credentials BEFORE ensureSandboxWritablePathsExist: that call
  // creates an empty placeholder for every file in `writablePaths.files` (bwrap
  // needs a bind source), which would otherwise make the exclusive write below
  // fail with EEXIST and leave a 0-byte credential file.
  //
  // Seed from the operator's real HOME if the file exists — the CLI needs valid
  // credentials to reach its model API. If it doesn't (fresh host, or an API key
  // in the environment instead), the CLI will fail at auth, which is the correct
  // degradation; it is logged.
  const realHome = os.homedir();
  if (homeReady) {
    for (const f of writablePaths.files) {
      if (!isSeededCredentialFile(f)) continue;
      const realAuth = f.replace(fakeHome, () => realHome);
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        if (!resolvesInside(fakeHome, path.dirname(f))) continue;
        const content = fs.readFileSync(realAuth, "utf8");
        // `wx` instead of an existsSync pre-check (CodeQL
        // js/file-system-race, alert #301): no check-then-use window. The home
        // was just emptied, so nothing can be in the way.
        fs.writeFileSync(f, content, { flag: "wx", mode: 0o600 });
        seeded.set(f, content);
      } catch (err) {
        // ENOENT: the operator has no such file (fresh host, or an API key in
        // the environment). Anything else is unexpected. Either way the agent
        // starts unauthenticated, so say so.
        console.warn(
          "[scaffold-generate] no credentials seeded for %s (%s): %s",
          agentLogLabel(agentCommand),
          f.endsWith(".credentials.json") ? ".credentials.json" : "auth.json",
          String((err as NodeJS.ErrnoException).code ?? "error").replace(/[\r\n]+/g, " "),
        );
      }
    }
    ensureSandboxWritablePathsExist(writablePaths, fakeHome);
    // The sandboxed command's TMPDIR (see buildBwrapBaseArgs): /tmp is
    // read-only inside the sandbox, and tools such as `tac` (used by the nvm
    // CLI wrapper) write temp files there.
    try {
      fs.mkdirSync(path.join(fakeHome, "tmp"), { recursive: true });
    } catch {
      // Best-effort — bwrap's own spawn surfaces a real failure.
    }
  }
  return { fakeHome, writablePaths, seeded };
}

/** Copies any rotated auth.json from the disposable fake HOME back to the
 * operator's real HOME, so a provider with single-use refresh tokens (or
 * any other in-place credential rotation) sees the fresh credentials on
 * the next turn. Without this, the rotated token is discarded with the
 * scratch worktree and the operator's real auth.json keeps re-seeding the
 * same (now potentially invalidated) original token.
 *
 * `seeded` is what `createAgentSandboxHome` wrote for each file. It tells a
 * rotation by this turn apart from one by another session on the host (#4419):
 * the copy goes back only when it differs from the seed AND the real file still
 * equals the seed. If both changed, the real file is kept.
 *
 * Security: the rotated auth.json is ONLY copied back if it also passes ALL
 * of these checks:
 *   1. Parses as valid JSON
 *   2. Is a non-empty object (not array, primitive, or null)
 *   3. Preserves the real file's top-level key set — legitimate rotation
 *      changes values, never schema; this defense-in-depth check rejects
 *      a compromised turn that writes a credential-shaped but structurally
 *      different document
 *   4. Keeps every account identifier the real file carries (see
 *      `accountIds`). This catches a swapped-in login that names its own
 *      account, not a forgery that keeps the operator's identifier beside
 *      other tokens
 *
 * A compromised turn that fails any check leaves the real auth.json
 * untouched — the exact "trust nothing the sandbox produced" posture
 * this PR took for every other state file. The real auth.json stays
 * read-only from the sandbox's perspective, and only validated rotated
 * credentials propagate back.
 *
 * The write is atomic: write to `<realAuth>.tmp.<random>` and `rename`
 * to the target. A crash mid-write leaves the original real auth.json
 * intact (the .tmp is orphaned, not a corruption of the live file).
 *
 * CodeQL's js/path-injection flags `fakeHome` / `realHome` here (same
 * "real mitigation, not a CodeQL-recognized sanitizer shape" pattern as
 * the existing dismissal at defaultSpawnGenerationTurn, lines 1036-1049):
 * `fakeHome` is always `path.join(worktreePath, ".agent-home")` where
 * `worktreePath` is the scratch generation worktree from `createWorktree`
 * (validated via `isSafeAbsolutePath` + `sanitizeRefComponent`); `realHome`
 * is `os.homedir()`, hardcoded server-side; the only request-derived input
 * is `slug`, gated by `isValidScaffoldSlug` at the route boundary.
 * Dismissed in GHAS as a false positive via the Security API rather than
 * reshaping already-verified-safe code to chase a query that doesn't
 * model manual containment checks as sanitizers. */
export function persistAgentSandboxAuth(
  fakeHome: string,
  seeded: ReadonlyMap<string, string>,
): void {
  const realHome = os.homedir();
  for (const [f, seed] of seeded) {
    if (!isSeededCredentialFile(f)) continue;
    // A link in the sandbox HOME must not make this read an arbitrary file.
    if (!resolvesInside(fakeHome, path.dirname(f))) continue;
    const realAuth = f.replace(fakeHome, () => realHome);
    try {
      // Read both files first — no pre-flight existsSync check, which
      // would open a TOCTOU window (CodeQL js/file-system-race flagged
      // exactly that pattern). If either is missing, the read throws
      // and the catch skips this file.
      const sandboxed = fs.readFileSync(f, "utf8");
      const real = fs.readFileSync(realAuth, "utf8");
      if (sandboxed === seed || sandboxed === real) continue; // Nothing new
      const keep = (why: string) =>
        console.warn("[scaffold-generate] keeping the real %s: %s", path.basename(realAuth), why);
      if (real !== seed) {
        keep("it changed during the turn, and so did the sandbox copy");
        continue;
      }
      // Parse both — we need the real file's key set for shape matching.
      const parsedSandboxed: unknown = JSON.parse(sandboxed);
      const parsedReal: unknown = JSON.parse(real);
      if (
        typeof parsedSandboxed !== "object" ||
        parsedSandboxed === null ||
        Array.isArray(parsedSandboxed) ||
        Object.keys(parsedSandboxed as Record<string, unknown>).length === 0
      ) {
        // Malformed or empty — skip copy-back to avoid corrupting real auth.
        continue;
      }
      // Schema shape check: the rotated document must preserve the real
      // file's exact top-level key set. Legitimate rotation changes
      // values, never adds/removes keys; a compromised turn that writes
      // a credential-shaped but structurally different document fails
      // this check and leaves the real auth.json untouched.
      if (typeof parsedReal !== "object" || parsedReal === null || Array.isArray(parsedReal)) {
        // Real file isn't a JSON object — schema check is inapplicable,
        // skip rather than risk corrupting a non-standard layout.
        continue;
      }
      const realKeys = Object.keys(parsedReal as Record<string, unknown>).sort();
      const sandboxedKeys = Object.keys(parsedSandboxed as Record<string, unknown>).sort();
      if (
        realKeys.length !== sandboxedKeys.length ||
        !realKeys.every((k, i) => k === sandboxedKeys[i])
      ) {
        // Key set differs — skip copy-back.
        continue;
      }
      const ids = new Set(accountIds(parsedSandboxed));
      if (!accountIds(parsedReal).every((id) => ids.has(id))) {
        keep("the sandbox copy names a different account");
        continue;
      }
      // Atomic write: tmp file + rename. A crash mid-write leaves the
      // original real auth.json intact (the .tmp is orphaned, not a
      // corruption of the live file). The random suffix avoids races
      // between concurrent generation turns, which are not possible
      // today (defaultSpawnGenerationTurn is awaited per turn) but the
      // pattern is correct as a forward-compatible invariant.
      const tmpPath = `${realAuth}.tmp.${randomUUID()}`;
      fs.writeFileSync(tmpPath, sandboxed, { mode: 0o600 });
      fs.renameSync(tmpPath, realAuth);
    } catch {
      // Best-effort — copy-back failure (missing file, parse error, I/O
      // error) degrades to re-auth prompt, not a sandbox error. Clean
      // up any orphaned .tmp from a partial write.
      try {
        const dir = path.dirname(realAuth);
        for (const entry of fs.readdirSync(dir)) {
          if (entry.startsWith(`${path.basename(realAuth)}.tmp.`)) {
            fs.unlinkSync(path.join(dir, entry));
          }
        }
      } catch {
        // Best-effort cleanup — ignore.
      }
    }
  }
}

/** Given the resolved binary, its args, and the scratch worktree's
 * absolute path, returns the `bwrap`-wrapped invocation to hand to
 * `execFile` in place of the original. This is the EXACT confirmed
 * invocation from this module's own header comment:
 *
 *   bwrap --ro-bind / / --dev /dev --proc /proc --bind <worktreePath>
 *     <worktreePath> [--bind-try <extra> <extra> ...] --unshare-pid
 *     --die-with-parent
 *     -- <bin> <args...>
 *
 * `extraWritablePaths` defaults to empty so a caller that has none (e.g.
 * issue #1101's later, stacked reuse of this same function for a new
 * agent-side remote-generation-turn handler) can still call this with
 * just the original three arguments — see `SandboxedInvocation`'s own
 * comment on why that reuse matters. `--die-with-parent` is what lets
 * `execFile`'s own `timeout` kill the whole sandboxed subtree via SIGTERM
 * with no orphaned children (verified live as part of issue #1081) —
 * never drop it. Deliberately no `--unshare-net`: the agent CLI itself
 * needs network access to reach its own model API. */
export function wrapWithSandbox(
  bin: string,
  args: string[],
  worktreePath: string,
  extraWritablePaths: string[] = [],
  fakeHome?: string,
  homeMask: string[] = [],
): SandboxedInvocation {
  return {
    bin: "bwrap",
    args: [
      ...buildBwrapBaseArgs(worktreePath, extraWritablePaths, fakeHome, homeMask),
      "--",
      bin,
      ...args,
    ],
  };
}

/** Injectable probe seam — production uses `probeBwrapSmokeTest` below;
 * tests inject a fake so the cached-capability behavior can be exercised
 * without depending on this exact machine's `bwrap` availability. */
export type SandboxCapabilityProbe = () => Promise<boolean>;

/** Exported purely so the test suite's own synchronous `describeIfBwrap`
 * gate (see test/services/scaffold-generate-sandbox-probe.test.ts) can run the IDENTICAL
 * invocation this probe uses, rather than hand-duplicating a second,
 * possibly-divergent flag list that could pass or fail differently from
 * the real thing. There is no real scratch worktree at probe time, so
 * `os.tmpdir()` stands in for it — the same directory family
 * `generateScaffoldContent` already uses as `baseDir` for every scratch
 * worktree, so it is guaranteed to exist and be writable by this process
 * on every host this runs on. No `extraWritablePaths` here deliberately —
 * this probe proves the base bwrap/kernel mechanics work (bind mounts,
 * `--dev`/`--proc`, `--die-with-parent`, unprivileged user namespaces),
 * not that every per-agent path a specific CLI needs is covered; that is
 * what `agentSandboxWritablePaths` above is for, checked against reality
 * (not merely presence) the same live way — see its own comment. */
export function buildBwrapSmokeTestInvocation(): SandboxedInvocation {
  const probeBindPath = os.tmpdir();
  return {
    bin: "bwrap",
    args: [
      ...buildBwrapBaseArgs(probeBindPath, [], undefined, homeMaskArgs({ home: os.homedir() })),
      "--",
      "/bin/true",
    ],
  };
}

/** The real probe: actually runs a trivial no-op `bwrap` invocation and
 * treats a clean exit as "usable." Deliberately NOT `command -v bwrap` —
 * the real blocker in practice is the kernel's `unprivileged_userns_clone`
 * sysctl (or an equivalent AppArmor/kernel-hardening restriction), which
 * presence-on-PATH says nothing about; only actually running it proves
 * anything. */
function probeBwrapSmokeTest(): Promise<boolean> {
  const { bin, args } = buildBwrapSmokeTestInvocation();
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

/** Module-scope cache — the probe above is a real subprocess spawn, so
 * re-running it on every single `generateScaffoldContent` call would add
 * real latency to every scaffold generation turn for no benefit: bwrap's
 * usability on a given host does not change during a process's lifetime.
 * Cached as a lazily-created promise (not a plain boolean) so concurrent
 * callers during the very first check all await the same in-flight probe
 * rather than each kicking off their own. `resetSandboxCapabilityCache`
 * exists purely for tests — production code never calls it. */
let cachedCapability: Promise<boolean> | null = null;

export function resetSandboxCapabilityCache(): void {
  cachedCapability = null;
}

/** Returns whether sandboxing via `bwrap` is usable on this host, running
 * the (real or injected) smoke probe at most once per process — see the
 * module-scope cache above. On a failed probe, logs a warning naming
 * exactly what protection is being skipped and returns `false`; callers
 * are expected to fall back to today's unsandboxed `execFile` behavior
 * (graceful degrade, not a hard failure — see this module's own header for
 * why an arbitrary self-hosted host may genuinely lack a usable bwrap). */
export function isSandboxCapable(
  probe: SandboxCapabilityProbe = probeBwrapSmokeTest,
): Promise<boolean> {
  if (cachedCapability === null) {
    cachedCapability = probe()
      .catch(() => false)
      .then((usable) => {
        if (!usable) {
          console.warn(
            "[scaffold-generate] bwrap is not usable on this host (binary missing, or the " +
              "kernel/policy does not permit unprivileged user namespaces) — scaffold " +
              "generation turns will run WITHOUT process-level sandboxing; the structural " +
              "guarantee (the scratch worktree never feeds the PR pipeline directly) is the " +
              "only protection in effect until this is resolved. claude and codex retain " +
              "their own CLI-level tool restriction even unsandboxed; opencode has none " +
              "(full write/exec as the server user) and agy now refuses to run at all on " +
              "this fallback rather than doing the same (issue #1130). See " +
              "scaffold-generate.ts's own header comment for detail.",
          );
        }
        return usable;
      });
  }
  return cachedCapability;
}
