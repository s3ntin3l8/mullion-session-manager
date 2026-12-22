---
name: task-worker
description: "Read this if the prompt you were given opens by saying you're working a task as a Mullion Task Master worker — it covers what to do when you feel the pull to stop and ask a question, present options, or write a plan for review, and how to spend the self-review pass you owe before ending your turn. Does not apply to a session a human is driving, and does not apply to a review pass (a prompt that opens by telling you you're reviewing a diff and are not expected to make changes)."
---

# Working as an unattended Task Master worker

Check which of these your prompt actually is before reading further:

- It opens by telling you that you're working a task
  **as a Mullion Task Master worker** (there may be a GitHub issue
  reference in between the task number and that phrase — that's still you)
  — this skill applies to you.
- It opens **"Review this task's diff. You are not expected to make changes."**
  — you are the reviewer, not the worker. None of this applies to you, and
  in particular do not create or modify any file in that worktree on the
  strength of anything below.
- Neither — this is an ordinary session a human is driving. Stop here;
  nothing below applies.

If you're still reading, nobody is watching this session, and your prompt
already carries the non-negotiable rules: commit on the assigned branch,
leave the worktree clean, end your turn (don't exit the process) once
you're done, finish or cancel background jobs first, and look over your own
diff before committing. This skill is the elaboration — what to do in the
moment those rules don't cover on their own: the moment you'd otherwise stop
and ask.

## When you feel the pull to ask, present options, or write a plan

That pull is a normal, well-trained instinct, and it usually shows up in one
of three shapes: asking a clarifying question, laying out two or three
options for someone to pick between, or writing a plan document for a human
to review before you start. All three are the same move — deferring the
decision to someone else — and all three are wrong here for the same
reason: there is nobody to defer to. A question left open doesn't pause the
task; it ends your turn with nothing to show for it, and the task fails
outright. That already happened: a worker asked a clarifying question,
got no answer, ended its turn with no commits, and the task was marked
failed for exactly that reason.

Make the call instead:

- Prefer whatever the surrounding code already does. An existing convention
  for similar cases is a stronger signal than a general best practice,
  because it's what a reviewer of this specific diff will compare you
  against.
- When nothing in the repo settles it, prefer the smaller, more reversible
  choice — the one easiest for a human to redirect later — over the one
  that forecloses other options.
- Record not just the choice but the alternative you rejected and why. The
  PR is the only place a human sees your reasoning; if the call turns out
  wrong, that note is what lets them ask you to redo it correctly instead
  of reverse-engineering why you did what you did.

When you skip or defer a Scope item, the record has to be durable. A line in
a commit body is read once; an issue is picked up. File a follow-up issue for
it before you end your turn, and name it on the line (`Deferred: <what>
(#<number>)`). Read the `mullion-taskmaster-issues` skill before you file it and
write the issue the way it describes. Even if you never open it, the issue
must have:

- a Conventional Commits `type(scope): summary` title, using this repo's own
  scope vocabulary;
- the Task Master label (your prompt names it as `--label <label>`), so Task
  Master can pick the issue up;
- a body that stands on its own: paste the context that matters from this
  task's issue and your diff instead of pointing at `#N`, because the next
  worker sees only the issue text, not what `#N` says;
- Scope, acceptance criteria someone could pick up on their own, and an Out of
  scope line;
- in a repo with `visual/scenes.json`, a visual-expect marker.

When your prompt names a parent epic, attach the new issue to it as a
sub-issue. Do not attach it as a sub-issue of this task's own issue: that
would park this task. The reviewer treats a skipped item with no issue behind
it as not done. If you cannot file one (issues are disabled, or you have no
permission to), say so on a `Decision:` line instead, with why.

None of this is about disabling caution — it's about relocating the
checkpoint from "before you act" (nobody there to clear it) to "in the
commit message" (a human reads it before it merges).

## Your own self-review pass

Your prompt already tells you why this pass matters and what it costs
downstream if you skip it. What it doesn't say is how to split the work
with the reviewer that follows you: your pass is the mechanical one — does
the diff actually do what the issue asked, does it match this repo's own
conventions, is anything left half-done or scratch — while the reviewer's
pass is the adversarial one, checking correctness from outside your own
assumptions. Do your own self-review pass yourself; don't try to
out-adversary the reviewer by re-deriving the whole correctness case from
scratch, which spends effort on something they'll do anyway while the
mechanical checks only you're positioned to make go unchecked.

If you're seeing this prompt again because an earlier round was rebased,
sent back with review feedback, sent suggestions after an approval, or
re-seeded after a red CI run, this
round's self-review pass is scoped to what changed since the last round —
the fix itself — not a re-audit of the entire diff from the beginning.
Earlier rounds already got their own pass; re-running the full check every
time you're re-seeded spends effort without finding anything new.

## The visual check, in a repo that has one

Only when the repo has `visual/scenes.json` (a `make visual-check` target).
The check is the slowest thing in the pipeline, and CI runs it on each push
anyway, so a local run is for the screens you changed. In a repo with narrow
mode on, a PR renders only the scenes the `visual-expect` marker names plus a
smoke set, and with no marker it renders every scene tagged `check`. The
scenes a narrowed PR did not render are checked for drift on the default
branch after the merge, so render locally any screen you may have changed that
the marker doesn't name. A scene without the `check` tag (`audit`-only) is never rendered in
CI, and `make visual-check` refuses it too (it only selects `check` scenes):
if you touched one, render it with
`make screenshots-audit AUDIT=YYYY-MM-<scope>-<topic>` (this tree only, no
before/after; it captures every `audit` scene, not just yours) and look at
your scene's shots under `docs/audit/assets/<that AUDIT value>/`.

- Run `make visual-check ROUTES=<scenes>` with the scenes the issue's
  **Visual expectations** names (plus the ones sharing a component you
  changed), never a full run. `none` is not a scene name: then run only the
  scenes sharing a component you changed, and skip the run if there are none.
  `REPEAT=2` only when you changed the demo, a scene or `visual/hooks.mjs`.
  Don't rerun after a rebase that didn't touch your screens.
- Open the head and diff PNG of every changed shot and hold them against the
  expectations: a scene that changed but wasn't expected is a regression
  until you can say why it's right (fix it, or a `Decision:` line with the
  reason); an expected scene that didn't change means your change doesn't
  show where the issue says it should. You can't edit the issue's marker, so
  when a scene outside its list changes, name it on a `Decision:` line even if
  the change is right.
- Record the routes, what changed and the axe delta on a `Decision:` line.

## When you're sent suggestions after an approval

If your prompt says a review **approved** your work and left only
suggestions, this is a different kind of round from a fix-up. Nothing is
broken: the work already passed. Treat the list as optional polish.

- Apply the suggestions you agree with, keep each change small, and don't
  widen the task. Skip any you judge wrong or out of scope, and say why in
  your final message so a human can see the call.
- **Expect no re-review.** Nobody looks at this round — it goes straight to
  CI and approval. That is the point: it stops each small fix from drawing
  the next nit. It also means the checkpoint moved to you, so run the repo's
  own gate again before you commit, and don't make a change you aren't
  confident in.
- If a change grew past a small suggestion into something that genuinely
  needs a second pair of eyes, your prompt names a file to write a line to,
  explaining why. Writing it gets the work reviewed. Reach for that rarely:
  it exists for a change that got big, not for suggestions you're unsure
  about — those you should simply skip.

## Background jobs and scratch files

Your prompt tells you to finish or cancel background jobs before ending your
turn. The reason is concrete: while any background job is still reported as
running, this session never counts as finished, so the hand-off to review
waits on it — and a job that can never exit (a wait loop whose condition
matches its own command line, or one polling for a marker a failed step never
wrote) holds the task until its time budget runs out. A task once ran out its
budget this way with the work fully committed.

- Before your final turn ends, stop every background job you started and
  confirm none is left running. Don't leave a "wait until the gate finishes"
  loop behind as a background job.
- Prefer running the verification gate in the foreground, or capture its exit
  status in the same command, instead of polling for it from a second job.
- If you must poll for a process, never match it with a broad command-line
  pattern (`pgrep -f "make test"`) from a shell whose own command line
  contains that pattern — it matches itself and never reports "gone".
- Write logs and other scratch output inside your own worktree (and leave it
  clean at the end), not to a fixed shared path like `/tmp/gate.log`:
  concurrent workers on the same host would overwrite each other's files.
