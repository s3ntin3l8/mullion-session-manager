# Disk cleanup

Settings → Storage → Disk cleanup frees space the host accumulates around
Mullion. It has a **safe** and an **aggressive** button; each tier below says
what it does in which. Every figure shown beforehand is an estimate, and
every removal re-checks the entry right before deleting it, so something that
started being used between the preview and the click is left alone.

The backend lives in `src/routes/system-resources.ts`; each tier is its own
service. Everything here is local to the machine the Mullion server runs on.

## Running a cleanup

A cleanup can take minutes (the temp tier re-scans `/tmp` before it deletes
anything), so it is a job on the server, not a request the page waits on.
`POST /api/storage/cleanup` (`{ mode, cacheDirs?, optIns? }`) answers `202` with the job
and runs the sources one after another in the background; `GET
/api/storage/cleanup` is its status, and the page polls it every two seconds
while it runs. A reload or a second tab finds the job where it was (and its
buttons disabled), and the last finished job stays available so its result can
still be read. Only one job runs at a time (`409` otherwise).

`services/disk-cleanup-job.ts` holds the job; the route
(`routes/system-resources.ts`) decides which sources take part:

- Docker and temp files always, in either tier, unless their last measurement
  said they are unavailable (then they are listed as skipped, with the reason).
- Aggressive only: the opted-in caches (the ids the client sends **and** the
  saved settings both contain), opencode's database (skipped with a reason
  while opencode is running, can't be told, or is already compacting; left out
  entirely when there is nothing to reclaim), and stale developer worktrees
  (always, whatever the preview says, since fetching is the first thing it
  does).
- Aggressive only, Docker step: `docker volume prune --force` when
  `docker-volumes` is in **both** the request's `optIns` and the saved
  `diskCleanup.optIns` (see "Docker" below). No `optIns` in the request means
  nothing opted in runs, whatever is saved.
- Aggressive only: uninstall unused Android SDK system images when
  `android-system-images` is in **both** the request's `optIns` and the saved
  `diskCleanup.optIns` (see "Android system images" below).
- Aggressive only: the build output inside kept worktrees, per directory type,
  when that type's `worktree-<type>` id is in **both** the request's `optIns`
  and the saved `diskCleanup.optIns` (see "Build output in kept worktrees"
  below). Ticking one type never enables another.
- A source nobody has measured yet still runs: each prune re-checks its own
  safety. The measurements are never started just to make this decision.

Each source is independent: one failing (or freeing nothing) never stops the
next. When a source finishes, its held measurement is dropped, and when the
whole job finishes the page asks for fresh figures.

## How the figures are measured

Measuring can be slow (a `/tmp` with a million files takes a while even with
the walk's 16 concurrent syscalls), so no request waits for it. Each
inspection (Docker, temp files, caches, opencode, worktrees, the space report) is wrapped by
`services/measured-probe.ts`: a read starts a background run if the held
result is stale, waits about a second and a half, and otherwise answers
`state: "measuring"` with the last known figures (if any). The page polls
every two seconds while anything is measuring. At most one run per inspection
is ever in flight, `?refresh=1` (the Refresh button) joins a running one
instead of starting a second, and the freshness window (30 s for Docker,
30 minutes for the disk walks, so coming back to the page later shows figures
at once) counts from when a run _finishes_. A prune
drops the held result (and the space report's, which spans every source); a run still in flight can't be stopped, so its figure is thrown away and the next run starts only once it has ended.

Each answer carries `startedAt` (while a run is in flight) and `durationMs`
(of the run behind the figures), which is how the page shows "measuring… 1m
20s" and says that measuring carries on server-side if the page is left. Every
run is logged with its probe name and duration (`debug`, or `warn` from 10 s),
so the slow probe on a given host can be identified from the server log. In
production the disk walks are also measured once about 20 s after boot (not the
space report, which walks the whole home directory), so the first visit isn't a
cold start.

## Docker

`services/docker-storage.ts`. Safe prunes dangling images (any age), stopped
containers and unused networks older than 7 days, and build cache older than
24 hours. Aggressive drops the windows and also removes unused tagged images
(`docker system prune --all`). Volumes are not touched unless the opt-in below
is set.

The status also splits the volumes (parsed from the same `docker system df -v`
call, no extra docker invocation): **anonymous** volumes have a name of exactly
64 lowercase hex characters and are reported as unused (link count 0) or in
use; every other volume is **named** and counted as one total, in use or not.
Named volumes are never cleanup candidates. `volumes` is omitted from the
status when the verbose call fails, so "none" and "unknown" differ.

**Opt-in volume cleanup.** `diskCleanup.optIns` (settings; ids allowlisted by
`OPT_IN_IDS` in `services/cleanup-opt-ins.ts`, unknown ids dropped) holds
opt-ins for sources that are not a directory, so they cannot use `cacheDirs`.
The ids today are `docker-volumes` and `android-system-images`; the first is ticked in Settings → Storage as "Also
remove unused anonymous volumes". Like the caches it needs both sides: the
request's `optIns` and the saved settings. Unlike the caches, a request with no
`optIns` runs nothing, so a saved opt-in alone never deletes. Safe mode never
prunes volumes. When it applies, the Docker step runs exactly
`docker volume prune --force` after `system prune` (never `--all`, never
`--filter`) and adds the "Total reclaimed space" to the Docker figure. The
volumes are deleted permanently: whatever an unused, unnamed volume holds, such
as a stopped dev database, is lost.

The step is gated on `docker version --format '{{.Server.Version}}'`: only a
major version of 23 or newer runs it, because older engines' `volume prune`
also removes unused **named** volumes. A version that is older, unparsable, or
whose command fails skips the volume prune and the step's note says
`Docker volume cleanup skipped: needs Docker Engine 23+ (found <version or
unknown>)`; the rest of the Docker step is unaffected. The aggressive estimate
adds `volumes.anonymousUnused.bytes` only when the opt-in is saved and the same
gate passes (the figure follows the saved setting once the Docker probe
refreshes). The "Where the space is" report does not list Docker volumes (it
walks the home directory, and volumes live under Docker's own data root), so
they are not in its covered list.

The aggressive estimate is the larger of the summary rows' `Reclaimable` and
the sum of the per-entry sizes in `docker system df -v` (unused images,
stopped containers, unused build cache of every type). On the containerd image
store the Build Cache row's `Reclaimable` is only the private part, far below
what the prune frees, so the rows alone understate it.

## Temp files

`services/temp-storage.ts`, over the top level of `os.tmpdir()`. It only
considers entries owned by the server's user, skips anything on another
filesystem, and has a denylist of live tool caches (`tmux-*`, `ssh-*`,
`systemd-private-*`, `dbus-*`, `mullion-*` except `mullion-test-suite-*`, ...).
An entry is judged by the newest mtime anywhere in its tree: safe takes those
untouched for 7 days, aggressive for 24 hours, and aggressive also runs
`npm cache clean`.

**Sockets.** A tree that contains a unix socket with a listener is skipped
whole: a live process owns it. A socket nobody has bound (a crashed test run
leaves these behind) no longer blocks its tree. Listeners come from
`/proc/net/unix`, read once per scan and again (at most once a second) before
removals. The kernel reports a socket's path as it was bound, so a socket counts
as live if the listener table shows its path, its resolved path (bound through a
symlinked directory), or _any relative path_ that ends the same way; a relative
bind can't be mapped to a directory, so it protects every matching name. Where
the table can't be read (not Linux) every socket protects its tree, as before.

Known gap: only the server's own network namespace is visible. A listener in
another one (a container with `/tmp` bind-mounted) can't be seen, and the age
window doesn't protect an idle one, so don't bind-mount `/tmp` into a container
that keeps a long-lived listener there.

### Claude scratch under `claude-<uid>`

Claude Code keeps per-session scratch under
`claude-<uid>/<project>/<session-uuid>` and reads it back for as long as the
session lives, so mtime alone can't prove a session is finished. Liveness
comes from Claude Code's session registry (`<config dir>/sessions/<pid>.json`),
cross-checked against `/proc`:

- **Registries consulted.** The server's own config dir (`CLAUDE_CONFIG_DIR`,
  else `~/.claude`) plus the `CLAUDE_CONFIG_DIR` of every _active_ session
  that was started with its own (`sessions.env`); a session registers in its
  own config dir while the tmp dir is shared. The server's own registry
  must exist: a Claude Code too old to keep one looks the same as a missing
  one, and "no registry" must not read as "nothing is running". An extra
  dir that has gone away (or isn't a directory) just means nothing registers
  there. A config dir set any other way, such as inline in a session's launch
  command, isn't visible to Mullion; such a session is protected by the grace
  window alone.
- **Unknown means hands off.** If liveness can't be established (no `/proc`,
  an unreadable registry, an unparseable registry file whose process might
  still be running, a session whose `CLAUDE_CONFIG_DIR` is a relative path), the whole `claude-<uid>` tree is skipped, and the
  Settings page says why. An unparseable file named `<pid>.json` whose pid is
  gone is only skipped, with a warning listing the file, and the rest is
  cleaned as usual.
- **Windows.** A session that isn't running is removed after 24 hours in safe
  mode and after 10 minutes in aggressive mode, never sooner: that margin is
  what protects a session that is starting up, and the headless/SDK sessions
  that may not register at all.
- **`bundled-skills/<version>`** is removed under the same windows when no
  running session uses that Claude Code version. Versions in use come from
  the registry's `version` field and from the `claude` binaries actually
  running (`/proc/<pid>/exe`, which also covers unregistered sessions and a
  binary replaced by an upgrade). If any running session doesn't say which
  version it runs, no version dir is removed. The binary scan only
  recognises Claude Code's own `…/claude/versions/<version>` layout, so an
  unregistered session started from a different install (an npm global, say)
  isn't seen by it; that session is protected by the grace window alone.
- **Empty project dirs** are removed once they have sat empty for the same
  window, never in the pass that emptied them, so a session creating
  `proj` and then `proj/<uuid>` can't race the cleanup. `rmdir` refuses a dir
  that gained a child.
- **Loose entries**: other files and directories directly under `claude-<uid>`
  (logs, pid files, leftover work dirs) follow the general 7-day / 24-hour
  temp windows. A `*.pid` file whose process is still running is kept, and
  `emptyhome` and any project dir holding something other than session
  directories are never touched.

## Opt-in caches

`services/cache-storage.ts`. An opt-in allowlist of re-creatable caches
(Playwright browsers, Hugging Face models, pip, uv, ...), ticked in the settings
page and emptied in aggressive mode only. Most are under `~/.cache`; the
toolchain caches that live elsewhere in the home directory are listed with
`base: "home"`: the Go module cache (`~/go/pkg/mod`, default location only),
Gradle (`~/.gradle/caches`) and the Cargo registry (`~/.cargo/registry`). Emptying
Gradle's cache while a build runs can break that build. Go writes its module
files read-only, so only that cache is made writable and retried when a removal
fails with `EACCES`; symlinks are never followed or changed. The server only empties ids that
are both ticked in the stored settings and requested, so neither side can
widen the other.

**`turbo`** ("Turborepo cache") is the one project-local entry (`PROJECT_CACHE_DIRS`
in `cache-storage.ts`; every other id is relative to `~/.cache` or the home
directory). It resolves to `<cwd>/.turbo/cache` for each project on the local
host (`projects` rows only) and for each real directory directly under that
project's `.wt/`; paths come from those rows, never from the request. Other
hosts' checkouts are not reached. The inventory lists them per
checkout (`breakdown`): `totalBytes` is the whole directory, `bytes` what the
saved age limit would free, and `byAge` that figure for every limit Settings
offers (`TURBO_AGE_CHOICES_DAYS`) plus the saved one, so picking a limit updates
the estimate without re-measuring. Pruning is age-based: entries last modified more than
`diskCleanup.turboMaxAgeDays` ago (default 7; `0` = clear all) go, except any
modified within the last 10 minutes (`IN_USE_GRACE_MS`), so a running `turbo`
build is not broken. Only the children of `.turbo/cache` are removed, never
`.turbo/` itself or anything else in the project. Opt-in and aggressive-only like
the rest.

Four more were added because they grow unnoticed (#2188):

- **`gh`** (`~/.cache/gh`) and **`claude-cli-nodejs`** (`~/.cache/claude-cli-nodejs`):
  plain re-creatable caches.
- **`npm-npx`** (`~/.npm/_npx`): `npx` runs packages from here, so an entry is
  kept if any running process's command line or working directory is inside it
  (matched both as configured and with symlinks resolved, since the kernel
  reports a resolved cwd and npm's shims put a resolved path in argv), or if it
  was modified in the last 10 minutes (`npx` creates the directory before
  anything refers to it). If `/proc` can't be read, nothing is removed.
- **`trash`** (`~/.local/share/Trash`): emptied permanently, with `files/` and
  `info/` put back empty. Anything in it is unrecoverable afterwards, which is why
  it is opt-in. The status carries `permanent: true` for it, and Settings →
  Storage says under the toggles that it is the exception to "rebuilt or
  re-downloaded on next use".

Three more hold the old versions agent CLIs download and never remove:
**`claude-versions`** (`~/.local/share/claude/versions`), **`claude-remote-cli`**
(`~/.claude/remote/ccd-cli`) and **`minimax-releases`** (`~/.minimax-code/releases`).
They carry `keepNewest`, and a child is kept when any of these holds:

- it is the newest by version (the leading dotted number compared numerically,
  so `2.1.322` > `2.1.99`; the full name breaks a tie). A name with no leading
  number is never the newest and is never removed;
- a running process executes it: `/proc/<pid>/exe` resolves to the child or
  inside it. The newest is not always the one running, so this check is
  independent of the first;
- a symlink named `current`, beside the versions or one directory above them
  (`~/.minimax-code/current`), resolves to it;
- the `npm-npx` rules above apply (command line or working directory, 10-minute
  grace).

If `/proc` can't be read nothing is removed. The size shown next to each toggle
is only what ticking it would free.

## opencode's database

`services/opencode-storage.ts`. opencode keeps every session in one SQLite
file, `<XDG_DATA_HOME or ~/.local/share>/opencode/opencode.db`, with
`auto_vacuum` off, so space freed by deleted or migrated sessions is never
returned to the filesystem: the file can be many times larger than the data
in it. Aggressive cleanup compacts it with `VACUUM`, which rewrites the same
rows into a smaller file and loses nothing. The figure shown beforehand is
exact (`freelist_count × page_size`), not an estimate.

This is the one place Mullion opens a SQLite file it doesn't own for writing,
so it is deliberately narrow:

- **Only while opencode isn't running.** `VACUUM` holds the write lock for the
  whole rebuild (a minute or so for a large file), which would make opencode's
  own writes fail. Mullion looks for any process (of the server's user) with the
  database, its `-wal` or its `-shm` open (by resolved path, so a symlinked data
  dir is seen too), and skips, without error, if it finds one. It never starts
  or stops opencode. The last look is taken just before the lock: the child
  process is started first and only told to go once that check is clear, so
  nothing but a pipe write separates the two. A holder that is found is
  definitive, and the page names it (pid, binary and its bare flags: never an
  argument value, which could be a credential), so you know what to stop. If no
  holder is found but the scan couldn't look at everything (no readable
  `/proc`, or one of the user's own processes can't be listed), that counts as
  "running", never as "nobody": the Settings page says it couldn't tell and
  what it couldn't look into (for example `cannot list /proc/1234/fd
(EACCES)`), so a host where one process is unreadable (`hidepid`, a sandbox)
  can be diagnosed. A few helpers whose descriptors are never listable and
  which can't be opencode are exempt: systemd's `(sd-pam)`, the per-login `sshd`
  process (`sshd-session` on OpenSSH 9.8+, `sshd-auth` on 10.0+) and `ssh-agent`. Stop
  opencode (or its background service, or the container running it) and run the
  cleanup again.
- **Room to work.** A `VACUUM` builds the compacted copy in a temporary file
  and, in WAL mode, then writes it through the WAL, so the volume needs about
  twice the live size free (with 20% slack). The temporary file is kept on the
  database's own volume (`SQLITE_TMPDIR`) so that check is the right one;
  otherwise it refuses and says how much it needed.
- **The server keeps serving.** The `VACUUM` runs in a child `node` process,
  not in the server's own: `better-sqlite3` is synchronous, so doing it in
  process would freeze every terminal and request for the minutes it takes. It
  is killed if it runs past 30 minutes, which is safe since a `VACUUM` that
  doesn't commit changes nothing. The child gets only `PATH`, `HOME`,
  `LD_LIBRARY_PATH` and its temp dir, not the server's whole environment (a
  `NODE_OPTIONS` loader meant for the server shouldn't follow it).
- **Not a long request.** The compaction runs as part of the cleanup job, so
  no HTTP request waits on the `VACUUM`, which can take minutes on a large
  database: a reverse proxy's read timeout (nginx's `proxy_read_timeout`
  defaults to 60 s) cannot cut it off, and a reload just finds the job still
  running. While it runs, the database card shows "being compacted right now"
  (the compaction's own child process is not mistaken for opencode).
  Once it ends, `GET /api/storage/opencode` carries a `lastPrune` (output,
  `reclaimedBytes`, `error`, `finishedAt`) until the server restarts, and the
  card shows it.
- **Nothing else is changed.** No schema, pragma or row is touched: the
  database stays in WAL mode with `auto_vacuum` off, and the WAL is
  checkpointed and truncated afterwards so the file actually shrinks (if a
  reader still holds the WAL the result says so, and it shrinks at its next
  checkpoint). A failed
  `VACUUM` is atomic and leaves the database as it was.
- **Not retention.** This reclaims free pages only. Deleting old sessions is
  opencode's to do (it has no bulk or age-based command yet); see #1664.

## Where the space is

`services/space-report.ts`, `GET /api/storage/space`. A read-only report of the
biggest entries under the home directory (three levels deep, the eight biggest
children of each, the top 25 at the top), with the space outside the home
directory (and in unreadable folders) as its own line. It exists to answer
"what is using my disk?" for the space no cleanup tier handles: nothing in it
can be deleted. Entries a cleanup source owns carry a `coveredBy` label (the
opt-in caches, `~/.npm/_cacache`, opencode's data directory, developer
worktree roots, and the per-session files under `$SESSIONS_DIR`, as "session
cleanup"), which the page shows as "cleanable: …". An entry no source owns may
carry a `notCovered` hint instead, from the ordered `NOT_COVERED_HINTS` table in
`space-report.ts` (a toolchain, agent session history, application data under
`~/.config`, the Android SDK, your checkouts); the page shows it as muted text.
Entries matching no rule say nothing. A cleanup source added later registers its
own path in `spaceCovered()`. The walk stays on the
home directory's filesystem, never follows symlinks, shares the temp walks'
syscall limiter, and stops at 3 million entries (`truncated`, every figure then
a lower bound). It takes tens of seconds on a large home directory.

## Android system images

`services/android-storage.ts`, `GET /api/storage/android-images`, cleanup source
`android-images`. An opt-in (`android-system-images`, Settings → Storage → "Also
remove unused Android system images") for the aggressive tier, with the same
two-sided rule as Docker volumes: the request's `optIns` and the saved settings
must both carry it, and a request with no `optIns` runs nothing.

An image under `<DEVICE_ANDROID_SDK_ROOT>/system-images/<api>/<tag>/<abi>` is
**unreferenced** when no AVD names it. The AVDs are every `*.avd` directory and
every `<name>.ini` pointer's `path` under the SDK's AVD roots (`avdConfigRoots()`:
`~/.android/avd`, `$ANDROID_AVD_HOME`, `$ANDROID_USER_HOME/avd`,
`$ANDROID_SDK_HOME/.android/avd`); a `config.ini`'s `image.sysdir.*` lines (relative
to the SDK root, or absolute) say which image it uses. A sysdir that is only a
parent of an image folder counts as using everything below it. With no AVDs at
all, every image is unreferenced.

**Fail closed.** The source is `available: false` with the reason, and nothing
is offered or removed, when the SDK root is unset or missing, `sdkmanager`
(`DEVICE_SDKMANAGER_PATH`) is not configured or not executable, or any AVD
folder, pointer or `config.ini` cannot be read or names no image: an AVD that
cannot be read might use any image. The references are read again right before
each uninstall, so an AVD created meanwhile protects its image.

Removal is `sdkmanager --uninstall <package> --sdk_root=<root>` (the same helper
the AVD page uses), one image at a time, stopping at the first failure; the
directories are never deleted directly. The estimate and the list in Settings are
each image's disk usage. Using a removed image again means downloading it. The
"Where the space is" report marks `system-images` as cleanable ("Android system
images"), though only the unused images are removed.

## Build output in kept worktrees

`services/worktree-artifacts.ts`. Whole-worktree removal (Developer worktrees,
Isolated session worktrees) rightly skips a worktree with a live session, an
open task, or a merged branch still open in a session, yet most of its bytes
can be rebuildable output (a Rust `src-tauri/target` is several GiB). This
source empties just that output and leaves the checkout alone.

**What it can touch.** A fixed allowlist of directory names relative to a
worktree root, one opt-in id each: `target` (`worktree-target`),
`src-tauri/target` (`worktree-src-tauri-target`), `node_modules`
(`worktree-node-modules`), `.next` (`worktree-next`), `.turbo`
(`worktree-turbo`), `dist` (`worktree-dist`) and `build` (`worktree-build`).
The ids are all a client supplies (the request's `optIns`, which must also be
in the saved `diskCleanup.optIns`, as for Docker volumes); the paths are built
on the server. Aggressive tier only, never in safe mode, and an id for one type
never enables another. Everything is rebuilt by the next build or install.

The `.turbo` type overlaps the project-local `turbo` cache source for `.wt/`
worktrees (both resolve `.turbo/cache` there): the same bytes show in both
lists and are reclaimed once, but the second opt-in to run only reclaims what the
first left: after `worktree-turbo` the age-based `turbo` cache source finds
nothing, while after the `turbo` cache prune `worktree-turbo` still removes the
`.turbo` directory with whatever entries (fresh ones included) remain.

**Which worktrees.** Only the linked worktrees `git worktree list` reports
under a local project's `.mullion-worktrees/` or `.wt/` (real paths, so a
symlinked root pointing elsewhere matches nothing). Nothing outside those two
roots is discovered, and no path comes from the request.

**What is skipped**, per worktree, each time (inspection and again right before
the prune, and a last time just before each removal, so a session that starts
in between wins):

- a session row that is active in it, or a task that is not `done` and names it;
- any process whose cwd, executable or open file (or command line) is under it,
  by scanning `/proc`; an unreadable `/proc` counts as in use;
- any file under it modified within the last 10 minutes (the same grace window
  `skipInUse` caches use; directories' own mtimes don't count, so removing a
  build directory doesn't make its parent look busy);
- a worktree that is neither **idle** (no commit, and no file touched, for
  `diskCleanup.worktreeArtifactIdleDays` days; default 7, Settings → Storage)
  **nor** finished (its branch is merged or gone upstream, found as for the
  Developer worktrees tier). A finished branch ignores the idle window.

**What is skipped per directory.** It must be a real directory (not a
symlink, and no symlinked parent such as `src-tauri`), `git check-ignore -q`
must succeed for it, `git ls-files` must list nothing under it (an ignore
pattern can match a directory holding force-added files), and no mount may lie
inside it. A tracked or non-ignored directory of the same name is never
touched, and the checkout itself is never removed. Removal never follows a
symlink out of the directory.

**Reporting.** `GET /api/storage/worktree-artifacts` (a measured probe like the
others) lists, per eligible worktree, the bytes by directory type, plus the
bytes by type across all of them and one total. Settings → Storage shows it as
its own list beside "Kept session worktrees", with one toggle per type and the
idle-days field. Worktrees a skip applies to are not listed.

## Developer worktrees

`services/dev-worktrees.ts`. Every project on this host keeps its own
developer worktrees: `.wt/<slug>` (this repo's convention, see `AGENTS.md`),
`.worktrees/<slug>` (what agents pick in projects whose conventions name no
directory), and `.claude/worktrees/agent-*`, which Claude Code's isolated
sub-agents leave behind. When a session's conventions say `.wt/`, Mullion's
Claude Code adapter registers a `WorktreeCreate`/`WorktreeRemove` hook
(`src/hooks/worktree-hook.mjs`) so those sub-agent worktrees are created under
`.wt/<name>` on a `worktree-<name>` branch instead.

Each is a full checkout, usually with its own `node_modules`, a few
hundred MB apiece, and nothing removes one once its PR is merged. Aggressive
cleanup removes the ones whose work is already elsewhere. `.mullion-worktrees/`
is not touched here: Task Master owns its own, and an isolated session's are
reclaimed on their own (see [Isolated session worktrees](#isolated-session-worktrees)).

A worktree is only offered when **all** of these hold:

- Its tree is clean (no staged, unstaged or untracked changes, no conflicts).
- No session or resumable task is using it. Sessions of every project count, not
  just the repo's own: a worktree is often registered as a project of its own.
- Its `HEAD` hasn't moved for a day (its reflog), so one just created, or one
  someone pulled into this morning, is left alone.
- And one of these shows its work is elsewhere:
  - **`gone`**: its branch's upstream was deleted on the remote, which is what a
    merged PR's auto-deleted branch looks like. This is read from the last
    fetch, so the preview can only undercount; cleanup fetches each project
    first.
  - **`merged`**: for repos that don't delete branches on merge (and for
    branches pushed without tracking), GitHub reports a PR that merged exactly
    this commit into the repo's default branch. Commits added after the merge
    don't count, and neither does a merge into some other feature branch.
    Needs a GitHub remote and a token; without them this rule is skipped.
    Answers are cached for ten minutes, except a lookup that failed (rate
    limit, offline), which is simply asked again next time.
  - **`detached-merged`**: a detached `HEAD` whose commit is already in the
    default branch, so nothing names those commits that would be lost.
  - **`in-default`**: a `worktree-*` branch (the name the Claude Code worktree
    hook gives its branches) whose tip is already in the default branch, so
    nothing was committed on it. Ordinary branches never get this rule.

Removal goes through the same path as the Git panel's "remove worktree": a
clean-status check, repeated right before each removal (still clean, same
commit, same reason, still unused), then `git worktree remove`. That helper
passes `--force` to git itself once its own check has passed, so the check is
the guard, not git. **The branch is always kept**, so a commit that was never
pushed is still reachable from it. What is not kept is anything git ignores,
because it goes with the directory: `node_modules` is the point, but also a
local `.env` or editor settings in the worktree. Only local projects are
considered; a remote host's worktrees are on another machine.

The Settings preview is read from the last fetch and loads on its own, so it
never holds up the rest of the page. Aggressive cleanup asks the server to
clean up whenever it can, even when the preview is empty, because the first
thing it does is fetch each project that has developer worktrees.

**Orphaned directories** (issue #1979). A directory under one of those roots
that `git worktree list` doesn't know is listed too, as **`orphaned`**, with its
size: a worktree whose registration was pruned (`git worktree prune` after its
`gitdir` went missing), or a directory that was never a worktree. A directory
that only holds registered worktrees deeper down (`.wt/feat/` around a
registered `.wt/feat/x`) is walked into, not reported. Orphans are excluded
from automatic cleanup and its totals because nothing can tell whether they
hold work. Settings → Storage offers a confirmed **Remove**
action for one directory at a time. It deletes all files there, including
uncommitted and ignored work. Before removing it, the server checks that it is
still an unregistered orphan strictly under a local project's allowed root,
not a symlink, and not used by a session or resumable task. It repeats the
checks after measuring its size. The directory is moved to a private temporary
location and its identity checked again before deletion. If it cannot be moved
back after a refusal, the remaining files stay there and Storage displays the
recovery path. A worktree root that resolves outside the approved roots can be
listed but cannot be removed through this action. Directories containing mount
points are refused, including Linux bind mounts. Mount detection is implemented
on Linux and macOS; on Windows the action refuses until #2220 adds a safe check.
A cross-filesystem move is refused, leaving the original directory in place.

The server runs one orphan removal at a time as a background job. The POST
returns `202`, and `GET /api/storage/worktrees/remove-orphan` returns its latest
status and result, so a page reload or disconnected request can find it. The
last job result is held until the server restarts. Recovery records are stored
in Mullion's sessions data directory before the move, so they remain visible
in Storage after a restart or project deletion; they are also logged. Storage
keeps a recovery notice until it is dismissed in that browser.

Known limits: a worktree outside `.wt/`, `.worktrees/` and `.claude/worktrees/` is never
considered, orphaned or not (a sibling directory such as `../repo-wt-x` stays
invisible here; agents are nudged away from making those, see "Worktree
placement" in `docs/agent-hooks.md`), and a repo whose default branch can't be
determined (no `origin`) gets neither `merged` nor `detached-merged`.

## Task worktrees

`services/task-worktree-sweep.ts`. A finished task's worktree is removed when
the task ends. What that misses is swept shortly after boot and every 30
minutes, while Task Master is enabled, on **every host a project has a path
on**: its own and each mapped one. Dirty trees are kept, except a removal that
was cut off (a merged task whose tree has only deleted tracked files). The rules
are in [`tasks-internals.md`](tasks-internals.md#leftover-task-worktrees-2220).

## Isolated session worktrees

`services/session-worktree-reclaim.ts`. A session that runs in a worktree
Mullion cut for it — the launcher's **isolate** toggle, a child spawned with
`--isolate`, and **promote to worktree** — owns that worktree
(`.mullion-worktrees/…`, on a `mullion/…` branch). It used to be left behind
when the session ended. Mullion now removes it itself, on the host the session
ran on (a remote host included), when the session ends and again from a
periodic sweep (the first pass two minutes after boot, then every 30 minutes).
Task Master's worktrees are not these: the task reclaims its own.

It is removed only when **all** of these hold:

- No other session is working inside it — an active one, or an ended one whose
  process has not been confirmed gone (a cascade kill marks children killed
  while their agents may still be exiting there) — and the session's own
  process is confirmed gone too (a kill whose `terminate` failed still marks it
  ended; that is recorded as `still-running`).
- Its branch is **pushed** (it has an upstream it is not ahead of), its
  upstream was **deleted** (a merged PR's auto-deleted branch), or it is
  **merged** into the default branch. A session branch is created without
  tracking, so a branch pushed with a bare `git push origin <branch>` has no
  upstream and counts as unpushed: push with **`git push -u origin <branch>`**.
- Its tree is **clean**: no uncommitted or untracked changes, no merge
  conflicts. Nothing is ever forced.

**The branch is always kept**; only the directory goes, so a commit is never
lost. What git ignores (`node_modules`, a local `.env`, including one
`.worktreeinclude` copied in — see
[`sessions.md`](sessions.md#files-a-new-worktree-gets-worktreeinclude)) does
not make the tree dirty and goes with the directory.

For remote sessions, Mullion compares worktree and session paths on the owning
host, including symlink aliases and the agent-recorded launch directory when
the session row has no cwd. If that
host is unreachable, too old to resolve paths, or cannot verify a path, the
sweep defers removal; manual removal can still use its explicit force option.
During a sweep, the remote usage check has a four-second deadline; a host that
exceeds it is skipped for the rest of that pass so other hosts can proceed.
The deadline does not apply to local filesystem checks or to removal itself.

A worktree that fails a check is left in place, and the reason is recorded on
the session row as `worktreeKeptReason` (`in-use`, `still-running`, `unpushed`,
`dirty`, `conflicts`, `branch-missing`, `status-failed` or `remove-failed`), next to
`worktreeBranch`, `worktreeRepoCwd`, `worktreeLastAttemptAt` and, once removed,
`worktreeReclaimedAt`.

**Settings → Storage → Kept session worktrees** lists every one of them: the
project, the host, the path, the branch, why it was kept and when it was last
tried. Each row says what to do about it:

- `unpushed`: push with an upstream — the row has the
  `git push -u origin <branch>` to copy.
- `dirty`, `conflicts`: commit the work (and push it with `-u`) or discard it.
- `status-failed`: git status could not be read, so the tree may hold
  uncommitted work — check the worktree by hand; the sweep tries again.
- `in-use`, `still-running`: nothing; it goes once nothing runs in it.
- Any row: **Remove worktree**, for one you have decided to drop. It goes
  through the Git panel's removal route
  (`POST /api/projects/:id/git-worktree-remove`, given the session's
  `sessionId`), so it runs on the session's own host against the repository
  the worktree was cut from. It refuses while a session on the same host is active inside the
  worktree, or any session there (including its owner) has not been confirmed
  gone after ending, and on
  uncommitted changes or conflicts — each of which a second, separately
  confirmed **Force remove** overrides. The branch is kept either way, and the
  row drops off once the directory is gone.

The same fields ride on `GET /api/sessions` (`mullion session list --json`) for
scripting. The sweep retries every kept worktree, so pushing the branch or
committing the work is enough: the next pass reclaims it. A host that is
unreachable is simply tried again later; only the attempt is stamped
(`worktreeLastAttemptAt`). Each pass takes at most 100 sessions — ones never
tried first, then the least recently tried — so leftovers that cannot be
resolved (a decommissioned host, an abandoned dirty tree) rotate to the back
instead of crowding out the rest. The server log says what each pass did.

A worktree that is already gone — removed by hand, or its project moved or
deleted so that neither path is a repository any more — is counted as reclaimed;
`branch-missing` is only for a worktree that still exists but has lost its branch.

Known limits: a worktree whose session row was deleted is no longer known to
Mullion; one created before this existed is not tracked (they carry no
`worktreeBranch`); and "pushed" is judged from the branch's upstream, not from
whether some remote branch happens to contain its tip.

During orphan removal a temporary `.mullion-orphan-*` directory can appear as untracked in the project. If restoration fails it remains there with the recovery files; check the recovery notice before moving them.

## Leftover worktree folders, on any host

Some folders in a project's `.mullion-worktrees/` are never removed by
themselves: a finished task's dirty worktree, a `broken-<timestamp>-<name>`
folder a task worktree repair set aside, and a folder without a `.git` entry
that a cut-off removal or `git worktree add` left. **Settings → Storage →
Leftover worktree folders** (below "Kept session worktrees") lists them by host,
for every path a project has (its own host and `hostCwds`), agent hosts
included. A host that does not answer or is too old says so. Sizes are not
measured.

A folder something still owns is left out, and the removal asks again directly
before it deletes: a task that needs its worktree (the task worktree sweep's
check), a session worktree not yet reclaimed, a live dock or project setup
preview, an open session
handoff, or a session in it that is not confirmed ended. If that cannot be told,
the folder counts as owned.

**Remove** deletes a clean worktree or a folder without `.git`. A dirty or
conflicted worktree, one whose detached HEAD no ref contains, a `broken-*`
folder and an unreadable one are refused until **Force remove**. The branch is always kept. The host removes only a direct child
of that project's `.mullion-worktrees/`, never follows symlinks or junctions, and
refuses, also with force, a folder that holds another volume (a directory on a
different device, or on Linux and macOS a mount point) or cannot be checked for
one. It also refuses when `.mullion-worktrees` is itself a link. A folder still in use answers
"try again later". Nothing here is removed automatically
(`services/leftover-worktrees.ts`, `services/leftover-worktree-inventory.ts`).

## Per-session files under the sessions directory

`<id>.tmp/`, `<id>.opencode-config/`, `<id>.mullion-bundle/`, `<id>.hooks.json`, `<id>.mcp.json` and the
token, state, agent-guide, workflow-conventions, briefing and opencode seed
files are removed when a session terminates. Sessions that never got that far
(a crashed server, a killed host) are caught by the orphan sweep, which runs at
boot and on every reconcile tick: it treats every one of those artifacts as
belonging to the session id in its name, waits until the _newest_ of them is a
minute old, asks PtyManager whether the session is confirmed dead, and then
removes them all, and the dead master's `<id>.sock` with them (a normal
terminate stops the master through the scope backend, which removes the socket
itself; the sweep handles a master that died without doing so). A session that is alive or of unknown
state is left alone. The sweep reports a session as swept only when none of its
files remain; a stuck one is retried on the next pass.

## Mullion's own database

`services/db-compaction.ts`, run by the event-retention sweep
(`startEventRetentionSweep`, hourly). The sweep deletes `session_events` rows
but SQLite keeps the freed pages inside `app.db`, and the `-wal` file only
shrinks when something truncates it. After every tick that deleted at least one
row:

- **WAL checkpoint.** `PRAGMA wal_checkpoint(TRUNCATE)` folds the WAL back into
  the main file and truncates it to zero. If a reader holds the WAL it reports
  busy; that is logged at debug and retried on the next tick.
- **VACUUM, rarely.** Only when the free pages are at least 64 MiB **and** at
  least 25% of the file, and at most once per 24 hours (the timestamp is in
  memory, so a restart may allow one more). One log line records the size
  before and after. A `SQLITE_BUSY` is not an error: it is logged and the next
  eligible tick tries again. A failed `VACUUM` is atomic and leaves the database
  as it was.
- **What requests see.** The server has one connection to this file and
  `better-sqlite3` is synchronous, so the checkpoint or `VACUUM` runs to
  completion on the event loop: requests on that connection wait (they cannot
  interleave, so they never get a `SQLITE_BUSY` from it) and then proceed.
  That is why the `VACUUM` is gated so hard. Only another process holding a
  lock can make it busy, and for the duration of each compaction step the
  connection's `busy_timeout` is lowered from 5 s to 500 ms (restored after),
  so a foreign lock makes the compaction give up quickly instead of freezing
  the server. A `VACUUM` needs about the database's size free in temp space.
- **Not changed.** `auto_vacuum` stays off (switching it needs a one-off full
  `VACUUM`), and nothing is deleted beyond what the retention settings already
  remove.
