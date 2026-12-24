# Contributing

## Setup

```bash
make install          # backend deps
make install-hooks    # pre-commit + pre-push git hooks (see below — do this before your first commit)
cd frontend && npm ci
```

**On Windows** (an agent host, #1728): Node 26 and
[Git for Windows](https://gitforwindows.org/) (its Git Bash is the session
shell) — no Visual Studio / C++ build tools. A plain `npm ci` works:
`better-sqlite3` loads the N-API prebuild it ships, because `package.json`'s
`allowScripts` denies its install script (which would otherwise run
`node-gyp rebuild` and fail looking for Visual Studio), and `node-pty` ships a
`win32-x64` prebuild too (#2066). `node scripts/smoke-native.mjs` checks that
both native modules load. `make` is not needed for any of this — run the `npm`
commands directly. Building from source (`npm run build`) is the exception:
its scripts use `cp -r` and `mkdir -p`, which npm's default script shell
(cmd.exe) does not have, so point npm at Git Bash first —
`npm config set script-shell "C:\Program Files\Git\bin\bash.exe"`.

See the [Quick Start](README.md#-quick-start) in `README.md` for running the
app locally, and [`docs/architecture.md`](docs/architecture.md) for the full
architecture/layout tour.

## Developer worktrees (`.wt/`)

Isolate your own concurrent agent sessions on this codebase under `.wt/`,
e.g. `.wt/<slug>` — gitignored at the repo level. A new worktree does **not**
inherit `node_modules`: run `npm ci` at the repo root **and**
`cd frontend && npm ci` before testing or building. `make wt name=<slug>` does
all of it, off the latest `origin/main`.

Nor does it inherit gitignored files such as `.env`, without which `make dev`
in the worktree refuses to boot ("no in-process auth is configured"). `make wt`
copies what the main checkout's [`.worktreeinclude`](.worktreeinclude) lists
(today just `.env`) into the new worktree, with its file mode, and never over
a file the worktree already has; for a worktree made by hand, run
`node scripts/worktree-include.mjs .wt/<slug>`. A copied `.env` whose
`DATABASE_URL` is relative gives each worktree its **own, empty** database —
not the main checkout's data. See [`docs/sessions.md`](docs/sessions.md#files-a-new-worktree-gets-worktreeinclude)
for the rules.

- **Path exclusion:** tooling configs that glob the repo (Vitest, ESLint)
  must exclude `.wt/**` to prevent duplicate workspace runs or dependency
  collisions.
- **Commit hooks:** `.pre-commit-config.yaml` uses file-based path scopes
  (`files:`) rather than generic `types_or:`, so a hook only checks the
  workspace it actually applies to.
- **The clone's automatic gc is off** (`gc.auto 0`), because this clone is
  shared by several agents that push concurrently and a background `git gc`
  can destroy an object a concurrent write is creating
  ([#1836](https://github.com/s3ntin3l8/mullion-session-manager/issues/1836)).
  `make wt` sets it for you; `make git-safe` does it on demand and is safe to
  re-run. Loose objects then accumulate, so run `git gc` deliberately, when no
  agent is pushing.
  If the damage ever happens — a commit that will not complete, with an error
  naming a _missing_ object — `make git-doctor` reports it, and
  `make git-doctor APPLY=1` repairs it: the zero-byte objects are **moved**
  (never deleted) into a quarantine inside `.git/`, the refs are restored from
  the remote, and the affected worktree indexes are rebuilt. The rebuild
  restores exactly the paths that were staged, so an unrelated untracked file
  is never adopted — but it re-stages them from the working tree, so it
  refuses to run when the index holds content that is _not_ in the working
  tree (a partially staged file), because re-staging that would discard what
  you staged. `FORCE=1` overrides that refusal. The exit code says what
  happened: **0** the clone is whole, **1** it is still not whole, **2** it is
  whole again but some objects could not be recovered (they were never
  committed and are not on the remote, so nothing references them any more).
  So `make git-doctor APPLY=1` is usable as a health check.

## Demo instance and screenshots

`make demo` starts a throwaway Mullion (backend and Vite frontend) seeded with
demo projects, sessions and tasks, and prints its URL. Ctrl-C stops its
sessions and deletes everything it created.

The demo reports a fixed version (`DEMO_VERSION` in `scripts/demo/instance.mjs`, handed to the backend as
`MULLION_DEMO_VERSION`), not the checkout's: the toolbar prints it, so a real one would change every screenshot and
visual-check shot at each release. Its fake GitHub offers the next minor, so the update banner still shows.

Screenshots and visual checks run on [visual-kit](https://github.com/s3ntin3l8/visual-kit)
(its `CONTRACT.md` is the spec), which needs Docker: it starts `make demo`, drives
the scenes in `visual/scenes.json` in a pinned browser image, and stops the demo.
`visual/Dockerfile` pins an exact kit release on purpose (the renderer's browser and
fonts are part of every shot, so a floating tag would move them without a commit);
Dependabot's weekly `docker` entry opens the bump PR. Its visual check shows 0 changed
by construction (both sides render in the new image), so look for the shift elsewhere:
the next screenshot refresh PR (`bot/refresh-visuals`, or comment `/refresh-visuals`
after the bump merges) and the drift check's job summary on `main`, which reports a
commit that changes `visual/Dockerfile` without judging it.

Besides Docker, the demo itself needs what every Mullion session needs: `dtach` and
a running `systemd --user` manager, because each demo session is a dtach PTY in a
transient systemd scope. On a host without them (a container, macOS) the demo fails
at startup with `master bootstrap exited with code 1`. `.github/visual-setup.sh` shows
how the CI runner provides both.

| Target                                                 | What it does                                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `make screenshots`                                     | README images into `docs/screenshots/` (light and dark), plus the dark copies the PWA manifest lists in `frontend/public/screenshots/`      |
| `make screenshots-landing OUT=<dir>`                   | landing-page stills and the terminal loop, for personal-landing's `npm run assets:sync` (the loop needs `ffmpeg`)                           |
| `make visual-check [ROUTES=a,b] [BASE=ref]`            | renders the scenes tagged `check` before (merge base) and after your change into `visual/.out/check/`; `REPEAT=2` proves it repeats (below) |
| `make screenshots-audit AUDIT=YYYY-MM-<scope>-<topic>` | every form factor into `docs/audit/assets/<slug>/` (local only)                                                                             |

In CI the check also publishes `visual / health`, a separate, non-required check that goes red when a PR adds
a console error or a serious/critical axe node to any compared shot. Pixel differences stay advisory in the
sticky comment. A narrowed pull request (below) only health-checks the scenes it rendered, so the gate also runs on
every push to `main`, which renders all of them and compares with the parent commit (except when the parent's render is
no longer cached: that run compares the commit with itself, says so, and neither drift nor health judges it). It also fails when the run produced no report at all (the demo did not start) or the report has
no health verdict, so read the run log before assuming a console error. Locally, `HEALTH_GATE=1 make visual-check`
exits non-zero on a real health finding.

`REPEAT=2 make visual-check` proves the capture is deterministic: it renders the working tree twice and compares the
runs with the same tolerance. A shot that differs is a determinism failure: the launcher prints `visual-kit: not deterministic`
and names each such shot with its pixel count, and the reports are in `visual/.out/check/determinism-2/`. (The
launcher exits 4, but `make` folds every failure into exit 2, so read that message, not the status.) Run it when you change
the demo, a hook or a scene, or when a shot flips between runs. The base is rendered with the working tree's
`scripts/demo` and `scripts/git-env.mjs` (`baseHarness`), so a PR that fixes the demo harness is not compared against its
own bug. App code (`frontend/`, `src/`) comes from the merge base, so a fix there is the diff the check shows. One
seam to know: `scripts/demo/env.mjs` imports `src/cli/sun-path.mjs`, so a PR that renames one of its exports and updates
`env.mjs` leaves the base demo failing at import, and every shot then reads `new`. The same coupling shows when a PR changes the harness and the app together (the one that made the demo report a fixed version
made the base show an "update available" banner the head did not, so most shots read `changed` once): the base is the
merge base's app with the PR's harness, so read such a PR's changed shots in the report against that cause (or land the
harness change in its own PR first), and name the scenes it moves in `visual-expect`. After the merge the drift check
below compares the commit with its parent, so nothing the PR's check already showed is reported again.

These scheduled and on-demand workflows keep the images current without a local Docker (they call shared workflows in `s3ntin3l8/.github`):

- **Weekly refresh** (`visual-refresh.yml`, Mondays, or run it from the Actions tab): regenerates the README and PWA
  screenshots, and only when an image differs from `main` by more than 20 px (re-renders are never byte-identical)
  opens or updates one `chore(uiux): refresh screenshots` PR from `bot/refresh-visuals`, with a table per folder.
  Nothing else is committed: the visual check compares a pull request with its merge base, and the drift check below
  covers a change that lands on `main` without one, so there are no committed reference shots to keep current.
- **`/refresh-visuals`** (or the older `/refresh-screenshots`): comment it on a pull request (write access) and the
  refresh above runs now instead of waiting for Monday. The comment only triggers the run: it regenerates the rolling
  `bot/refresh-visuals` branch from `main`, so nothing happens to the pull request you commented on, and a fork PR's
  comment is accepted too. A commenter without write access gets a reply and a failed run.
  Each refresh also puts this command in the bot pull request's description (the shared workflow's `footer` input) so
  it is easy to remember. If a refresh is already running, the new one waits behind it, but GitHub keeps only one
  waiting run per group: a second comment while one waits replaces it, so comment once and wait for that run.
- **Expected changes:** every pull request or issue that can change code carries a
  `<!-- visual-expect: scene-a, scene-b -->` marker (scene names from `visual/scenes.json`, or `none` if no screen should
  move) in the pull request description or in the issue it closes. The first marker wins, the description before the
  issue. The visual-check comment then sorts the changed scenes into
  expected, unexpected and expected-but-unchanged; an unexpected change needs a reason in the pull request or a fix.
- **Narrowed pull requests:** a pull request's check renders only the scenes its marker names plus the smoke set
  (`smoke-routes` in `.github/workflows/visual.yml`, chosen there with the reason for each). It renders every scene when
  there is no marker, when a name in it is not a scene tagged `check`, when the pull request changes the render harness
  (`visual/scenes.json`, the hooks, `visual/Dockerfile`, or a `baseHarness`/`cacheKeyFiles` path), or comes from a fork.
  A scene left out is still checked after the merge: its pixels by the drift check below, its console errors and axe
  nodes by `visual / health` on `main`. A narrowed run adds the earlier serial check scenes by itself, so authors
  no longer need to name them or drop the marker for this reason. A scene that reads what a serial scene writes
  must itself be `"serial": true` and stay after its writer (already stated under "Parallel scenes").
- **Files behind a scene:** `visual/covers.json` maps a check scene to path patterns
  (`{"<scene>": ["<pattern>", ...]}`). A narrowed pull request that changes a matching file renders that scene too,
  whatever its marker says. The patterns are git `:(glob)` pathspecs: `*` stays within a directory, `**/` does not.
  Whoever adds a scene for one page or dialog adds its files here too. List only files that one or a few scenes show:
  leave out shared ones (`frontend/src/api/`, `store/`, `ui/`, tokens and styles) and those only the smoke scenes
  show, which stay the drift check's job. `scripts/check-visual-covers.mjs` (in `make lint` and pre-commit) fails on a
  key that is not a check scene, a pattern that matches no tracked file or only test files, and a file that adds more
  than 5 scenes, so renaming a listed file means updating the list.
- **Base cache:** every push to `main` renders that commit once and caches it as the base, and a pull request whose
  merge base is cached renders only its own side. That run also checks the commit against its parent: a changed scene that the merged PR neither showed in its visual check nor declared in `visual-expect` is drift, flagged by a red `drift` check on the commit and a comment on the PR (shots that a renderer bump, a commit changing `visual/Dockerfile`, moves are reported, not judged). Every report from a branch in this repository is published on its GitHub Pages site (`pr-<n>/`, `main/`), and the PR comment shows the changed shots with a link to it.
- **Parallel scenes:** `"workers": 3` in `visual/scenes.json` renders three shots at once against the one demo, for
  `make screenshots` and `make screenshots-audit` as much as for the visual check. Each
  parallel scene gets a workspace of its own (`beforeScene` creates it and answers the page's workspace list with it
  alone). A scene whose steps make a session print or clear its attention (opening or releasing a session), or whose
  shot shows what those change (the bell, the notifications, the session list's chips), is `"serial": true`: serial
  scenes render afterwards, one at a time in file order, and reset the workspaces as before. A new scene that opens a
  session needs `serial`, and so does a scene that shows what a serial scene changes (it must stay after its writer).
  `make visual-check REPEAT=2` proves only that the timing is stable: both captures share one order, so it cannot
  catch a reader left out of `serial`. For that, render once as committed, set `"workers": 1` in `visual/scenes.json`
  (there is no command-line switch for it), render again, compare the two, and revert.

The refresh pushes with `GITHUB_TOKEN`, so the PR's `pull_request` runs would sit at `action_required` waiting for a maintainer to
click "Approve and run"; the workflow approves them itself, only for the commit it just pushed. If checks never start
on such a PR (the reply or the run log says no held run appeared), approve them by hand in the Actions tab.

`visual/hooks.mjs` holds what a declarative scene cannot: the terminal scenes wait for
the terminal to settle, then release the demo's held transcript through
`visual/host-hooks.sh` (the container can reach the demo only over HTTP, and the
release file lives in the demo's scratch directory).

It is safe to run on a host that also runs a real Mullion, including from inside
one of its sessions. `scripts/demo/env.mjs` enforces that, and
`test/scripts/demo-env.test.ts` covers it:

- Every demo process gets a clean environment. Only `PATH`, locale, `SHELL` and
  the systemd user-bus variables are inherited, so no `MULLION_*` from the
  hosting session gets through.
- All state lives in one `mktemp` directory: the database, `SESSIONS_DIR`,
  `CRS_CONFIG_DIR`, `HOME` and the demo projects.
- The backend runs from a scratch directory without a `.env`.
- The demo uses dedicated loopback ports that must be free.
- `docker` is shadowed, so the Dock never probes real compose stacks.
- GitHub is a loopback fake (`scripts/demo/fake-github.mjs`). The backend is
  pointed at it with `MULLION_GITHUB_API_URL` (the only other `MULLION_*` key
  the demo sets, and it must be a `127.0.0.1` URL), the seeded checkouts get an
  `acme/<repo>` origin that a repo-local `insteadOf` redirects to a bare clone,
  and a placeholder token is saved through the API. So the PR list, PR detail,
  issues, CI and the update banner show data without an account, and nothing
  reaches `api.github.com`. `make demo` also flips one PR's CI after a minute so
  the live `/ws/github` update can be seen; the screenshot pipeline leaves the
  data frozen.
- A renderer outside this process (visual-kit) drives `make demo` through
  environment variables read by `scripts/demo/instance.mjs` itself, never passed
  on to the backend: `MULLION_DEMO_HOLD=1` holds the screenshot transcripts
  behind release files (and seeds the mobile and loop sessions), stops the CI
  tick, the update banner and the blinking terminal cursor; `MULLION_DEMO_THEME=system` lets the browser's colour scheme decide;
  `DEMO_NOW=<ISO instant>` fixes the instant the fake GitHub's and the seed's
  "N minutes ago" count back from; `MULLION_DEMO_STATE=<file>` records the seeded
  scripts directory (where the release files go) while the demo is up. Once
  seeded it prints `DEMO_READY <url>`, and it tears down on SIGINT or SIGTERM.
- Settings → Devices has fixtures too, with no adb or Xcode on the host. With `MULLION_DEMO` the backend reports the
  device panel on (both Android kinds) and iOS from `GET /api/devices/hosts`, and answers `GET /api/simulators` and its
  catalog from `DEMO_SIMULATORS` / `DEMO_SIMULATOR_CATALOG` (`src/services/demo-fixtures.ts`); the device manager
  itself stays off, so nothing can start. The seed posts `/api/demo/fixtures/devices` for the rows: a Pixel 8 emulator,
  a physical Pixel 7 and an iOS Simulator (iPhone 16 Pro, iOS 18.2). The `settings-devices` and
  `settings-devices-ios-form` scenes cover them.
- A second execution host, `mac-mini`, comes from `POST /api/demo/fixtures/hosts` (`POST /api/hosts` no longer
  exists): paired and approved, but it never connects, and a host is reached only over the channel it dials itself,
  so it stays "pending" and nothing contacts it. The projects stay pinned to this machine. It is what makes the
  multi-host UI render (host chips, the Task Details Host picker and placement preview, the `tasks-host-choice` scene).
- The backend's per-address rate limit (`RATE_LIMIT_MAX`, 300 a minute by default) is
  lifted for the demo: a renderer that loads the app dozens of times from one address
  otherwise gets 429 on every read and sees an empty sidebar.
- Demo sessions run as `crs-session-<instanceId>-*` scopes, namespaced by the
  scratch `SESSIONS_DIR`; teardown stops exactly those.

## Before opening a PR

`make install-hooks` wires up local git hooks that catch most of this
automatically — `pre-commit` runs lint/typecheck (scoped to whichever
workspace you touched) and `pre-push` additionally runs the full test suite
(both workspaces, with coverage enabled so the patch-coverage check can
reuse it), a **repo-wide** `prettier --check` (covers `frontend/` too, not
just the backend) and the **≥75% patch-coverage check**. Lint itself is a
**pre-commit** hook only, and it is path-scoped — the hooks do not run the
repo-wide lint for you. Run the same checks manually before opening a PR —
`make lint`/`typecheck`/`test` already cover both workspaces; use
`make test-backend` if you just want the backend-only fast
loop:

```bash
make lint && make typecheck && make test && make format-check
```

If `make format-check` fails, `make format` applies the fix in place.

Any new or modified executable line in `src/` or `frontend/src/` must also
meet **≥75% patch test coverage** against `origin/main`. The `pre-push` hook
runs this check for you (`npm run check:patch-coverage`); `make
test-patch-coverage` runs the same thing by hand. On the PR, Codecov reports
the same floor as the advisory `codecov/patch` status — it is **not** one of
`main`'s required status checks, so it shows you the number but does not
block the merge on its own. `make test-patch-coverage`'s istanbul
instrumentation only covers
`src/`/`frontend/src/`, so a shell-only change under `deploy/`/`scripts/`
reports "no source changes" regardless of how much `.sh` logic changed —
that's expected, not a gap to work around. Those scripts still get
regression coverage via `test/scripts/*.test.ts` (see
[`docs/ci-cd.md`](docs/ci-cd.md)), which runs a real script via `execFile`
against real temp directories, with the network and the host's real
`systemd --user` manager PATH-shimmed out. Any new test in that style must
stay sandboxed the same way: never let a real `systemctl`/`systemd-run`/
network call fire, and redirect `$HOME` if the script under test writes
anywhere under it.

If you changed `src/db/schema.ts`, also run `npm run db:generate` and commit
the generated migration under `drizzle/`.

### A long `TMPDIR` breaks socket tests, and it is not a code bug

A `sockaddr_un` socket path is capped at **108 bytes on Linux and 104 on
macOS**, and that cap includes the NUL terminator, so the usable path is one
byte shorter. A Mullion-hosted session exports a long `TMPDIR`
(`.../sessions/<id>.tmp/...`), which is long enough to eat most of that
budget on its own.

The suite defends against this by putting its own temp root somewhere short
(`test/helpers/suite-tmpdir.ts`): it uses `os.tmpdir()` when the projected
path fits the budget and falls back to `/tmp` when it does not. The budget is
derived from the platform limit, which lives in ONE place —
`src/cli/sun-path.mjs` — and is read by the backend's own guard
(`src/plugins/pty.ts`), the demo script (`scripts/demo/env.mjs`) and the
suite's temp-dir helper alike. The off-by-one for the NUL terminator lives
there too, so it cannot be got wrong at a call site.

So a `listen()` failure with a bare `EINVAL`, or a test that hangs until its
timeout, in a run whose `TMPDIR` is long, is this — not the code under test.
Two symptoms worth recognising:

- `EADDRINUSE`/`EADDRNOTAVAIL` on a socket path that "cannot possibly" be
  too long, and
- a test failing only in a session, and passing in a plain checkout.

If you hit either, check `echo $TMPDIR` first. To run the suite with a short
temp root by hand, `TMPDIR=/tmp npm test`. The same rule applies to a
Mullion-hosted session's own sockets: the backend relocates a too-long
`sessionsDir` to a short fallback and logs which path it moved to, so read
the log line rather than assuming the configured path is in use.

All issues and pull request descriptions must adhere to the standard templates:

- Issue blueprint: [.github/ISSUE_TEMPLATE/issue-blueprint.md](.github/ISSUE_TEMPLATE/issue-blueprint.md)
- PR template: [.github/pull_request_template.md](.github/pull_request_template.md)

The templates enforce checking all guidelines (make lint, typecheck, test, format-check, migrations) before submission. Fill them in rather than skipping them.

## PR title

Must use a [Conventional Commits](https://www.conventionalcommits.org/)
prefix (`feat:`, `fix:`, `chore:`, `docs:`, ...) — this repo squash-merges
PRs and Release Please parses the **PR title**, not the individual commits,
to cut versions/changelogs. An unprefixed title silently drops from the
changelog.

## Branch protection

`main` requires a PR (no direct pushes, no admin bypass) — and these status
checks: `test-node / lint-and-test`, `test-node / test-merge`,
`test-frontend / lint-and-test`, `test-frontend / test-merge`,
`dependency-review / dependency-review`, `File length / File length`, and CodeQL's
`analyze / Analyze (javascript-typescript)` — plus every review conversation
resolved. Each of those status checks except `dependency-review` and CodeQL (lint,
typecheck, test, format-check) maps directly to what the check runs, so a clean
local run should mean a clean CI run; `dependency-review` depends on the
dependency graph and CodeQL on its own analysis, not on anything you can run
locally. An open review thread blocks the merge even when every check is green;
`node scripts/review-threads.mjs list <pr>` lists them (see
"Addressing review feedback" below).

Both workspaces shard their test run, so the real tests (and the
`coverage-fail-under` check) live in the two `test-merge` jobs; the
matching `lint-and-test` jobs keep running lint/typecheck/build and report
green whether or not any test ran. **Both `test-merge` contexts are
required for that reason** — drop one and a broken suite merges silently.

## Automated review

PRs opened from a fork won't get GitHub Actions secrets (a GitHub security
boundary, not a bug), so the automated Hermes review that normally runs on
`opened` won't complete for fork PRs — a maintainer can still trigger it
manually by commenting `@s3ntin3l8-hermes Review` on the PR, which runs in
the base repo's context.

## Addressing review feedback, and post-merge cleanup

See the "Workflow Conventions" section of [`AGENTS.md`](AGENTS.md) — the
reply-and-resolve two-step for inline PR comments, and the branch/worktree
cleanup after a merge. `scripts/review-threads.mjs` runs the two-step for you.
