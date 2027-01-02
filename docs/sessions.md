# Starting a session

Every session starts in the New session launcher
(`frontend/src/launchers/SessionLauncher.tsx`, launching through
`frontend/src/launchers/useSessionLaunch.ts`); the command palette leads into
it:

- **The New session launcher** — the one place a session starts. It opens
  from a sidebar project's "+" (with that project preselected, still
  changeable), the sidebar's "Launch a session" when a workspace is empty, the
  left rail's "+" under the open panes (on the two halves, the "+" of each
  half), the empty workspace's "Launch a session" under a touch pointer, on the
  phone the session switcher's "New session", and a pane's **Split right** /
  **Split down** (with the pane's project preselected; the session, or an
  existing one opened from the touch sheet, lands beside that pane). Those two
  are buttons in the pane's header, and pane menu entries only while the
  header is too narrow to show them; the two halves and the phone have no
  split.
- **The command palette** (⌘K / Ctrl+K, and the left rail's command box) —
  commands, sessions and workspaces. It starts no session itself. Its first
  entry, **New session…**, opens the launcher on the palette's project, so
  ⌘K then Enter gets there. Agents, shells and scripts are not listed until
  you type a name; choosing a match opens the launcher with that project and
  entry preselected and **Launch** focused,
  so Enter launches it. The one exception is the search-only "Open session on
  branch …", which starts the default agent on that branch directly.
  On an empty query the palette lists the same rows on every layout tier, in
  two groups: **Create** (New session…, New workspace) and **Go to** (Task
  board, Browser, Project ›, Settings). Browser opens the active session's
  agent browser, or the project's preview targets when there is no session
  pane (or the server's browser feature is off). Everything parameterised or
  rare (GitHub, a PR, a branch, a saved preview URL, Devices, Hosts, …) is
  found by typing.

## Files a new worktree gets (`.worktreeinclude`)

A new worktree has the repository's tracked files and nothing else: no
`node_modules`, and none of the gitignored files a project needs to run, such
as a `.env`. A project lists those in a `.worktreeinclude` file at its root,
one path per line relative to the root (`#` starts a comment, blank lines are
ignored):

```
# Without it the dev server refuses to boot.
.env
```

When Mullion cuts a worktree for a session, it copies each listed file or
directory from the project's **main checkout** (not from whichever worktree the
session was launched in) into the new worktree:

- an **isolated** session (the launcher's **Isolate in a new worktree**, or
  **promote to worktree**), and a child spawned with `--isolate` by a session
  that is not Task Master's;
- a **Dock branch preview** ([`dock.md`](dock.md#branch-selection));
- a Claude Code sub-agent's own worktree under `.wt/` (the `WorktreeCreate`
  hook, [`agent-hooks.md`](agent-hooks.md)).

The copy runs on the host that cut the worktree, so a remote host copies from
its own checkout. It keeps each file's mode, never overwrites a file that is
already there, skips symlinks (and symlinks inside a listed directory), and
drops any path that leads outside the repository. A missing entry, or a
missing `.worktreeinclude`, is simply skipped. List only gitignored paths: a
copied file git does not ignore shows up as untracked, and an untracked file
keeps an isolated worktree from being reclaimed.

**A copied `.env` with a relative `DATABASE_URL` gives that worktree its own,
empty database**, not the main checkout's data.

**Task Master's worktrees never get the copy**: a task's worktree, its retry,
its reviewer's, a worktree a Task Master session's own
agent makes through the hook, and a worktree Mullion cuts for a child a Task
Master session spawned. Those
sessions run unattended, and a `.env` usually carries the project's dev
secrets. Neither do the worktrees setup and scaffold generation cut. One
exception remains: a Claude Code child that a Task Master session spawned
registers its own sub-agent worktree hook _with_ the copy, because the
adapter only sees the session's own `taskId`, and a child carries none
(the `WorktreeCreate` row in [`agent-hooks.md`](agent-hooks.md) describes
the hook and its `create --no-include` form).

Only the main checkout's own `.worktreeinclude` counts: a branch cannot widen
the list for itself, and the list takes effect once the main checkout has it.
A remote host whose agent predates this ignores the request and cuts the
worktree without the copy.

## The launcher

The choices come in one order, on desktop and on touch. Where and the agent's
options are a form: a fixed label column and a control column, every dropdown
filling its column (a long name ends in an ellipsis). On the sheet (phone,
fold, tablet) each label sits above its control. Nothing appears, disappears
or moves when a switch is flipped or a menu opened, so the rows below stay put.

1. **Where**
   - **Project** — the dropdown's last entry is **Add project…**, for the
     pointer: the arrow keys, End, PageDown and typeahead in the dropdown stop
     at the projects, so a key never opens the Add view by surprise. From the
     keyboard, Add project… is in the ⋯ menu. The **⋯**
     beside it opens the chosen project's menu: **Edit**, **Git pull**,
     **Delete project** (a second click confirms) and **Add project…**. It is
     an anchored menu under a mouse and a bottom sheet under a coarse pointer;
     Escape or a press outside closes it and returns focus to the ⋯. A pull's
     result is a toast.

     **Git pull** (here and in the sidebar's project menu) pulls every checkout
     of the project: its own one and each one on another host, all at once,
     fast-forward only. A host that is offline or drained is not asked. With
     one checkout the entry is enabled only when the branch is behind; with
     several, whenever one of them can be reached, since Mullion does not know
     how far behind the others are. The sidebar then shows one line per host
     under the project, naming the branch when it is not the default one;
     **Retry** pulls that host again, and the lines go away by themselves once
     all succeeded. The launcher shows one toast when every host has answered.

   - **Workspace** — on the phone only, and only when there is more than one
     workspace: where the new session joins (see "A session opened on the
     fold or the phone" below). It starts on the phone's active workspace and
     lists them all, a grouped one as "Group / Workspace", in the rail
     picker's order. On the desktop and the two halves the rail's workspace
     chip shows and switches the workspace instead.
   - **Host** — only for a project that reaches more than one host (see
     [`multi-host.md`](multi-host.md)).
   - **Worktree** — a switch, **Isolate in a new worktree**, with the base
     branch beside it. The branch dropdown is always there, disabled while the
     switch is off; a launch placed on another host shows "the host's default
     branch" instead (the server picks it). A project with no branches (not a
     git repository, or none committed yet) says "No branches"; a failed
     branch list says so and offers Retry. Either way the switch stays off. Switching project picks the new project's default
     branch.
2. **Agent** — the project's detected agents as tiles, minus the ones hidden
   in Settings → Agents; the default agent starts selected. A small
   ⚠ on a tile marks an agent that skips permission prompts by configuration
   (Settings → Agents, or the launcher's own `skipPermissions` in
   `.crs/actions.json`).
3. **Options** — the selected agent's:
   - **Model** — this session's model; "Default (…)" leaves it to Settings →
     Models. Not shown for a command that already passes its own `--model`.
   - **Permissions** — the **Skip permissions** switch (skip permission prompts)
     starts at the agent's configured value and overrides it for this launch
     only; the text beside it says which applies.
4. **Shells and scripts** — shells, `package.json` scripts, `tasks.json` tasks
   and `.crs/actions.json` actions. Most have no options and launch on click.
   A row whose command runs an agent that takes a model (a custom
   `claude --foo`, say) is selected on click instead, as a palette-picked row
   is, and shows the **Model** choice under Options (only that; skip
   permissions applies to agent tiles); **Launch** or Enter then starts it with
   the chosen model. A command that already passes `--model` has no Model
   choice and launches on click.
5. **Launch** — starts the selected agent.

**Add project** and **Edit project** replace the launcher's body with the
project form and a **Back** control, rather than opening a dialog over it.
Back, Escape, Cancel or a successful save return to the launcher, with the
choices made there kept, a new project selected, and focus on the control that
opened the form.

The Add view starts with a **Choose from N discovered repositories** row: the
repositories Mullion found under the project roots (Settings → Hosts) that
are not projects yet. It opens them as their own view, with a search field when
there are more than eight; **Add** on one adds it, selects it and returns to the
launcher, and Back returns to the form with what was typed in it kept. While
the scan runs the row says so; when it finds nothing, or no project roots are
set, a hint links to Settings → Hosts instead. The scan runs only while the
Add view is open. On a touch device the form opens without focusing the path
field, so the on-screen keyboard stays down: the row takes focus once the scan
shows it, unless you have already moved to another control.

Selecting an agent and launching are two steps, so its model and permission
override can be changed first. A double click on a tile launches it directly.

A failed launch (an unreachable host, a bad base branch) is shown inline and
leaves the launcher open, so the choice can be fixed and launched again.

### Desktop

A dialog, fully keyboard-operable. Focus starts in the filter: typing filters
the tiles and the list, and Enter launches the selected agent (or, with no
agent left, the first shell or script). ↓ moves into the tiles, where the
arrow keys move the selection, and on into the list. Escape closes the dialog
and returns focus to the button that opened it.

### Touch

Under a coarse pointer the launcher is a sheet, full width on a phone, with
targets of at least 48px and no filter field (so opening it never raises the
on-screen keyboard). It has a second tab, **Open existing**: the sessions by
project, the project named under each title — the project groups of the
phone's session switcher (without its "Needs you" and "Open panes" groups),
because a touch layout has no sidebar to pick a session from. Each row shows
the session's status dot and has a menu button with **Open** and the kill
entries (see "Ending a session"). The desktop dialog has no such tab: there the
sidebar lists sessions.

**Copying terminal text.** There is no way to select text inside the terminal by
touch, so the key bar's **Copy text**, a long-press on the terminal and the find
bar's **View scrollback as text** open a sheet with the text in a read-only box,
and **Copy all**. It holds the terminal's history, and while a program is on the
alternate screen the screen as it is now; a program that runs fullscreen all
along keeps no history.

For such a program, when the agent writes a transcript (Claude Code, Codex), the
sheet has a **Conversation | Screen** switch and opens on **Conversation**: the
newest 50 entries of the agent's own transcript, each message headed **You** or
**Agent** and each tool call on one line, with **Load older** above them. It is
read when the sheet opens and does not update while it is open. If it cannot be
read (no transcript reported yet, the session not running, its host unreachable
or too old), the sheet shows the screen and says why. **Copy all** copies
whichever is showing.

## A session opened on the fold or the phone

Between 800 and 1099px (the two halves) and on the phone, the workspace you
see is a view of this device only, and its layout is never saved there. A
session you open there still reaches the shared workspace. The open is
recorded on the server, and the next time a desktop (or any client that saves
the layout) shows that workspace, it adds the session's pane without switching
to it. The pane goes beside the session it replaced on the fold. A pane that
is already there is split into two rows; once every column has two rows, the
session becomes a tab. Its tab carries a small blue dot (and ", new" for a
screen reader) until you first show it at that desk: click its tab, reach it
from the keyboard, or focus the split pane. The dot only tells you the
workspace gained a pane; it is not an attention state and does not notify. It
lives in that browser tab only, so a reload (or switching to another
workspace and back) drops it. Closing a pane on the fold or the phone only
closes it there. If the desk has not added it yet, the open is withdrawn. Killing a
session there closes its pane at the desk too. See
[`architecture.md`](architecture.md), "Two halves", for the placement rule.

A session started on the phone joins the phone's active workspace, the last
one you showed there (the session switcher changes it when you open a session
that lives in another workspace). The launcher's **Workspace** row says which
one that is, and lets you pick another: starting the session then records its
open for the workspace you picked, and the phone switches to that workspace to
show it. The workspace you were in is left as it was. The choice holds for
that one launch: closing the launcher without starting a session changes
nothing, and the next open starts on the active workspace again.

## Child wake messages

A session that spawned child sessions is told when one of them stops, so it does
not have to sit in a `wait_for_session`. Mullion queues one `system` message for
the live parent, typed in once the parent is idle
(`sessions.notifyParentOnChildFinish`, on by default;
`src/services/child-finish-notifier.ts`).

- **Finished its turn** or **exited**: the child's name and id, with up to 2 KiB
  of its final message quoted as the child's own output. A turn is reported once:
  Claude Code's `idle_prompt` notification a minute later does not repeat it.
- **Stopped on an API error** (a `stop_failure` hook): for example `Child session
12 ("docs") stopped on an API error (rate_limit), resets 14:05 UTC. It is still
running; prompt it to continue.` The reset time is there when the provider
  stated one. Such a turn is never reported as finished, and Claude Code's
  `idle_prompt` notification afterwards does not end it a second time.
- **Waiting on a human**: see "The review gate" in
  [`agent-hooks.md`](agent-hooks.md).

No message follows a result the parent already has: a `sessions.wait` of its own
that returned done, gone or the turn's API error, or a kill it made itself.

## Fan-out quota warning

Children on one agent spend one provider quota. When a parent spawns a child and
the quota is already nearly used, the `sessions.spawn_child` reply
(`spawn_child_session`) carries a `quotaWarning`. The child is created either
way: nothing is blocked or queued. A parent should treat the warning as a reason
to spawn fewer children, or to stagger them.

The field is added when all of these hold:

- [Runway](tasks.md#runway-quota-headroom) is configured, and `runway.providerMap` maps one of its
  providers to the child's agent.
- At least one of that provider's cards, neither stale nor unlimited and whose
  reset time has not passed, has used
  `sessions.fanOutQuotaWarnPercent` or more of its window (default 70; `0` turns
  the warning off; Settings → Sessions).
- The parent now has two or more live children on that agent.

`windows` lists only the windows at or over the threshold. The spawn reads the
quota Mullion already has cached and never waits for Runway, so an install where
nothing else polls it (Task Master off, no quota view open) can give its first
spawn after a restart no warning.

## Two screens on one session

A session has one terminal size, shared by every screen that shows it. The size follows the screen in
use:

- A dashboard that opens a session nobody else is showing sets the size, as does one whose pane is
  resized while the size is still the one it set.
- Clicking, tapping or typing in a terminal takes its size over. Opening, scrolling,
  hovering or restoring a workspace does not.
- The other screens show the terminal at that size: with a smaller font if it does not fit (down to
  8px, then it is cut off), with empty space if there is room to spare.

When the other screen is closed, the terminal keeps its size until you click or type in it.
`mullion session attach` in a terminal always sends its own size.

## Typing with an Android keyboard

In an agent's session the keyboard applies its corrections, as in other apps. It can also change a
file name or a command you type to the agent. In a shell it only suggests, and so it does in every
terminal on an iPhone or iPad.

## Ending a session

Killing a session ends its program and closes its pane. **Close pane** (and a
pane's ×) is not that: it only detaches your view, and the session keeps
running.

Where a session can be killed:

- **Desktop (the grid)** — the sidebar row's "End this session" button, and the
  pane's `⋯` menu.
- **Two halves (fold, tablet)** — the `⋯` menu in a half's header; the
  long-press (or right-click) menu of the session's rail entry, left or right;
  and, for a session that is not open, the row menu in the launcher's **Open
  existing** tab.
- **Phone** — the session picker: the active row's `⋯` menu, and the menu
  button on every other session row under a project. **Open existing** has it
  too.

A kill takes a second tap. **Confirm before kill** (Settings → Session
management) turns that off, except for a session with running children. An
ended session has no kill entry. A kill from a list leaves the list open, so
several sessions can be cleaned up one after another.

### Detaching a child

**Detach from parent** in a child's pane or row menu, or **Detach N children** in its parent's, makes
a child an ordinary session: it keeps running, moves out from under its parent, no longer wakes it
and is not ended with it. Agents use `mullion session detach-child <id>` or the
`detach_child_session` tool; a child an agent lets go that way still counts against its limit of
running children, and can have none of its own. It keeps the lower priority it was started with, as it does when its
parent ends. A child of a Task Master session cannot be detached, since its restrictions come from
that task.

### When the host cannot stop it

A kill marks the session as ended even if its host could not stop it: the host
is offline, restarting, too slow, or answered with an error. The session row
keeps the stop as owed (`stop_pending_since`) until the host confirms it, also
across a restart of Mullion.

On the reconcile tick (**Settings → Session management**), Mullion asks the
session's own host whether it is still running. A session reported as gone is
settled; a running one is terminated again; no answer, or an unknown one,
changes nothing. The first retry comes with the next tick. Later attempts for one
session are about a minute apart at first and grow to 30 minutes, with no
give-up, and a host gets at most three terminates at once.

After a restart, the first pass also asks each host once about its killed
sessions created or last attached in the past 14 days, which finds leftovers
from before the stop was recorded.

When a session is still running after 10 minutes of owed stops, its host's entry
in **Settings → Hosts** says how many stopped sessions are still running there.
The count includes only sessions the host has reported as running.

## Killing a session that has children

A session that spawned child sessions (`parentSessionId`) can be killed two ways,
matching `DELETE /api/sessions/:id?cascade=detach|kill`. While the session has
**live** children, every kill control listed above offers both choices, each armed and confirmed on its own (arming one does not arm the
other, and the "Confirm before kill" setting does not skip the confirm step):

- **Kill this session only** (the API's default, `cascade=detach`): the children
  keep running, unparented.
- **Kill with N children** (`cascade=kill`): the children end with it.

With no live children there is a single kill control and the request carries no
`cascade`.

## Promote to worktree

Promote starts a **replacement** session in a new worktree and kills the
original. The replacement keeps the command, name, permission setting, model,
small model and launch environment variables.

## GitHub credentials of a session

A session's `git` and `gh` act on GitHub with a token Mullion supplies
([which token each role gets](multi-host.md#github-auth-for-sessions-on-a-remote-host),
on the local host too). The role follows who is acting:

| Session                                               | Role           |
| ----------------------------------------------------- | -------------- |
| One you drive, and a child of one                     | `manual` (you) |
| A Task Master worker, and a child of one              | `worker`       |
| A Task Master reviewer, and a child of one            | `reviewer`     |
| One whose parent or origin Mullion can no longer tell | `reviewer`     |

- **A child never gets more GitHub access than its parent.** In a
  coordinator's child in another project, the token is for the child's own
  project's repository, with the parent's role.
- **The role is decided once, when the session starts**, and stored on it. It
  stays when the task finishes, when the parent ends and the child is detached,
  and after a restart.
- **A replacement keeps it**: restore, handoff (also to another host) and
  promotion to a worktree.
- A `worker` or `reviewer` session, child or not, never falls back to the
  host's own GitHub login, also when Mullion has no token for it, and its
  `git push origin` is blocked as a task session's is.

## The opencode model on another host

An opencode session's `model` may have been chosen by the caller, inherited from
the parent session or taken from the Medium tier in Settings → Agents, and all of these name the
primary's providers. A remote host therefore checks it before launching, against
its own `opencode models` list, run in the session's `cwd` so that providers from
the project's own opencode configuration (`opencode.json`, `.opencode/`) count
(cached per directory for an hour; a miss is confirmed against a fresh one). The
model pickers and `list_spawn_models` still list without a project. If the model
is not there, nothing is launched and the spawn fails with the host's name, the
model and what to do: choose another model, or log in to its provider on that
host.

A host whose `opencode models` fails, times out or lists nothing launches
unchecked and logs a warning. A reattach or an already running session is not
checked, nor are other agent CLIs, `smallModel`, or sessions on the primary.
The list does not see a session's own `env`, so a provider configured only there
is still refused.

## Child sessions run at lower priority

A child session (one with a `parentSessionId`) launches with the same limits as
a Task Master worker: `CPUWeight=25`, `IOWeight=25` and a place in the
[shared background limit](#the-shared-background-limit), so fanned-out work does
not starve the sessions a human is typing in. Neither has a CPU quota of its
own, except when that shared limit could not be set up: then each gets a
`CPUQuota` of 45% of the host's cores (at least two). If
`MULLION_SESSION_CPU_QUOTA` is set below that figure, a child gets it as its own
quota either way. Sessions a human starts are unchanged.

- It applies on whichever host runs the child, using that host's cores and
  setting. Only a systemd host has these limits; an agent host on a build that
  predates them still starts the child, without them.
- Relaunching a child from its row (promote, restore) keeps the limits, and so
  does a handoff or side session started from it.
- Such a replacement has no parent, so killing the old parent does not kill it.
  Its row records the limits, so it keeps them when it is relaunched again, as
  does a child whose parent was killed with "detach" (children created before
  the row recorded this lose them then).
- Scopes that are already running are not changed.

### The shared background limit

The weights above apply to each session by itself. All background sessions of a
host (Task Master workers and child sessions) also share one limit, so that
several of them cannot take the whole machine between them. On a systemd host
they run in the slice `app-mullionbg<instanceId>.slice`, set to:

- `CPUQuota`: the current
  [cores for all background sessions](#cores-and-shares). That is at least
  "Guaranteed CPU" percent (default 70) of the host's cores, rounded down
  to whole cores (at least one): 19 of 28 cores, or 11 of 16. While the rest of
  the host is idle it rises up to "CPU when idle" percent (default 90): 25 of
  28\. Equal weights divide it between the sessions, so one session alone can
  use all of it.
- `MemoryHigh`: "Background memory" percent (default 70) of the host's memory,
  given to systemd in bytes. A
  percentage would be resolved against the physical host, even in a container.
- `CPUWeight=50` and `IOWeight=50`, compared with the server and with manual and
  dock sessions, which stay outside the slice.

The server applies these at every boot, on the primary and on each agent host,
with `systemctl --user set-property --runtime`, starting at the guaranteed
value; running sessions are not restarted. If that fails, it logs a warning and
launches sessions without the slice, each with its own quota.

Afterwards the limit follows the resource manager:

- Only a changed value is written, one `systemctl` call at a time; a value that
  arrives while one runs replaces the waiting one. A failed change is logged
  once and tried again with the next resource reading.
- The limit goes back to the guaranteed value when the manager has no reading,
  when the last background session ends, when the server stops, and when no
  reading has arrived for 15 s while cores are borrowed.
- With both percentages at the same value it never changes.

The three percentages are per-host settings (Settings → Hosts → the host's **Settings**;
`backgroundCpuPercent`, `backgroundMemoryPercent` and
`backgroundCpuBorrowPercent` on `PATCH /api/hosts/:id`, a whole number from 10
to 100, or null for the default of 70, 70 and 90). A borrowing value below the
guaranteed one is refused; raising the guaranteed value above a stored
borrowing value is allowed and means no borrowing. A change applies at once, to
running background sessions too. For a remote host the primary sends the
percentages to `PUT /internal/background-pool` and the agent computes the limits
from its own cores and memory. The primary sends them again when it boots and
whenever the host's channel connects, so an offline or restarted host catches
up; until then a restarted agent uses the defaults. An agent build without the
route keeps 70% until it is updated, and one that predates borrowing ignores the
third value. macOS has no such limit: there the guaranteed value only sets the
number of test workers. A session launched before this limit could borrow keeps
its own 45% quota until it is relaunched.

#### On Windows

The masters of background sessions join a parent job object of the instance
before they create their session's own job, which nests inside it. The parent
job has a CPU rate control as a hard cap: the current cores for all background
sessions, as a share of all the machine's cores. A change applies to running
sessions. The agent opens the parent jobs but never joins one, so neither it nor
interactive sessions are limited. No handle of such a job ends anything when it
is closed, and a job with sessions stays findable while the agent or any of its
masters runs, so an agent restart keeps both the limit and the sessions.

There is usually one parent job. The first master to join it nests it under
whatever outer job that master is in, and Windows then refuses masters from
another one. That happens after a restart that puts the agent in a new outer job
(some service wrappers or terminals do) while older sessions still run. Such a
master joins the next of up to eight parent jobs (the same name with `-2` to
`-8`). The cap is divided equally between the parent jobs that have processes,
however many sessions each one holds. Windows accepts no rate below 1 (0.01% of
the machine), so their caps together are at most the larger of the cap and the
number of those jobs. It is divided again at each launch, each change and each
CPU reading, so when the sessions of one have ended, the others get its part at
the next of these. The agent then also releases its handle to the empty one. A
job keeps its nesting while any handle to it is open, so the released name is a
new job the next time, which a master from any outer job can join; it is capped
before the program starts. A job with processes, or one that cannot be queried,
is not released.

If Windows refuses a cap while dividing, the agent logs one warning (again only
after a division has worked in between), stops reporting the limit until then,
and tries again at the next of these. The session still starts.

There is no memory limit: a job memory limit makes allocations fail instead of
slowing the program down. "Background memory" only counts towards the number of
test workers there. The weights (`CPUWeight`, `IOWeight`) do not exist either.

If the parent job or its rate control cannot be set up (an outer job forbids
it, or Windows is too old), the agent logs one warning and launches background
sessions without the limit; it tries again at each launch and each change. A
session can also fail to join any parent job (its outer job forbids nesting, or
all eight have processes and nest under other ones). That is logged once, those sessions
run without the limit, and the host stops reporting it. The host reports whether the
limit is in place (`backgroundCpuLimit` in its capacity); until it does, for
example on an agent that predates the limit, the host's settings say that the
value only sets the number of test workers. Sessions that were already running
when the agent was updated are not limited until they are relaunched.

### Cores and shares

Each host calculates how many cores its background sessions get together and
each one's share (`services/resource-manager.ts`, evaluated after each
[resource reading](architecture.md#resource-readings)). The cores for all are
applied to the limit above. The worker numbers reach each session's next command
(see [the current number in each command](#the-current-number-in-each-command)).
**The shares are not applied yet:** no limit follows from them. The host
capacity report carries both as `resources`, absent while no background session
runs, unless the host is [overloaded](multi-host.md#overloaded-hosts).

With N the logical cores, G the guaranteed cores (the "Guaranteed CPU" percent
above), B the most that may be borrowed ("CPU when idle" percent of N rounded
down, never below G) and F the busy cores of everything else:

**Cores for all background sessions.** The target is `floor(N - F - 0.1 * N)`,
kept between G and B; with F unknown it is G. The value starts at G. It is
lowered at once, going by the average of F over the last 10 s. It is raised only
after the target has been above it for 30 s without a break, and then to the
lowest target of those 30 s. A changed setting that moves the value itself
applies at once and starts the 30 s over.

| 28 cores, 70% guaranteed, 90% borrowing | Cores for all |
| --------------------------------------- | ------------- |
| Everything else idle                    | 25            |
| Everything else uses 5 cores            | 20            |
| Everything else uses 8 cores            | 19            |

**Share of each session.** A session is _working_ when its agent is in a turn,
or when it used at least 0.5 cores on average over the last 15 s. An agent
waiting for a permission, an answer or its next prompt is not in a turn, and
Escape or Ctrl-C typed into its terminal ends one. Only an
agent with hooks can be in one; for the others, and for any session right after
a server restart, only the measured use counts.

- `fair` = cores for all / number of working sessions.
- A working session leaves `fair - min(fair, its use + 1)` unused; the extra
  core is headroom. With its use unknown it leaves nothing.
- A working session's share is `fair` plus what the other working sessions leave
  unused.
- A session that is not working gets `fair` as if it were one more working
  session.

**Number of test workers.** The share rounded down, calculated with at most G
cores for all, so that a test run keeps its workers when borrowed cores are
taken back. At most one worker per GB of memory still available to background
sessions (not counted on macOS), at least 2, at most N.

### The current number in each command

A background session starts with the manager's number in `VITEST_MAX_WORKERS`,
`PYTEST_XDIST_AUTO_NUM_WORKERS` and the `-j` of `MAKEFLAGS`. Whenever the number
changes it is written to `<sessionsDir>/<id>.workers`, and the next command shell
reads it from there (`MULLION_WORKERS_FILE`), using builtins only. A test run
that already started keeps its workers.

A variable is replaced only while it holds the number Mullion last set
(`MULLION_WORKERS_SET`), and `MAKEFLAGS` only while it is exactly Mullion's own.
A different value from the session's environment, a startup file or in front of a
command is left alone. The one limit: a value equal to the current number, set
later by a startup file, the interactive shell or a command prefix, cannot be
told apart from Mullion's and is replaced at the next change. A missing or
invalid file changes nothing and prints nothing.

Only bash and zsh command shells read the new number: bash through `BASH_ENV`
(your own `BASH_ENV` still runs first), zsh through the `ZDOTDIR` shim's
`.zshenv`, which only a session whose `$SHELL` is zsh has; a `~/.zshenv` that
sets `ZDOTDIR` sends later zsh shells past it, so they keep the launch value.
`sh`, `dash`,
PowerShell, cmd and fish keep the launch value, as does a shell started with a
cleared environment. Interactive sessions are not affected.

Which shell each agent CLI runs its commands in, from documentation and source
(December 2026; none was started to check, and a CLI release can change it):

| CLI         | Linux and macOS                                                                                                                                                                                                                    | Windows                                                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `CLAUDE_CODE_SHELL`, else a bash or zsh `$SHELL`, else zsh, then bash ([env vars](https://code.claude.com/docs/en/env-vars)): **current number**. Some sandboxed commands drop `BASH_ENV` and keep the launch value                | Git Bash for the Bash tool: **current number**. The PowerShell tool keeps the launch value ([tools](https://code.claude.com/docs/en/tools-reference)) |
| Codex       | the account's login shell (not `$SHELL`), `-lc` or `-c` ([`shell_detect.rs`](https://github.com/openai/codex/blob/main/codex-rs/shell-command/src/shell_detect.rs)): **current number** for bash, and zsh when `$SHELL` is zsh     | PowerShell, else cmd: keeps the launch value                                                                                                          |
| opencode    | the configured shell, else `$SHELL`, else zsh (macOS) or bash (Linux), `-c` ([`shell/select.ts`](https://github.com/anomalyco/opencode/tree/v2.6.7/packages/core/src/shell)): **current number**. fish or nu keep the launch value | the configured shell or `$SHELL`, else PowerShell first: keeps the launch value unless that shell is Git Bash                                         |
| agy         | closed source. Its tool description names `bash -c`, which would read the current number; **not verified**                                                                                                                         | not verified: assume it keeps the launch value                                                                                                        |

## The subagent registry

Each session record lists its subagents in `subagents[]`, next to the running
`subagentCount`. A closed entry has `endedAt` set, and `endReason` says how it
was closed (absent from an older remote agent):

- `stopped`: its `SubagentStop` arrived.
- `stale`: no stop arrived within the busy max age
  (2 hours).
- `interrupted`: the parent's turn ended on a `stop_failure` (a rate limit, for
  example), or the session ended. Every open entry is closed and the count is
  reset. A `SubagentStop` that arrives afterwards only adds the final message.

A normal turn end closes nothing: a background subagent outlives the turn.

## Reading a subagent's conversation

A Claude Code session's subagents show as chips under its row. Expanding a chip
shows the final message and the file and tool-failure counts; when the subagent
reported a transcript (`hasTranscript` on the subagent record, #3996) it also
offers **View conversation**. That opens a read-only dialog over
`GET /api/sessions/:id/subagents/:agentId/transcript` with the user, assistant and
tool entries in order. The text of every entry is shown as text, never as HTML.

- **Load more** reads the next page from the last `nextSeq`.
- **Refresh** (a running subagent only) reads whatever was written since. If the
  transcript file changed underneath the cursor (a resume or a compaction), the
  view starts over from the top instead of mixing two conversations.
- It has loading, empty and error states (with **Try again**); a failure on a later
  page keeps what was already read.
- Escape, the backdrop and Close dismiss it, and focus goes back to the control
  that opened it. On a phone-width screen it fills the screen. It cannot send input to the
  subagent.

## Queueing a prompt for a session

In the dashboard, an agent session's `⋯` actions menu (desktop tab, phone session bar,
and fold half header) offers **Queue prompt…** (hidden for plain shells and agents
without prompt-delivery support). It opens a multi-line composer (`Ctrl`/`⌘`+`Enter` submits) that
also lists waiting items (with edit and delete, plus a future `notBefore` time when
set) and recent items (showing any refusal or expiry reason). While items wait, the
desktop tab shows a queued count badge and the menu trigger shows a dot; the menu item
itself shows the waiting count.

`POST /api/sessions/:id/queued-prompts` hands text to a session that may be busy; it
rides the durable message queue (`session_messages`, `source: "human"`), so a restart
does not lose it.

| Request                                     | Does                                                                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `POST …/queued-prompts {text, ttlSeconds?}` | Queues it (`202`, the row). `ttlSeconds` is 1 s to 7 days; the default is 24 h.                                         |
| `GET …/queued-prompts`                      | Every waiting and recently finished row for the session, any source: `source`, `text`, `status`, `notBefore`, `reason`. |
| `PATCH …/queued-prompts/:messageId {text}`  | Replaces the text of a row still `queued` (`409` once it is being typed or finished).                                   |
| `DELETE …/queued-prompts/:messageId`        | Cancels a row still `queued` (`204`; `409` otherwise).                                                                  |

- **When it is typed.** An idle session gets it at once. A busy one, or one on a
  permission or question dialog, gets it when it is next ready: delivery is
  re-checked before the text is typed and again before Enter, so it never answers a
  dialog. It is also held while the human has typed in that session's terminal in the
  last 10 s, so it cannot merge with half-typed input. A prompt that outlives its TTL
  ends `expired`.
- **How it is typed.** As written, with no "Message from session N" frame (that frame
  is for another session's messages). The limit is `MAX_PROMPT_BYTES` (32 KiB, `413`);
  text that is only control characters is `400`.
- **Refusals.** `404` unknown session (or a prompt that is not that session's), `409`
  a session that is gone, `501` an agent with no prompt framing (a shell, `pi`),
  `429` too many prompts already waiting for it.
- **Who may call it.** The same credentials as the rest of `/api`: the deployment token
  or a dashboard login. A session's own hook token is not accepted, and no control
  socket op forwards to these routes, so a session cannot use them. There is no
  sending session, so no cross-project consent applies.
- **Typing quiet period.** Only genuine keystrokes count (`isGenuineUserInput`): the
  automated terminal-protocol writes on the same channel (colour-query replies, theme
  pushes) do not hold a prompt back.
- **Remote sessions.** Delivery reaches a session on another host, and that host
  applies the same 10 s typing quiet period using the last keystroke in its own
  terminal. It also re-checks for a blocking dialog (permission, plan, question,
  review gate, ...) before typing and before Enter.

### Automatic continue after a usage limit resets

When **Settings → Sessions → Continue a session after a usage limit resets**
(`sessions.autoResumeAfterRateLimit`, default **off**) is turned on, an interactive
(non-task) session that records a `rate_limit` `stop_failure` with a future reset time
(parsed by `services/rate-limit-reset.ts`, at most 7 days ahead) gets one queued
`system` prompt (`"The usage limit has reset. Continue where you left off."`) with
`notBefore` set to one minute after the reset.

- At most one pending auto-resume prompt exists per session at a time.
- If the failure event itself carries no reset time (soft limit, mcode, opencode),
  Mullion falls back to the session's recent `stop_failure` history (so a reset-less
  failure after an earlier hard limit with a future reset may still reuse that reset);
  if neither has a future reset within 7 days, nothing is queued.
- It is cancelled if the session makes progress, receives genuine human input, or
  exits before delivery, or if the setting is turned off.
- Delivery uses the durable message queue, so it survives a server restart and never
  types into an approval dialog or over recent human input.
- After 3 consecutive automatic continues delivered with no completed turn (or genuine
  human input) in between, Mullion stops scheduling for that session. The counter is
  stored on `sessions.auto_resume_attempts`, so it survives restarts and queue pruning.
- Task Master sessions are excluded (Task Master manages its own park/resume loop).
- **Local sessions only.** Scheduling listens on the primary's control-socket plugin
  and checks the primary's local PTY map, so sessions hosted on a remote agent host do
  not schedule automatic continues.

### The `rate_limited` status

A session whose turn ended on the provider's usage limit (`errorDetail: "rate_limit"`)
reads as `rate_limited` ("Rate limited", severity `waiting`) rather than `api_error`
(severity `failed`): it is alive and continues after the reset. Every other API error
stays `api_error`. `sessions.wait` and `sessions.children` add `rateLimitResetAt`, and
`sessions.wait` adds `autoResume` (see [`socket-api.md`](socket-api.md)).

rate_limited is shown while the error latch is live; check `rateLimitResetAt` with
`list_child_sessions`. When the 30-minute limit clears the latch before the
reset, the status falls back to `finished` or `idle`.

## A long tool call reads as working

A Claude Code session reports each `Bash`, `WebFetch`, `WebSearch` and MCP
call as it starts (`tool_start`). While one is in flight, silence is not taken
as "waiting for input": no `silence` attention is raised, and the status is
`working` with a detail such as `running Bash, 8m`.

Status precedence around it, highest first:

1. `exited` and `suspended`.
2. The hook-confirmed states: every `awaiting_*`, then `api_error` or `rate_limited`,
   `tool_failure` (once activity has stopped) and `finished`.
3. `needs_input` from any attention signal. A `silence` is skipped while a tool
   call or a background task is running.
4. `working`, while a tool call is in flight.
5. `compacting`, `subagent`, `background`, `working` from output, `idle`.

The call stops counting as in flight when it ends or fails, on any progress
or turn-end report, a new turn, a permission denial, the session exiting, your
own keystrokes, a parent's interrupt, or the stale-status sweep. There is one
slot: with parallel calls, the first one to end releases it, and the usual
60-second silence watchdog applies again. Other agent CLIs do not report a
tool start.

The watchdog covers a turn whose end was never reported. It stays off while a
background task runs, so a session waiting for a background test run reads as
`background`, not `needs_input`. Once a turn end has arrived, it also stays off
until the next turn starts. agy reports no turn starts, so for agy it comes back
as soon as no background task is running.

## Surviving a restart, and a reboot

A session is a `dtach` master inside a transient `systemd --user` scope, so it
outlives Mullion itself: a redeploy, a restart or a crash of the server re-attaches
to the running program and nothing is lost.

Opening a terminal only ever **connects** to a running program; it never starts
one. If the program has ended, the pane says **Session ended**, even before the
reconciler has marked the row. While a launch is still in progress, or when the
host cannot say whether the program is running, the pane retries with its usual
backoff. An agent host on an older build still relaunches on attach.

A **host reboot** kills the scope and the program with it. Mullion cannot bring a
running process back, but it can bring the _work_ back:

- Each session's state file (`<sessions dir>/<id>.state.json`) records the host's
  boot id and the agent CLI's own conversation id. Linux and macOS hosts recognise
  a reboot: the boot id is `/proc/sys/kernel/random/boot_id` on Linux and
  `sysctl kern.bootsessionuuid` on macOS. No other platform does. When the
  reconciler finds a session's scope gone and the stored boot id differs from the
  current one, it marks the row `exited` **and** sets
  `interruptedAt` (and keeps the conversation id as `restoreAgentSessionId`)
  before the state file is cleaned up. For a session on a remote host the agent
  answers both from its own state file and boot id
  (`POST /internal/sessions/restore-info`). Until then a terminal pane that
  reconnects to the rebooted agent is told the session ended, rather than
  starting it again.
- A session so marked reads **interrupted by reboot** in the sidebar and offers
  **Restore session** on its row and in its pane (`POST /api/sessions/:id/restore`).
  With no saved conversation the button asks for a second click first, because the
  agent starts empty. A banner button restores every session that has one.
  Agents use `mullion session restore <id>` or the `restore_session` tool.
- Restore starts a **replacement** session (a new id, like Promote: the old one's
  token, state file and scope are gone) with the same project, command, cwd, name,
  model and environment, then dismisses the old row. If the CLI can reopen its own
  conversation, it does, so the agent resumes where it left off; otherwise the
  command is relaunched fresh and the response says so (`resumed: false`).
  An isolated session's worktree is handed to the replacement. If the working
  directory no longer exists, restore refuses with the path rather than starting
  something that fails.
  The replacement runs on the session's own host, never another. An agent too
  old to take the conversation id refuses the launch and asks to be updated.

| CLI         | Restore                                                  |
| ----------- | -------------------------------------------------------- |
| Claude Code | `claude --resume <id>` (the hook payload's `session_id`) |
| opencode    | `--session <id>`                                         |
| mcode       | `--session <id>` (the hook payload's `session_id`)       |
| Codex       | `codex resume <id>` (the hook payload's `session_id`)    |
| grok        | `grok --resume <id>` (the hook payload's `session_id`)   |
| agy         | `agy --conversation <id>` (the hook's `conversationId`)  |

Codex reports its id only once its hooks are trusted (`/hooks`), and it is
resumed only when the session's command is `codex` with options alone: one with a
subcommand (`codex exec …`), a prompt or shell syntax is relaunched as written.
grok and agy are relaunched as written when their command already picks a
conversation (`-c`, `--resume`, …) or, for grok, a new worktree (`-w`).

A session you did not rename is listed under the title its agent last gave it, also while nothing is
attached to it after a restart and once it has ended. That title comes from the session's events, so
it lasts as long as they are kept. A restored session starts with it as its name.

Restore is never automatic, and it is deliberately narrow: only an interactive
terminal session qualifies, on the local host or a remote one. A dock control has
its own start control, and a Task Master session belongs to the task reconciler.
Anything the reconciler cannot positively attribute to a reboot (no stored boot id,
an unreadable one, a host that is neither Linux nor macOS, an agent that is too
old or does not answer) is a plain exit.

## Side sessions and handoff

Open **More actions** on a Claude Code or Codex session’s desktop tab, mobile
session bar, or fold half header.

- **Ask in side session…** starts a fresh session in the same CLI with recent
  conversation context. Add an optional note to ask a question. The new pane
  opens beside the source where the layout has room, or through the session
  switcher on a phone.
- **Continue in…** lets you choose an installed agent CLI on the chosen host.
  Add an optional note to tell the new agent what to focus on. When another
  host is configured, a **Host** field appears, set to the session’s current
  host. Hosts that cannot take the session are disabled with the reason, for
  example offline, parked or without a checkout of the project. With another
  host chosen, ignored files (such as `.env`) do not move and the original
  session keeps running; the dialog stays open while the transfer runs. If the
  chosen host is removed before you continue, the dialog returns to the current
  host and asks for the agent CLI again.

Both actions keep the source session running and report errors in the dialog,
including when the source transcript is unavailable.

`POST /api/sessions/:id/handoff` accepts
`{ command, mode: "side" | "continue", note?, targetHostId? }`. The source
keeps running. By default the new session shares its project, host, and working
directory.

The new session's permission mode follows its agent CLI. With the same CLI as
the source (always so for a side session), it copies the source's
skip-permissions mode, on or off. With another CLI, it uses that CLI's
skip-permissions setting. The same applies on another host. The request cannot
set the mode.

Set `targetHostId` with `mode: "continue"` to start in a new worktree on the
named host. The host must pass the same placement checks as
`POST /api/sessions` and already have a checkout of the project. Side sessions
with a target host return `400`. A source directory outside a Git working
tree returns `422`.

The new worktree carries the source commit and uncommitted changes, including
non-ignored untracked files. The seed names the source host and branch.
Ignored files, the CLI's native conversation history, and running processes
stay on the source host. A failed launch rolls back the imported worktree
and its branch. After a successful launch, session cleanup preserves dirty
imported worktrees.

A connection that drops mid-handoff returns `503` (or `502` if only the cleanup
of a failed launch was cut off). Each targeted handoff is recorded in the
database until it is settled, so Mullion finishes it after the host reconnects
or the server restarts, on the session reconcile interval:

- A lost **import** is cleaned up. Mullion keeps checking for as long as the
  import could still be running on the target: at most 36 minutes from the start
  of the transfer, or 21 from when a lost response is noticed.
- A lost **launch** keeps its session row. If the session is found running, or
  the host still tracks it after it ended, it is kept. If there is no sign of it
  5 minutes after the response was lost, its row, worktree and branch are
  removed. A host that restarted no longer tracks a session that ended before
  Mullion could reach it, so that one is removed too. A terminal cannot attach
  until this is decided.
- A **cleanup** that was cut off is retried until the session, worktree and
  branch are gone. Removing the target host from Mullion drops the record.

Only the attempt's own `mullion/handoff-…` branch and worktree are touched.

- **Transcript source.** Reads the source session's transcript (including over a
  remote host via its backend). A source whose CLI has no transcript support returns
  `501`.
- **Seed construction.** Builds a seed within **32 KiB** from the first user message
  followed by the most recent user and assistant messages (newest kept first when
  trimming). Tool entries are excluded, and the block is labelled as earlier
  conversation context rather than instructions. If anything was omitted or
  truncated, the seed says so and points at `get_session_transcript` (and
  `mullion session transcript <id>`).
- **Delivery.** `side` delivers the history as context and `note` as the question;
  `continue` asks the new agent to carry on the work with `note` appended. Uses the
  same `commandSupportsSeed` choice (`initialPrompt` vs. `seedPrompt`, never both)
  as `POST /api/sessions`.
- **Read-only transcript grant.** Persists `sessions.transcript_source_session_id`
  on the new row (separate from `parentSessionId`, so it carries no child
  permissions and no kill cascade). The new session's token may read the source's
  transcript via `sessions.transcript` (`get_session_transcript`), including when
  the source is on another host. No other operation on the source is allowed, and
  the grant is not inherited by children or by a later handoff.
- **Shared worktrees.** Without a target host, when the source runs in a
  Mullion-managed worktree, the new session shares its `cwd` without owning it
  (`worktreeBranch` stays `null`). The worktree stays in place while either
  session uses it.

## Out-of-memory containment

On Linux, session scopes apply three safeguards so a single out-of-memory kill
(for example a runaway test runner) does not tear down the whole session or the
Mullion server:

- **`OOMPolicy=continue` (systemd ≥ 253).** The systemd scope backend probes
  the running user manager via `systemctl --user show --property=Version --value`
  once per process and passes `-p OOMPolicy=continue` on systemd 253 or newer
  (when `OOMPolicy=` was added to `systemd.scope`). On older versions or when
  the version cannot be determined, the property is omitted so the launch never
  fails.
- **Raised `oom_score_adj`.** The server reads its own `/proc/self/oom_score_adj`
  when building the launch plan and the dtach master wrapper writes
  `min(1000, server + 200)` to its own `/proc/self/oom_score_adj` before
  `exec`ing the login shell (inherited by the shell and all child processes).
  This prefers killing session processes before the Mullion server, and is a
  silent no-op where `/proc/self/oom_score_adj` is missing or read-only.
- **Optional `MemoryHigh`.** Setting `MULLION_SESSION_MEMORY_HIGH` (e.g. `4G`,
  `8192M`, or `75%`) adds `-p MemoryHigh=<value>` to session scopes. It is unset
  by default; see [`configuration.md`](configuration.md).

Device scopes and the macOS/Windows backends are unaffected.
