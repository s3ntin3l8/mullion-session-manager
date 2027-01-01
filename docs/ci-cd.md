# CI/CD

Workflows are **callers** of `s3ntin3l8/.github/.github/workflows/*.yml@main`
— every one of them tracks `@main` (no SHA pins on these reusable refs; third-party actions are still pinned, see _Action pinning_), so a fix in the shared
repo is live on the next run:

- `ci-cd.yml` (test-node + test-frontend + test-e2e + test-windows + test-macos — no Docker image is built)
- `codeql.yml`, `dependency-review.yml`, `release-please.yml`
- **Exceptions (custom multi-step jobs, no upstream reusable workflow exists):**
  `build-tarball` and `publish-tarball` in `release-please.yml`, which
  assemble and upload the versioned-release tarball (see "Release tarball"
  below); and `test-e2e` in `ci-cd.yml`, which needs to
  `npx playwright install` a real Chromium (and install a pinned, integrity-
  checked `opencode` binary — see "test-e2e" below) before its test step —
  something `ci-node.yml` has no hook for; and `test-windows` in `ci-cd.yml`,
  which needs a `windows-latest` runner (`ci-node.yml` is Ubuntu-only) — see
  "test-windows" below.
- **`claude-code.yml` and `hermes.yml`** are two more callers, not exceptions —
  both invoke `s3ntin3l8/.github`'s own reusable workflows
  (`claude-code.yml`/`hermes-review.yml`) rather than running custom steps.
  `claude-code.yml` wires up `@claude`-mention-triggered Claude Code runs on
  issues/PRs (issue comments, PR review comments, PR reviews, and newly-
  opened/assigned issues). `hermes.yml` wires up the s3ntin3l8-hermes
  review bot two ways — `auto-review` (once per PR, on `opened` for a
  non-draft PR or `ready_for_review` for one that started as a draft) and
  `on-demand-review` (`@s3ntin3l8-hermes Review`/`Triage`, restricted to
  `MEMBER`/`OWNER`/`COLLABORATOR` commenters). `auto-review` also reviews
  dependabot PRs (a bump can change a tool's version without saying so); that
  needs the three `HERMES_*` secrets under Settings → Secrets and variables →
  **Dependabot**, otherwise the run skips green with a notice. release-please
  PRs stay excluded. **`auto-review` excludes
  `mullion/task-*` branches** (`!startsWith(github.event.pull_request.head.ref,
'mullion/task-')`) — Task Master's own closed branch namespace, whose PRs
  already get a terminal review from Task Master's own review agent; see
  [`tasks-internals.md`](tasks-internals.md#external-review-workflows) for
  why. `on-demand-review` is **not** excluded — a human can still
  explicitly ask Hermes for a second opinion on a Task Master PR. The
  `pull_request` path also checks `head.repo.full_name == github.repository`,
  but that guard only catches accidents: a fork PR runs its _own_ copy of the
  workflow file and can delete the check. The real control keeping fork PRs
  off this repo's self-hosted runner is the Actions setting "Require approval
  for all outside collaborators" (tracked in `s3ntin3l8/.github#139`).
  `issue_comment` always runs the default branch's own copy of the file, so
  its `author_association` gate is sufficient on its own.

## Reusable workflows rule

- **Permissions block:** Callers invoking reusable workflows needing write
  scopes **must declare a `permissions:` block**. The default `GITHUB_TOKEN`
  is read-only; missing permissions fail at startup with zero jobs.
- The caller's grant must cover **every** scope of the reusable workflow:
  - `codeql` needs `security-events: write`
  - `release-please` needs `contents: write` + `pull-requests: write`
  - `publish-tarball` needs `contents: write` (to upload gh release assets);
    `build-tarball` gets `contents: read` only
  - `actions-cache-prune` needs `actions: write` (to delete caches) +
    `pull-requests: read` (to tell which pull requests are closed)
  - `visual-report-deploy` needs `contents: read` + `pages: write` +
    `id-token: write`. It runs after each visual check (`workflow_run`), so it is
    not a check of the pull request. A newer deploy cancels a waiting one; when the
    deploy was a job of the check, that left the pull request `unstable`, which
    holds automatic merges.
  - `visual-refresh` needs `contents: write` +
    `pull-requests: write` + `actions: write`. `actions: write` is unusual:
    this callee pushes with `GITHUB_TOKEN` and then approves the pushed
    commit's held `pull_request` runs itself (see the `strict` note below), so a
    caller copied from the list above without it fails at startup. This repo's
    `visual-refresh.yml` calls the shared `visual-refresh` once for the README and
    PWA images (`bot/refresh-visuals`).

## Windows installer pins

`deploy/windows/mullion-install.ps1` downloads pinned, checksummed copies of
Node and PortableGit. `.github/workflows/windows-prereqs-refresh.yml` runs
`node scripts/update-windows-prereqs.mjs` on the default branch every week (and
on `workflow_dispatch`; never on a fork).

- Unchanged pins: the job ends green and pushes nothing.
- Changed pins: it force-pushes the rolling branch `bot/refresh-windows-prereqs`
  and opens or updates one pull request, `chore(deps): refresh the Windows
installer's Node and Git pins`. Merging it is manual.
- A failed fetch, a missing checksum, or a change to any file but the installer
  fails the job before anything is pushed.
- The push is made with `GITHUB_TOKEN`, so GitHub holds the pull request's runs
  at `action_required`. The job approves them itself (`actions: write`), only
  those whose head SHA is the commit it just pushed, on that branch of this
  repository; `test-windows` then exercises the bootstrap's checksum handling.
  If the job warns that no held run appeared, approve them by hand.

The rcedit pin is fixed on purpose and is moved by editing the script.

## Release tarball

When release-please creates a release, two jobs in `release-please.yml` attach
its assets: `mullion-<version>.tgz`, `mullion-<version>.tgz.sha256`,
`mullion-install.sh` and `mullion-install.ps1`.

- `build-tarball` runs `npm ci`, both builds and
  `scripts/assemble-release-tarball.sh`, then passes the tarball and checksum on
  as a workflow artifact. It runs third-party package code, so it has
  `contents: read`, no `GH_TOKEN` and no stored git credentials.
- `publish-tarball` has `contents: write`, installs nothing and builds nothing.
  It verifies the checksum, uploads the assets and adds the Download block to
  the release notes. The installer scripts and `release-download-notes.mjs`
  (Node built-ins only; keep it so) come from its own checkout of the tag, not
  from the artifact. `GH_TOKEN` is set only on the steps that call `gh`.

Keep dependency installs and builds out of `publish-tarball`. A compromised
dependency can still alter the tarball being built, but no other release and not
the repository. A failed `publish-tarball` can be re-run alone: it reuses the
artifact of the earlier attempt.

## CodeQL configuration

`codeql.yml` passes `.github/codeql/codeql-config.yml` to the shared workflow
through its `config-file` input. The file's `paths-ignore` list keeps test code
out of the analysis, because test code does not ship and more than half of the
JavaScript and TypeScript files here are tests:

- `test/`
- `frontend/src/test/` (the frontend's shared test helpers)
- `*.test.ts`, `*.test.tsx`, `*.test.js` and `*.test.mjs` under `frontend/`

No shipped code may match a pattern. A test helper that lives outside these
paths is still analysed. Alerts in ignored files are no longer reported, so the
open alerts in test files close after the next run on `main`. The file sets no
`queries`: the shared workflow decides them.

## `ci-cd.yml` structure

### Which test suites a pull request runs

The `changes` job runs `scripts/ci-changed-workspaces.mjs` over the files the
pull request changed against its merge base (renames count at both ends). A
path takes the first rule that matches:

| Changed path                                                                 | Suites   |
| ---------------------------------------------------------------------------- | -------- |
| `.github/`, `.claude/`, `.agents/`                                           | both     |
| `frontend/`                                                                  | frontend |
| `src/shared/`, `src/services/hook-adapters/shared.ts`                        | both     |
| `test/fixtures/loopback-hosts.json`, `test/fixtures/queue-order.json`        | both     |
| `src/services/issue-body-directives.ts`                                      | both     |
| `docs/agent-guide.md`                                                        | backend  |
| other files under `src/`, `test/`, `drizzle/`, `deploy/`, `scripts/`         | backend  |
| other files under `docs/`, other `*.md`                                      | neither  |
| everything else (root config, lock files, `vitest.shared.ts`, unknown paths) | both     |

A push to `main` runs both, and so does a pull request whose file list is empty
or cannot be read. `test-node` and `test-frontend` always run: the result is
passed as the shared workflow's `run-tests` input, which skips only the test and
coverage jobs, so lint, typecheck and format still run and the required
`test-merge` checks still report (as skipped). `test-e2e`, `test-windows` and
`test-macos` run only when the backend does. `patch-coverage` runs when at least one suite ran and
both calling jobs succeeded.

`changes` is not a required check, so the other jobs run under `!cancelled()`
and treat any output but `false` as true: if it fails, both suites run.

**Tests that cross the boundary.** Some backend tests read files under
`frontend/`. `npm run lint` runs them (`check:frontend-readers`), and lint is
never skipped. Add a new backend test that reads the real `frontend/` tree to
that list, unless a `check:*` lint script already covers the same assertion.
When the frontend starts to import or read a new file outside `frontend/`, add
it to the shared files in the script.
`test/scripts/ci-changed-workspaces-boundary.test.ts`, itself in that list,
fails when either is forgotten. It matches the path shapes the tree uses today,
so a path assembled another way can still slip past it.

`test-e2e`, `test-windows`, `test-macos` and `patch-coverage` are skipped on a
release-please pull request (#4254): it changes only versions, the changelog and lockfiles,
and the push to `main` already tested the code. The condition requires all of:
a `pull_request` event, author `github-actions[bot]`, a head branch in this
repository, and a `release-please--` branch name.

Both `test-node` and `test-frontend` run on Node **26** (`node-version:
"26"`) and pass `strict-checks: true` to the reusable `ci-node.yml`
workflow — this makes its `detect-secrets` step (see "Secrets detection"
below) a hard job failure on a finding rather than the upstream workflow's
own default of `continue-on-error` (advisory-only, since a repo whose
baseline predates auditing would otherwise go instantly red as a hard
gate). This repo's own `.secrets.baseline` is verified clean, so
`strict-checks: true` is safe here.

- **`test-node` (backend)**: Runs at root. Script: `test:coverage`,
  `coverage-fail-under: 80`, `test-shards: 4`. Runs `npm ci`, lint, typecheck,
  format-check, and tests.
- **Shell scripts under `deploy/`/`scripts/` get coverage here too** — this
  is the same `vitest run` invocation, and `vitest.config.ts` has no
  `include` override, so its default glob already sweeps up
  `test/scripts/*.test.ts` alongside every other backend test file (verified
  against a real CI run: `test/scripts/self-update.test.ts` shows up in a
  `test-node / test-shard` job's own log). `test/scripts/install.test.ts`
  (issue #1469) and `test/scripts/self-update.test.ts` (issue #647) both
  exercise a **real** shell script via `execFile`, with PATH-shimmed
  `curl`/`npm`/`npx`/`systemctl`/`systemd-run` so the suite never reaches
  the network or a real `systemd --user` manager — `deploy/install.sh`'s own
  test additionally redirects `$HOME` to a fresh temp dir, since that
  script's systemd-unit and CLI-symlink writes are bash tilde-expansions of
  `$HOME`, independent of the `<mullion-home>` argument it's given. Any
  future test that shells out to a real script under `deploy/`/`scripts/`
  must follow the same sandboxing shape — never let a real `systemctl`/
  `systemd-run`/network call fire, and never let `$HOME` resolve to the
  machine's real home directory.
- **`test-frontend`**: Runs under `frontend/`. Script: `test:coverage`,
  `coverage-fail-under: 70`, `test-shards: 2`. Skips format-check in CI
  (root-level `make format-check` hook covers it).
- **`test-e2e`**: Custom job — checkout, `npm ci`,
  `npx playwright install --only-shell chromium` (cached under the Playwright
  version; no `--with-deps`, so no apt), then installs a **pinned,
  integrity-checked `opencode` binary** (currently `2.0.29`) via a
  dedicated `test/e2e/opencode/` workspace with its own `package-lock.json`
  — `npm ci` there enforces the lockfile's integrity hash, so a registry
  republish of that version tag with different content fails loudly instead
  of silently installing a tampered binary — and prepends it to `PATH`
  before `npm run test:e2e`. The pin exists because
  `test/e2e/opencode-v2-contract.e2e.test.ts` asserts specific,
  empirically-verified opencode behaviors — `--standalone` on the default
  command, `OPENCODE_CONFIG_CONTENT` layering ALONGSIDE the user's own
  config (its `permission` key deep-merges per top-level key with the
  user's own `~/.config/opencode/opencode.json`/project config rather than
  shallow-replacing it), a plugin directory being loaded and actually
  receiving events, and the `session export`/`import` subcommands — that a
  future opencode release could silently change; bumping the pin means
  re-verifying those behaviors and regenerating the lockfile. See
  `test/e2e/README.md`.
  Deliberately **not** a required status check yet — this is its first run
  anywhere outside a developer's own machine, and it needs a stretch of
  real, unattended CI runs before every merge is gated on it.
  Its `timeout-minutes` is **15**. It was 25 while the install step ran
  `playwright install --with-deps`, whose apt transaction occasionally
  stalled on a slow mirror (632s and 509s runs; one fetched 25.9 MB at
  43.1 kB/s). That apt run only added fonts, xvfb and upgrades of libraries
  `ubuntu-latest` already has (it ships Google Chrome), so `--with-deps` was
  dropped; the install step now has its own 10-minute `timeout-minutes` as a
  tripwire. A prebuilt Playwright container was considered and rejected:
  `npm ci` compiles node-pty from source on Linux and that image has no
  toolchain, so it would need apt again.
- **Codecov**: Uploads coverage using `CODECOV_TOKEN`. Target patch coverage
  is 75% (configured via `codecov.yml` to prevent failures on minor,
  well-tested diffs). The `codecov/patch` status is **advisory**: it is
  reported on the PR but is not one of `main`'s required status checks, so a
  red patch status does not block a merge by itself. The same floor is
  enforced _locally_ by the `pre-push` hook (see "Local hooks" below).
- **`patch-coverage` (own check, advisory)**: a `ci-cd.yml` job on pull
  requests that runs `scripts/check-patch-coverage.mjs` -- the same script the
  pre-push hook runs -- over the union of the shard `coverage-final.json`
  artifacts (`--coverage <file>` per report; hit counts of a file present in
  several shards are summed). It is not a required check and is
  `continue-on-error`: its percentage lands in the job's step summary and
  uncovered lines become `::warning` annotations. It runs alongside
  `codecov/patch` so the two numbers can be compared before Codecov is opted
  out of (#1920).
- **`test-windows`**: a custom `ci-cd.yml` job on `windows-latest`
  for the Windows agent host (#1728). It runs a plain `npm ci`, fails if
  `better-sqlite3` was compiled from source (the runner image has Visual
  Studio, so a green install alone would prove nothing — `package.json`'s
  `allowScripts` denies that package's install script so it loads its
  shipped N-API prebuild, #2066), loads both native modules for real
  (`scripts/smoke-native.mjs`), and runs the tests that exercise the Windows
  host code paths (named pipes, the pty-host over ConPTY, the Windows scope
  backend, the ssh-agent bridge's MSYS socket) and the Windows install
  (#2160): the launcher, the directory-junction helpers in
  `scripts/portable.sh` run under the runner's real Git Bash, and
  `deploy/windows/register-task.ps1` registering and removing a real
  scheduled task) and the Windows self-update (#2161): which releases a running
  process still uses (`deploy/windows/releases-in-use.ps1`, against real
  processes, junction-reached roots included, and the updater's log written
  through a real detached Git Bash). `test/scripts/self-update-windows.test.ts`
  runs the real `self-update.sh` in Git Bash against a real task, but is **not**
  in this job's file list: restarting the task starts it, which needs an
  interactive logon session a runner does not reliably have (it also skips
  itself when `CI` is set). It is the check that the Linux suite's shims in
  `self-update.test.ts` are right, and is run locally. A failure in
  `test-windows` fails the CI run (#2129); it is not yet a required check (see
  "Branch protection" below). The install tests brand a scheduled-task
  executable with `rcedit` when the binary is there. The job caches `rcedit-x64.exe` (the pin in
  `deploy/windows/mullion-install.ps1`) and passes it as `MULLION_TEST_RCEDIT`.
  The job reads the pin first (a script change that stops matching fails that
  step), then uses the cached exe when its SHA-256 still matches. A cache
  miss downloads it with a 60s cap. A failed download deletes the partial
  file so nothing is cached, skips that one test, and the next run tries
  again (#2768). The test checks the file's SHA-256 against the same pin
  and never downloads rcedit itself.
- **`test-macos`**: a custom `ci-cd.yml` job on `macos-latest` for the macOS
  primary and agent host (#2155). After a plain `npm ci` it runs the scope,
  device (drivers included), PTY and keep-awake suites, so a test that silently
  relies on Linux (the platform's own scope backend while faking `systemctl`,
  say) fails in CI. The file list is path prefixes, so a new file in those
  families is picked up. The suites fake launchd, simulators, emulators and
  `dtach`, so the job installs no tool and starts nothing on the runner. It
  allows 60s per test and hook, for the cold app import. It is **advisory**:
  `continue-on-error: true`, not a required check, until it has a track record.
- **Test sharding**:
  - Node tests shard into 4×`test-shard` → `test-merge`. Frontend tests
    shard into 2×`test-shard` → `test-merge`.
  - `test-node / lint-and-test` runs lint/typecheck/format/build but **no
    tests**. Same for `test-frontend / lint-and-test` (lint/typecheck/build).
  - `test-merge` is the final test/coverage check for each workspace; both
    must be **required checks** in branch protection. This is not optional:
    the matching `lint-and-test` context reports green while running no
    tests at all, so dropping a `test-merge` context from branch protection
    lets a broken suite merge silently.
  - Requires istanbul `json` reporter format alongside `json-summary` —
    set once, in the shared `vitest.shared.ts` coverage config both
    `vitest.config.ts` and `frontend/vitest.config.ts` import, not
    duplicated per workspace — to merge shard results.
  - **The shard matrix is passed explicitly** (`test-shard-matrix`), which
    skips the shared workflow's `shard-plan` job — a whole runner spent
    running `jq` to emit `[1..N]` on every CI run. `test-shards` is still
    set because it is what gates the sharded path on.
  - **The shard jobs skip the build** (`shard-build-script: "none"`): they
    run the suite against the source tree, so the per-shard `npm run build`
    (a full `tsc` + copy + smoke test) was pure overhead. `lint-and-test`
    still builds once, so a broken build is still caught.
  - **Both callers need a distinct `artifact-prefix`.** This workflow calls
    the shared `ci-node.yml` twice, and both callers shard. Artifact names
    are scoped to the **workflow run**, not to the caller, so without a
    prefix the backend's `coverage-shard-1` and the frontend's
    `coverage-shard-1` are the same artifact name — and `test-merge`
    downloads whichever it finds first. The backend's merge then folds the
    frontend's coverage maps into the backend's report and enforces the
    threshold against a number that describes neither workspace. Measured:
    merged backend coverage fell from **93.92%** to **74.9%** and the
    `coverage-fail-under: 80` gate fired on that bogus figure. The backend's
    own 4-way merge is sound (recomputed from the shard artifacts: 91.84%
    statements vs the 2-shard baseline's 91.83% — identical within
    rounding), so the fix is purely the artifact namespace.
    The shared workflow's `artifact-prefix` input
    ([s3ntin3l8/.github#118](https://github.com/s3ntin3l8/.github/pull/118))
    provides it, and its `test-merge` now asserts it received exactly one
    coverage map per expected shard — so a collision fails loudly instead
    of silently reporting a wrong percentage.
    **If a third sharded caller is ever added here, it needs its own
    prefix too.**
  - **Why 4 backend shards.** Vitest's shard split sorts spec paths by
    SHA-1 hash and slices by index, so it balances by **file count** and is
    blind to **duration** — a file with 300 tests weighs the same as one
    with 3. At 2 shards the backend's 314 files put 157 in each, and the
    slowest shard measured 157-203s against the fastest's 126-186s (1.52x
    spread, 196s vs 129s in one run). The slowest shard, not the average,
    sets the critical path.
  - **Why the frontend does NOT use `test-pool: vmThreads`.** The frontend's
    158.90s was 52% tests, **31% jsdom environment setup**, 9% setup, and
    `vmThreads` cuts that environment share to ~3% — measured locally, it
    runs the suite in 117s instead of 159s. It is still **not** enabled: the
    `vm` context makes `globalThis.location` non-configurable, and five
    frontend test files stub it (`src/api/client.test.ts`,
    `src/hooks/useSdkLicenses.test.tsx`,
    `src/hooks/useSystemImageInstall.test.tsx`,
    `src/settings/sections/AccountSection.test.tsx`,
    `src/voice/support.test.ts`), so 24 tests fail with "Cannot redefine
    property: location". Re-evaluate once those files stop stubbing
    `location`/`window`. `test-pool` must stay unset on the `test-node`
    caller regardless: `vmThreads` does not load native addons, and the
    backend needs the `better-sqlite3` and `node-pty` native bindings over a
    real temp SQLite DB.
- **Concurrency**: `ci-cd.yml` declares a `concurrency` group
  (`CI/CD-<pr-number>`, or `CI/CD-<ref>` for pushes to `main`) with
  `cancel-in-progress` restricted to `pull_request`. A superseded PR run is
  cancelled instead of burning ~14 runner-minutes on a commit that has
  already been superseded; a post-merge `push` validation run on `main` is
  never cancelled by a later push. Cancelling leaves `cancelled` checks on
  the _old_ head SHA, which branch protection does not evaluate — the
  newest run for the current head SHA always completes.
- **Actions cache size**: `actions-cache-prune.yml` calls the shared
  workflow of the same name weekly and when a pull request closes, to stay
  under GitHub's 10 GB limit. It deletes closed pull requests' caches, entries
  unused for 7 days, and all but the newest 3 per ref of the Playwright,
  npm and CodeQL TRAP prefixes. `visual-kit-base-` is deliberately not
  trimmed by count: an open pull request looks up its merge base's render.
  Running it by hand is a dry run unless `dry-run` is unticked.
- **Action pinning**: this repo's own workflows pin every first-party action
  by SHA (`actions/checkout@3d3c42e…`, `actions/setup-node@949feb24…`,
  `actions/cache@55cc8345…`), matching the shared workflow's own convention.
  Dependabot's `github-actions` group understands SHA-pinned `uses:` and
  bumps the SHA and its `# vX` comment together.
- **Secrets detection**: `ci-node.yml`'s `detect-secrets` step is
  pip-cache-warmed to avoid uncached overhead. It scans the files the push
  touched rather than the whole tree (`detect-secrets-scope: changed`), plus
  the files the previous baseline listed -- so a change that only edits
  `.secrets.baseline` and drops another file's entry is still caught. The
  `test-frontend` job skips the scan entirely: the `test-node` job above
  already scanned the same tree.

## Branch protection

Required status checks for merge:

- `test-node / lint-and-test`
- `test-node / test-merge` (sharded backend coverage gate)
- `test-frontend / lint-and-test`
- `test-frontend / test-merge` (sharded frontend coverage gate)
- `analyze / Analyze (javascript-typescript)` (CodeQL is mandatory)
- `dependency-review / dependency-review` (licence/vulnerability check on
  dependency changes; #1913)
- `File length / File length` (the shared `filelength` ratchet: no file over
  1200 code lines, baseline in `.filelength-baseline.json`)

`dependency-review` is safe to require: `dependency-review.yml` runs on
every pull request to `main` with no paths filter, finishes in seconds, and
its job-level `if:` only skips it on a private repository, which this one is
not. Its trigger is `pull_request` only, so this licence/vulnerability review
never re-runs on `main`: it gates the PR, and nothing repeats it after the
merge. (Dependabot still watches merged dependencies for known
vulnerabilities; CodeQL here is source analysis only and does not.)

Both workspaces shard their test run, so **both** `test-merge` contexts are
required — see the "Test sharding" note above for why dropping one is not
safe.

`test-windows` is **not yet** a required context, so a failure fails the run
but does not block a merge through branch protection. It is safe to require:
the job is skipped on release pull requests and frontend-only changes, and
GitHub counts a skipped job as passed. A maintainer adds only this context,
leaving the rest of the protection object as it is, with:

```bash
gh api -X POST repos/s3ntin3l8/mullion-session-manager/branches/main/protection/required_status_checks/contexts -f 'contexts[]=test-windows'
```

Verify the current contexts via (an App installation token reads this endpoint only if the App has the optional
Administration: Read-only grant, which Task Master itself does not need):

```bash
gh api repos/s3ntin3l8/mullion-session-manager/branches/main/protection --jq '.required_status_checks.contexts'
```

The protection object also requires **all conversations to be resolved**
(`required_conversation_resolution`) — a review thread left open blocks the
merge even when every check is green. `node scripts/review-threads.mjs list
<pr>` lists the open ones, and `reply`/`resolve` close them.

If you add or remove a required context, read the current protection object
first and preserve every other field (`strict`, `enforce_admins`,
`required_pull_request_reviews`, `restrictions`,
`required_conversation_resolution`, ...) — a PUT replaces the whole object,
so a PUT that sends only the contexts silently drops the rest.

**Task Master does not read this.** `startRepairRound` treats every
red check as work to fix, required or not, because the merge sweep holds on an
`unstable` PR either way — so it reads neither branch protection nor needs the
optional **Administration: Read-only** App permission. The `gh api` recipe
above is only for reading the protection object by hand. If a worker is not
coming back for a red check, look at the guards listed in
[`tasks.md`](tasks.md)'s troubleshooting entry instead.

### PRs are not required to be up to date with `main` (`strict: false`)

`required_status_checks.strict` is **off** (#1907). A PR does not have to
contain `main`'s current tip to merge, so it does not need a rebase — and a
rebase is what re-triggers the pull-request workflows. With `strict` on, every
push to `main` made every open PR _stale_ — it could no longer merge until an
update-branch push and a fresh CI cycle (~10 min) — and a PR that merely fell
behind was refused with the unhelpful
`405 {"message":"5 of 5 required status checks are expected."}`: its checks
were green, but on a head that no longer contained `main`'s tip.

The merge queue is the native fix and is **not available here**: it is only
offered on organization-owned repositories, and this one is owned by a user
account. The same choice was made for runway.

What the up-to-date rule was standing in for is covered later, in two layers:

- **The required checks run again on the push to `main`** — `ci-cd.yml` and
  `codeql.yml` both have a `push` trigger, and `cancel-in-progress` is
  restricted to `pull_request`, so every merge gets a recorded verdict. The
  difference from `strict` is _when_ (after the merge, not before) and _who_
  (whoever picks up a red `main`, not the author whose PR was bounced).
- **Releases are cut separately.** release-please opens a release PR
  against current `main`, and that PR needs the maintainer's approval to run
  its workflows (see "By design, not a gap"), so a broken `main` does not
  ship. (The release path never merges a behind PR either:
  `src/services/release-merge.ts` refuses `behind` deliberately, because
  release-please owns that branch.)

**Task Master checks for the one clash it can see** before its own merge: two
PRs that pass alone but changed the same file. If `main` got a commit after the
PR's checks ran that changes a non-Markdown file the PR changes, the sweep
rebases the branch and waits for the checks on the new head (at most twice per
task; see "Stale base" in
[`tasks-internals.md`](tasks-internals.md#merge-on-approve)). Clashes between
PRs that share no file, and merges made by hand, are not covered.

The cost to know about: a broken `main` turns every open PR's CI red, so **if
CI is red on something your diff doesn't touch, check `main`'s latest push
run before "fixing" it.**

Task Master's merge sweep has a `behind` branch
(`src/services/task-reconciler.ts`; see the `mergeable_state` table in
[`tasks-internals.md`](tasks-internals.md)) that calls update-branch and
retries. It is **dormant now**, not a remaining rebase: GitHub reports
`mergeable_state: "behind"` only while `strict` is on, so with it off a behind
PR with green checks reports `clean` and is merged directly. If `strict` is
ever turned back on, a behind PR is refreshed with `gh pr update-branch <pr>`
(a push made with `GITHUB_TOKEN` does create the PR's `pull_request` runs,
but GitHub holds them at `action_required` until a maintainer approves, as
the shared visual workflows' spike showed in 2026-11 (PR #2601). The visual
workflows get past the hold by approving those runs themselves with
`actions: write`, only for the commit they just pushed; a user/App token avoids
it too) and that sweep branch becomes live again.

**How this was set and checked.** Set on 2026-10-25 with a PATCH on the
targeted sub-endpoint, which changes only that field:
`gh api -X PATCH repos/s3ntin3l8/mullion-session-manager/branches/main/protection/required_status_checks -F strict=false`
— copy this, not a PUT (see the warning above). It was confirmed by a
GET of the protection object with the maintainer's own `gh` login, which read
back `strict: false` with the five contexts unchanged (the Mullion App token
cannot read the policy; see Issues #1360 / #2327 above), and by an open PR one commit
behind `main` reporting `mergeStateStatus: CLEAN`.

Related: required approval (#1912, open), `dependency-review` as a required
check (#1913), and replacing Codecov's advisory patch status with our own
(#1920; the floor stays advisory in CI, #1914).

## Local hooks

The local gate lives in `.pre-commit-config.yaml`, which sets `fail_fast: true`
(globally: both stages stop at the first failing hook — notably, a failed
pre-push test hook no longer lets `check:patch-coverage` re-run the whole suite
to regenerate the missing coverage report). The `pre-commit` stage
runs lint (path-scoped per workspace), typecheck, `shellcheck`, the two
repo-wide consistency checks and the whitespace/conflict/secret checks. The
`pre-push` stage runs:

- `typecheck` (both workspaces, path-scoped)
- `prettier --check .` (repo-wide, covers `frontend/`)
- the two vitest suites (path-scoped) — as `test:coverage`, **not** `test`,
  so the coverage JSON is already on disk for the next hook. Each is wrapped
  in `scripts/with-gate-lock.sh`, which takes a `flock` on
  `$(git rev-parse --git-common-dir)/prepush-tests.lock` so pushes from
  concurrent worktrees queue instead of running the suites at once. It waits
  up to `MULLION_GATE_LOCK_TIMEOUT` seconds (default 3600), names the current
  holder while waiting, and can be bypassed with `MULLION_NO_GATE_LOCK=1`.
  Locally, vitest also caps its worker pool at `availableParallelism()/3`
  (min 2) unless `VITEST_MAX_WORKERS` is set, which always wins. In
  CI, Linux jobs that use the root `vitest.config.ts` (the backend shards, and
  the small backend runs in `lint-and-test`) use one worker per core; the
  frontend and Windows jobs keep Vitest's default.
- **`npm run check:patch-coverage`** — the ≥75% patch-coverage rule, the
  same floor Codecov reports as `codecov/patch` on the PR. It is a thin
  wrapper (`scripts/check-patch-coverage-hook.mjs`) over the same
  `scripts/check-patch-coverage.mjs` that `make test-patch-coverage` runs,
  so the local and Codecov numbers cannot drift. It skips (rather than
  fails) when no base ref is available.
- **`npm run check:pre-push-hook-order`** — asserts the wiring above is
  still intact: the patch-coverage hook is the LAST hook in
  `.pre-commit-config.yaml` (pre-commit runs hooks in file order, and it
  consumes the coverage report the test hooks write), and the two test
  hooks run `test:coverage` rather than `test`. Both drift silently, so
  they are checked rather than merely documented. It runs in `npm run
lint` (so in CI) and as its own pre-commit hook scoped to
  `.pre-commit-config.yaml`.

Lint is a **pre-commit** hook only and is path-scoped, so the hooks do not
run the repo-wide lint for you — run `make lint && make typecheck && make
test && make format-check` before pushing.

## Keeping tests fast

The backend shards decide when a pull request is green, and most of the slow
files were waiting, not working. Before adding a slow test, check which of these
it is:

| Cause                                                                                                                                                    | What to do                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| A GitHub fetch mock rejects a URL it does not know (or GitHub is meant to be unreachable), so every GET waits through the 250 ms and 500 ms retry pauses | `import "../helpers/no-github-retry-delay.js"`. Not in a suite that asserts the delay or mocks `github-fetch.js`                                    |
| Code under test waits out a deadline of several seconds (`launchctl`, adb)                                                                               | `useFakeClock()` and `runOnFakeClock(pending)` from `test/helpers/fake-clock.ts`; restore with `vi.useRealTimers()`                                 |
| A background poll ticks every 1 to 3 s and the test waits for it                                                                                         | Shorten the interval: a mutable timing object (`heartbeatTiming.intervalSeconds = 0.1`) or a `set…ForTests` seam (`setChildNotifierTimingForTests`) |
| A long span of fake time runs every tick of a 1 s watcher                                                                                                | Jump with `vi.setSystemTime()` and run one tick, where only the elapsed time matters                                                                |
| Each install sandbox copies the ~150 MB `node` binary                                                                                                    | `placeNodeBinary()` from `test/helpers/node-binary.ts` (one copy per file, hard-linked)                                                             |
| Each test builds the same git repositories with a dozen git processes                                                                                    | Build a template in `beforeAll` and `fs.cpSync` it per test (see `git-fetch-orphans.test.ts`)                                                       |
| Each test needs a fresh database, and every app build runs all the migrations                                                                            | `seedMigratedDb(path)` from `test/helpers/migrated-db.ts` before the build                                                                          |
| Tests need an app but only a few database rows reset between them                                                                                        | Share one app per file (`suiteApp()` in `test/helpers/github-integration-suite.ts`); a test that depends on env at build builds its own             |
| Each app compiles every route's validation schema again                                                                                                  | Nothing to do: the `test/helpers/shared-validators.ts` setup file shares the compiled validators between the apps of one file                       |

A production delay keeps its value: a test seam defaults to the same constant.
Never assert an upper limit on real elapsed time.

## By design, not a gap

- **`main` does not require an approving review yet**
  (`required_approving_review_count` is unset; tracked in #1912). The bot's
  review still runs and its findings are still addressed, but an approval is
  not a merge gate, and turning it on is deliberately deferred, not rejected.
  Two things have to be true first. (1) `s3ntin3l8/.github#129`: the
  review-request guard compares the head SHA against a review's `commit_id`,
  which GitHub re-points at the current head, so a stale-approval dismissal
  plus a skipped re-review can deadlock a PR. (2) Task Master's own PRs need
  an approver that is not their author. They are opened by the Mullion GitHub
  App, and GitHub refuses an author's own approval, so today the App can only
  comment. The opt-in **reviewer App** (#737; see
  [GitHub integration](github-integration.md#reviewer-app-opt-in-a-second-identity--737))
  posts a real `APPROVE` from a separate identity, but none is configured for
  this repo. Hermes's `auto-review` skips `mullion/task-*` branches on
  purpose, and release-please PRs get no reviewer at all — they would need
  a review approval by hand.
- **Release-please PRs are approval-gated.** The workflows on a
  release-please pull request sit at `action_required` with no jobs
  executed until the maintainer approves them, which happens as part of
  cutting a release. That is intentional, not a misconfiguration: it means
  a release PR is not CI-validated, and its required status checks are
  neither satisfied nor reported pending. Do not "fix" this by adding a
  push trigger for the release branch.
- **`test-e2e` is not a required status check** (see above).
- **`detect-secrets-scope: changed` on the backend + `detect-secrets: false`
  on the frontend** is a deliberate "scan the tree once" pairing, not an
  oversight.
