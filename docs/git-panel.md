# GitPanel — branch and worktree management (#442)

> **Retired (#1976).** The dock Git panel no longer exists: every feature below
> now lives in the Source Control right-sidebar view (`right-sidebar/GitSidebarView.tsx`,
> `git/`). The `git` dockview component is kept only as `GitPanelRedirect` so a
> saved layout naming a `git-<projectId>` panel still restores: the restore
> sweep closes it and opens Source Control for its project. The rest of this
> page describes the behaviour, now hosted by the sidebar view.

GitPanel gives a project's branches and worktrees a management UI, layered
on top of the existing read-only branch/worktree listing and the sidebar's
git-status polling. Open it via the sidebar's Source Control section
(`SourceControlSection.tsx`'s "Open Source Control" action, issue #433) or the
command palette ("Git") — not the Dock, which is a separate,
shared rail of per-project monitors (see [`dock.md`](dock.md)). It works for
local- and multi-host (remote-hosted) projects alike, proxying through the
same `SessionBackend`/`/internal/*` pattern the rest of Mullion's
remote-host support uses.

## What you get

- **Branch list** with, on request, enrichment fields: upstream tracking
  branch, ahead/behind counts, whether the upstream is `[gone]` (deleted on
  the remote), last-commit-relative time, and whether the branch is merged
  into the resolved default base ref. The enrichment (`isMerged` and its
  extra `git branch --merged` spawn) is opt-in — the GitPanel's own fetch
  requests it explicitly; the sidebar's background poll does not, so it
  keeps paying for only the cheap `for-each-ref` call it always has.
- **Worktree list**, alongside the branches (`GET
/api/projects/:id/git-branches` returns both in one response, plus the
  project's remote branches).
- **Manual branch deletion** and **manual worktree removal**, each behind a
  two-step confirm in the UI backed by a `force` flag server-side.
- **Prune stale worktrees** — clears `git worktree`'s administrative
  metadata for entries whose directory is already gone, without touching
  anything that still exists on disk.
- **Fast-forward Pull** — advances the local working tree to match upstream
  (`git merge --ff-only @{u}`) after fetching, safely refusing if history
  has diverged or the tree is dirty.
- **Per-branch Pull** (#3068) — fast-forwards **any** local branch that is
  behind its upstream, from its row: in the linked worktree that has it
  checked out, or, when no worktree has it, by moving only its ref (no working
  tree is touched). Fast-forward only, like the header's Pull.
- **Guarded checkout, branch create and rebase** (#1672) — switch the
  project checkout to another branch, create a branch from any branch or
  remote-tracking ref (optionally switching to it), and rebase the current
  branch onto its upstream (or `origin/<default>` when it has none). Each
  refuses rather than touching uncommitted work, and a rebase that conflicts
  is aborted — see the guards below.

## Endpoints

Every route below also accepts `hostId`, to act on the project's checkout on that
host (see [`multi-host.md`](multi-host.md), "Session-scoped git routes").

| Endpoint                                 | Method | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/projects/:id/git-branches`         | GET    | Branches + worktrees + remote branches. `?detail=1` additionally computes per-branch `isMerged`, `sha`, `mergeState` (`ancestor`, `upstream-gone`, `pr-merged`, `pr-closed`) and `pr`. Squash merges are found from one cached closed-PR listing per repo (never a call per branch), and only count when the PR head SHA equals the local tip. Rate-limited 30/min.                                                                                                                                  |
| `/api/projects/:id/git-fetch`            | POST   | Manual `git fetch origin` trigger. Rate-limited 10/min.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/api/projects/:id/git-pull`             | POST   | Fast-forward `git pull --ff-only` (`git merge --ff-only @{u}`). Optional `?hostId=<id>` targets the primary host's `cwd` or an extra host's `hostCwds` path; other hosts return 400. Mutually exclusive with `?sessionId=<id>`. Rate-limited 120/min (one click sends one request per checkout). Body `{ finish: true, confirm? }` first finishes a cut-off pull (below). Returns `{ pulled, reason?, detail?, branch?, files? }`.                                                                   |
| `/api/projects/:id/git-checkout`         | POST   | `{ branch }`. Switches the project checkout (a branch only on `origin` is created tracking it). Returns `{ ok, reason?, detail? }` — a refusal is a 200 (see the guards below). Remote hosts: `/internal/git-checkout`. Rate-limited 10/min.                                                                                                                                                                                                                                                         |
| `/api/projects/:id/git-branch-create`    | POST   | `{ name, from, checkout? }`. Creates `name` at `from` with no upstream; `checkout` also switches to it, and only then do the checkout guards apply. Remote hosts: `/internal/git-branch-create`. Rate-limited 10/min.                                                                                                                                                                                                                                                                                |
| `/api/projects/:id/git-branch-pull`      | POST   | `{ branch }` (#3068). Fast-forwards `branch` from its upstream. Checked out nowhere: fetches the upstream's remote, then advances only the ref with `git fetch --no-prune . <upstream>:refs/heads/<branch>`, which git refuses for a non-fast-forward or a branch checked out in any worktree. Checked out in a worktree: `git merge --ff-only @{u}` there after a fetch. Returns `{ ok, reason?, detail? }` (see the guards below). Remote hosts: `/internal/git-branch-pull`. Rate-limited 10/min. |
| `/api/projects/:id/git-rebase`           | POST   | `{ onto? }`. Fetches, then rebases the current branch onto `onto`, else its upstream, else `origin/<default>`. A conflict is aborted and reported with `conflicts: [files]`. Remote hosts: `/internal/git-rebase`. Rate-limited 10/min.                                                                                                                                                                                                                                                              |
| `/api/projects/:id/git-branch-delete`    | POST   | `{ name, force? }`. POST, not DELETE — a branch name can contain `/`. Rate-limited 10/min.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `/api/projects/:id/git-branch`           | GET    | `?name=`. One branch's drilldown: upstream and base ahead/behind, unique commits (≤ 50), last commit, `worktreePath`, `taskId`, `pr`, `mergeState`. Local projects only (204 otherwise). Rate-limited 60/min.                                                                                                                                                                                                                                                                                        |
| `/api/projects/:id/git-branch-prune`     | POST   | `{ dryRun?, confirm?, names? }`. Local projects only; never touches the remote. Without `confirm` it previews `candidates` (`{ name, reason }`) and `skipped` (`{ name, why }`: `current`, `worktree`, `task-claimed`, `default`). `confirm` + `names` re-reads state (fresh PR listing) and deletes only names that are still candidates: `-d` for `ancestor`, `-D` for `pr-merged` / `upstream-gone` (an upstream-gone branch with unpushed commits is never a candidate). Rate-limited 10/min.    |
| `/api/projects/:id/git-worktree-remove`  | POST   | `{ worktreePath, force? }`. Rate-limited 10/min.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/api/projects/:id/git-worktree-prune`   | POST   | No body. Rate-limited 10/min.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/api/projects/:id/git-log`              | GET    | Paged `git log --topo-order` (`skip`, `limit` ≤ 200, `scope=all\|head\|branch:<name>`) for the sidebar's History graph. `branch:<name>` walks one local branch (local hosts only; 204 on a remote host). Optional `cwd` must be one of `git worktree list`. Remote-host projects are served by the host agent's `/internal/git-log` (204 from an agent that predates it, 502 if it rejects the request, 503 if unreachable). Rate-limited 60/min.                                                    |
| `/api/projects/:id/git-commit/:sha`      | GET    | One commit's message and `--numstat` file list (renames report the new path). Same `cwd` rule; remote hosts go through `/internal/git-commit`. Rate-limited 60/min.                                                                                                                                                                                                                                                                                                                                  |
| `/api/projects/:id/git-commit/:sha/file` | GET    | `?path=` — that file's patch within the commit (remote hosts: `/internal/git-commit-file`). Rate-limited 60/min.                                                                                                                                                                                                                                                                                                                                                                                     |

**A cut-off pull.** The merge (and the finish action's reset) may run for 5 minutes.
Before the merge the pull records its target as `refs/worktree/mullion/pull-target`,
per worktree. When git is stopped partway, the next pull answers `interrupted`
instead of `dirty-tree` if HEAD is behind that record, nothing is staged and every
changed or untracked path is one the pull writes, including edits `git status` hides
behind `assume-unchanged`. **Finish pull** (project row,
Source Control, the other hosts' pull controls) repeats that check, then runs
`git reset --hard <target>` and a normal pull. Files that match neither the old nor
the new version are listed first and overwritten only once the request's `confirm`
names exactly that list. A remote host needs an agent with
`/internal/git-pull-finish`; an older one answers 501 and changes nothing.

## The sidebar's Git view

The right sidebar's Source Control view (`right-sidebar/GitSidebarView.tsx`,
parts in `git/`) is the only Git UI that is replacing this panel (the panel is
retired separately). A checkout picker under the header chooses which checkout the whole view works on, including the project's checkout on another host ([`multi-host.md`](multi-host.md), "Files and Source Control follow the focused session"). Its header shows the branch, ahead/behind (at a detached
HEAD: how far it is behind the default branch, with Pull off), the remote-host
label, **Fetch** / **Pull**, a **clone-health** check (dot = last verdict; a
damaged clone shows the repair plan and a confirmed **Repair**, #1896), an
**Auto-fetch** toggle and the open-repo-on-GitHub link. Sections:

- **Changes** — working-tree files with inline diffs. Click a diff line (or
  focus it and press Enter) to comment on it; Shift+click, Shift+↑/↓ or the
  composer's **↑ line** / **↓ line** buttons grow the selection to a range
  within one hunk. Comments pile up across files, can be edited and removed
  from the **Pending review comments** list under Changes, and survive closing
  a diff or switching to another sidebar view (not a reload). **Send N
  comments** puts them in one message on the chosen agent's prompt queue
  (`POST /api/sessions/:id/queued-prompts`, so it arrives when the agent is
  idle). The **Send to** picker lists only live agent sessions in the viewed
  checkout (same project, host and worktree), defaulting to the focused one;
  a session in the project's own checkout is a target even though the sidebar
  has no checkout session for it. Each comment reads `path:line-range`, the
  quoted lines, then your text; removed lines are quoted as `[removed @N]` with
  their old number N (a removed-only range is labelled `(removed)`). A message over 32 KiB is refused with a note, and the
  comments are cleared only once the server has accepted the message. The same
  comment UI is on the diff a session row's file chip opens.
- **Branches** — filterable, grouped _Current · With open PR · Task branches ·
  Prunable · Other_. Rows carry the PR chip (click opens it in the GitHub
  view), a merge-state chip (`merged`, `squash-merged`, `upstream gone`; the
  reason is in the tooltip), live session pills and a task chip. Task branches
  show their lock up front and cannot be deleted from here. Hover actions: open
  a session on the branch, preview, **View in History** (opens History scoped
  to `branch:<name>`), **Check out** (any branch no other worktree holds) or,
  on the current branch, a two-step **Rebase** (its own icon: it replays local
  commits, it is not a Pull), and two-step delete with `Force`. A row shows
  `↑ahead ↓behind` against its upstream, and a row that is behind a live
  upstream with no local commits of its own adds **Pull** (#3068): fast-forward only, for any branch, including
  one a linked worktree holds and so cannot be checked out. The current
  branch's Pull is the header's Pull. A refused checkout, rebase or pull shows
  its reason on the row; a rebase that sessions block while a fast-forward
  would do says to use Pull instead, and a rebase with nothing to do says
  "Already up to date with <target>." The
  section header's **+** opens **New branch** (name, start point — the default
  base pre-filled — and "Switch to it"). Click a row for the **branch detail**
  (status triad, Mullion links, upstream/base ahead-behind, commits only on the
  branch, and the same Checkout / Rebase).
- **Prunable → Prune…** opens the **prune preview**: a dry run lists the
  candidates with reasons and the skipped branches with why; the two-step
  **Delete** removes exactly the ticked names, locally only (remotes are never
  touched; the server re-validates each name).
- **Worktrees** — session pills, PR phase, **Open session here**, dock-preview
  worktrees marked `auto`, `.wt/` worktrees grouped with "safe to remove" once
  their branch is merged or gone, `Prune stale`, and two-step removal.

### Deep links, palette and shortcuts

Everything that mentions a PR or a branch opens it **inside** the right sidebar
instead of leaving for GitHub:

- A session row's PR chip, a `pr_*` event in the notification bell (the row's
  **Session** button still opens the terminal), a `pr_*` row's **Open PR #n**
  link in the session timeline, and a task's pull-request link open the PR
  drill-in in the GitHub view. A modified click on the task link (new tab) keeps
  the GitHub URL.
- A session row's **⋯ → Reveal in Git** opens this view on the session's branch
  detail.
- A **task chip** (under a PR or issue row, in a PR's or issue's Mullion card,
  on a branch or worktree row and in branch detail) opens the task's detail
  panel (#2020).
- A **review gate** badge marks a PR whose linked session (or one of its child
  sessions) is held at Mullion's review gate: the session status
  `awaiting_review_gate`, not a task state (#2019). Its tooltip carries the
  gate's prompt. The PR detail's Mullion card adds **Approve** / **Deny** for
  each held session (the same decision the session and the notification bell
  offer); one answered elsewhere in the meantime just refreshes.
- Clicking the **GitHub rail icon** while a PR needs attention (failing CI,
  changes requested, conflicts, unresolved conversations, a head behind its
  base under strict protection) opens the most
  urgent such PR; with nothing needing attention it opens the list. While
  GitHub is showing, a click closes it.
- **Palette:** `Prune merged branches` (opens the prune preview), `Go to PR …`
  (type `pr 42` or part of the title; open PRs only) and
  `Open session on branch …` (type part of the branch name) are found by
  searching, and `queue 42` offers **Queue issue #42 for Task Master**. The
  sidebar-bound ones are omitted on phone, which has no right sidebar.
- **Shortcuts:** Ctrl/⌘ + Alt + **G** opens (or, if showing, closes) the Git
  view and Ctrl/⌘ + Alt + **H** the GitHub view — the same family as
  Ctrl/⌘ + Alt + **B** for the sidebar. The Ctrl/⌘ is deliberate: a bare
  Alt + G/H is a readline/Option-key chord the terminal must keep. Both are
  listed in Settings → Shortcuts.
- The sidebar's **project picker** offers only the active workspace's projects
  (plus manual Dock pins); a project pinned from elsewhere stays selectable.
- A remote project's **History** shows "Host … is unreachable" when the host's
  heartbeat is offline, like Branches does.

A pending promote request shows as a banner (Review… opens the promote dialog),
and a remote host that cannot be reached shows an "unreachable" state with Retry
instead of an empty list.

## The sidebar's History view

History is its own rail view (`right-sidebar/HistorySidebarView.tsx`): a lane
graph computed by `git/graphLayout.ts` and drawn per row (`HistoryGraph`,
capped at 6 lanes plus a dimmed overflow lane, so a deep branch elsewhere in
the log cannot starve the subject column), one line per commit — graph,
subject, up to two ref chips plus `+N` (a single count chip at ≤300px), time —
with the SHA, author and full refs in the expanded row, per-commit files and
diffs, and "Load more" paging. `origin/x` and `x` on one commit collapse into
one synced chip, and PR chips resolve from remote refs too
(`git/historyRefs.ts`). The scope dropdown defaults to **Current branch**, with
**All branches** and one entry per local branch (`scope=branch:<name>`, local
hosts only); a worktree filter scopes the log to one worktree. Scope and
worktree are tagged with the project they were chosen for. `make
verify-history-view` checks the layout at 260/340px in a real browser.

Mutations in either the
sidebar or `GitPanel` bump the store's `gitRefreshTrigger` counter so the
sidebar's detailed branch list and commit history re-fetch immediately. History
and commit detail work on remote-host projects too, proxied through the host
agent (`/internal/git-log`, `/internal/git-commit`, `/internal/git-commit-file`).

## Safety guards, and what `force` actually overrides

These guards are a **UX safety net for the GitPanel's two-step confirm, not
a security boundary** — anyone with host access to the project can already
run `git branch -D`/`git worktree remove` directly in a terminal session
with no confirmation at all. `force: true` on the very first request isn't
bypassing anything the underlying host doesn't already permit; what it
does is skip the _warning_, not the _action_.

- **Fast-forward pull refusals.** Pulling via the UI enforces `--ff-only`
  semantics. It never creates a merge commit or rebases automatically. A pull
  refuses cleanly if:
  - The working tree has uncommitted changes or merge conflicts (`dirty-tree`).
  - HEAD is detached (`detached-head`) or unborn (`unborn-head`).
  - No upstream tracking branch is configured (`no-upstream`).
  - Local commits have diverged from upstream (`not-fast-forward`).
    Sessions running in the main worktree do not block a pull as long as their
    working tree is clean (any uncommitted edits are caught by `dirty-tree`).
- **Per-branch Pull refusals** (#3068). No `force`; each refusal leaves the
  branch where it was:
  - checked out nowhere: no upstream, or an upstream that is gone
    (`no-upstream`); local commits the upstream lacks (`not-fast-forward`); a
    branch that turns out to be checked out after all — including one a
    worktree holds mid-rebase, which `git worktree list` shows as detached
    (`checked-out`, refused by git itself);
  - checked out in a **linked worktree**: any session working in it — active,
    ended but still alive, or not confirmable (`sessions-active`); a dirty tree
    (`dirty-tree`); a stopped merge/rebase (`operation-in-progress`); plus the
    fast-forward refusals above;
  - checked out in the **main checkout**: an active session working there
    (`sessions-active`; sessions in the linked worktrees below it do not
    count), plus the header Pull's guards. Only _active_ sessions count here,
    the same rule as checkout and rebase in that checkout; the linked-worktree
    guard above also counts ended-but-alive and unconfirmable ones, as
    worktree removal does. The current branch's row uses the
    header's Pull instead, which a session in the checkout does not block (a
    dirty tree does);
  - the branch moved to another checkout between the session check and the
    update (`failed`, try again), or another git operation holds the clone
    (`busy`).
- **Rebase and the remote head.** A rebase of a branch whose `origin/<branch>`
  has commits the checkout lacks first replays the local commits onto that
  head, then onto the target, never merging. A result without
  `already-up-to-date` can therefore mean the branch moved onto the remote head
  only. If the second step then conflicts, that conflict is aborted but the
  first step is kept, so the branch is not exactly as it was. A conflict lists
  its `conflicts`, and `generated` names those whose header says "Code
  generated": resolve the source and regenerate, never hand-merge. That scan
  is time-limited, so on a slow host later files can go unmarked.
- **Checkout, create and rebase refusals** (#1672). None of these guards has a
  `force`: each refuses, and leaves the checkout exactly as it was (a rebase
  that conflicts is the one exception: see "Rebase and the remote head"), when
  - the tree has uncommitted changes, untracked files included
    (`dirty-tree`), or a merge/rebase/cherry-pick is stopped mid-way
    (`operation-in-progress`) — a branch create without "Switch to it" is
    exempt, since it never touches the tree;
  - an **active session works in the checkout** (`sessions-active`, `detail:`
    the comma-joined session ids): its effective cwd — the live one on a
    local host — is the project directory or below it, and not inside one of
    its linked worktrees (a `.wt/` or `.mullion-worktrees/` session has its
    own HEAD and is unaffected). Any project's session on the same host
    counts, since two projects may share one clone; a project that is itself
    rooted in a linked worktree guards that worktree. Moving HEAD under a
    running agent would change the files it is editing;
  - another git operation already holds the clone (`busy`);
  - the target makes no sense: `already-current`, `checked-out` (held by
    another worktree, `detail` = its path), `no-such-branch`, `no-such-ref`,
    `already-exists`, `invalid-name`, `detached-head`, `unborn-head`, or
    nothing to rebase onto (`no-base`).

  A rebase that stops on a conflict runs `git rebase --abort` and returns
  `reason: "conflicts"` with the conflicting files; a rebase with nothing to
  do succeeds with `reason: "already-up-to-date"`. A branch whose upstream
  is gone on the remote rebases onto `origin/<default>` instead. The session
  and `busy` guards run on the primary; the rest run on whichever host owns
  the checkout. On a remote host the session guard sees each session's recorded
  cwd only, not its live one — the same gap as the live-session guard below.

- **Task-branch refusal.** Deleting a `mullion/task-<N>` branch belonging
  to a task whose status is `in_progress`/`reviewing`/`failed`/
  `cancelled` refuses (`reason: "task-branch"`, `detail: "#<taskId>"`) — the same
  status set [Task Master's Retry](tasks.md#lifecycle) checks out for
  resuming work. `force` overrides the refusal **and will break Retry**:
  once the branch is gone, `resumeTaskWorktree`'s `git worktree add` has
  nothing to check out and 502s `worktree-failed` — the same failure mode
  as a crashed retry attempt with no automatic cleanup (see
  [`tasks.md`](tasks.md#known-limitations)). The lookup always runs, even
  under `force` — a force bypass is logged (`app.log.warn`) rather than
  silently skipped, so a broken Retry is diagnosable after the fact.
- **Live-session guard.** Removing a worktree with sessions still running
  under it refuses (`reason: "sessions-active"`, `detail:` a comma-joined
  list of session ids) unless `force`. Skipped for the project's _main_
  worktree specifically (nearly every session's cwd resolves under it,
  which would otherwise report a confusing refusal for something
  `removeListedWorktree` already refuses on its own, unconditionally, as
  `reason: "is-main"`). A force bypass here is logged the same way.
- **Validity gate is membership, not a path prefix.** Deletion candidates
  are validated against `listWorktrees(cwd)`'s own output, not a
  `mullion-task-`/`dock-preview-` naming check — this must remove
  dock-preview worktrees, agent-created ones, and hand-made `git worktree
add` ones alike, none of which share a common prefix.

## The background "tidy-up" git does on its own

Sometimes, after a command like `git fetch` or `git commit`, git asks itself
_"while I'm here, should I tidy up this repository?"_ — and sometimes the
answer is yes. It then starts a **background** job that packs and reorganises
the repository's internal files.

That is a git feature, and it is on by default. It is normally harmless. It
becomes a problem in one narrow situation: **if something writes to the
repository at the same moment.** The tidy-up can delete a file that a
half-finished commit is in the middle of writing, and the commit then fails
with a confusing message — _"missing object"_ — pointing at a file that is not
really missing, just eaten ([#1836](https://github.com/s3ntin3l8/mullion-session-manager/issues/1836)).

Your own git does exactly this. Mullion does not introduce the behaviour — but
it adds triggers, and it adds them **on a timer**: the background auto-fetch
runs every `gitAutoFetchIntervalSeconds` (300 by default) in every project
whose auto-fetch is on, whether or not you are looking.

### What Mullion does about it

Every git command Mullion runs — the auto-fetch sweep, the **Fetch** and
**Pull** buttons, the fetch before a push, the WIP commit in a task worktree
— carries `-c gc.auto=0`, which answers "no" to the tidy-up question **for
that one command**. Nothing is written anywhere: not your repository's
config, not your global config, not your files. Your own git keeps tidying up
exactly as it does today.

**A fetch that does not finish** (#4061). A background or manual fetch gets 5
minutes. A fetch that times out or fails leaves git's partial
`objects/pack/tmp_pack_*` file, which git cannot resume; Mullion removes the ones
that appeared during its own fetch, after the fetch's git processes (including
`index-pack`) have exited, and only if no process still has them open and they
stopped changing. Files that were there before, or that another git is writing,
are left alone. A clone whose background fetch times out or fails is logged at
`warn` and retried with a doubling delay (5 minutes up to 4 hours, in memory,
reset by a success); the **Fetch** button ignores the delay.

The same override rides in the environment of an agent session, so an agent's
own `git commit` does not trigger the tidy-up either. That one is scoped to
the session — it ends with it. The cost is that your repository does not
auto-tidy for the length of a session, so it accumulates loose objects until
your own git packs them later.

### What it does NOT cover

- **Your own git.** If you run `git fetch` or `git commit` in your terminal
  while Mullion is working in the same repository, your command can still
  trigger the tidy-up. Mullion cannot prevent that without changing your
  repository's settings, which is your call, not ours.
- **Other tools** that write to the repository.

If you want the tidy-up off in a repository you share with Mullion, turn it
off yourself — one command, in that repository:

```sh
git config gc.auto 0
```

and run `git gc` by hand when you want it, ideally when nothing else is
writing.

### Finding out whether it happened

If a repository does get damaged — by your own git, or by another tool — the
Git panel has a **Check** button. It runs a read-only health check on the
repository and says plainly whether it is whole, and if not, what is wrong with
it (how many zero-byte objects, how many `git fsck` errors).

### Disk growth: packs and orphaned temp files

Mullion turns git's automatic gc off, so a clone that is fetched often can
grow without bound. The health check (and `make git-doctor`) therefore also
reports, from `git count-objects -v`, the pack count and size and the garbage
(mostly `tmp_pack_*` files left by killed fetches) count and size. When garbage exceeds
1 GB, or packs exceed both 50 in number and 5 GB, it adds a finding saying how
much space is involved. That finding is not damage: the clone stays "healthy".
Superseded packs are reclaimed by hand: run `git gc` when no agent is pushing.
`make git-doctor APPLY=1` also removes `tmp_pack_*` files in `objects/pack` not
modified in the last 24 hours, not open in any process and owned by the same
user (other garbage, such as `tmp_idx_*`, is left alone) and reports the bytes freed. It never runs `git gc` or `git prune`.

### Repairing it from the panel

When the check finds damage, the panel offers a **Repair** button. It is
never a one-click button: it arms first, and before you arm it the panel
shows what the repair would do —

> Repair will quarantine 3 damaged object(s), fetch from origin, and rebuild
> 2 index(es). Damaged objects are MOVED into a quarantine directory inside
> the git directory — nothing is deleted.

— and only the second click runs it. A damaged object is **moved**, never
deleted, so the clone's object store can be put back by hand if the repair
turns out to have been the wrong idea.

The repair reports what it actually did: how many objects were moved (and
where), whether the refs came back from origin, which indexes were rebuilt,
which were left alone (and why), and whether the clone is whole again. An
object that was never committed and is not on the remote cannot be recovered
by anything — the panel says so plainly rather than calling the clone whole.

For a project on a **remote host**, the repair runs on that host, on the
agent that owns the clone.

### Repairing it by hand

The same repair is available from the command line, on the machine that holds
the clone:

```sh
make git-doctor APPLY=1 DIR=/path/to/the/clone
```

The command line is also the only way to force the index rebuild when the
staged content is not in the working tree — the panel never offers that,
because `--force` discards what you staged.

`DIR` is the clone to work on; it defaults to the current directory, so
`make git-doctor` from inside a clone inspects that clone. The repair never
deletes anything — a damaged object is MOVED into a `gc-quarantine-*`
directory inside the clone's git directory, where it can still be recovered by
hand.

In a **release install** there is no `make` and no `tsx`; the script itself is
in the install, and the compiled doctor sits next to it in `dist/`:

```sh
node scripts/git-doctor.mjs --apply /path/to/the/clone
```

For a clone on a remote host, run it there (the same Mullion checkout, on
that host).

### Turning Mullion's fetches off entirely

If you would rather Mullion did not fetch in a repository at all, that is
already a setting:

- **per project** — the auto-fetch toggle in the Git panel (`autoFetch: false`);
- **everywhere** — set `gitAutoFetchIntervalSeconds` to `0` in Settings →
  Projects & previews.

Mullion still fetches when you click **Fetch** or **Pull**, and before it
pushes a branch.

## Relationship to Task Master's own worktree lifecycle

Task Master's `mullion-task-<id>` worktrees already have their own
automatic reconciliation — created at claim time, removed on `→ done`/
`→ failed` when clean, with a periodic orphan sweep and a fresh-claim-time
clear (see [`tasks.md`](tasks.md#worktree-lifecycle) and
`.claude/skills/mullion-review-invariants/SKILL.md`'s "two worktree
concepts" section). GitPanel's manual actions are the
human-triggered counterpart that covers **every** worktree, not just
task-scoped ones — and, per the task-branch guard above, can knowingly
break a task's own automatic lifecycle if used with `force` on a
resumable task's branch.
