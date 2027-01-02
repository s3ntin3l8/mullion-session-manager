## Visual check

154 shots (72 scenes) compared: **16 changed** in 7 scene(s), 0 new, 0 removed, 138 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tablet-tasks-detail` | changed 4 of 4 | fold: 4004–4060 px, area 688×223 at 866,1152 (5.1% of the shot), in `section.sb-sec in region "Task #9 Dark mode: low contrast on disa…"`<br>tablet: 4004–4060 px, area 668×223 at 846,1152 (3.8% of the shot), in `section.sb-sec in region "Task #9 Dark mode: low contrast on disa…"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 963–1296 px, area 311×110 at 1065,459 (2.6% of the shot), in `region "Task #8 feat(export): Paginate the orde…" (div[data-testid=task-detail-view])` |
| `tasks-detail` | changed 2 of 2 | desktop: 3881–4033 px, area 253×100 at 1065,800 (2% of the shot), in `listitem "Implementation claude · claude-sonnet-5…" (li.task-round)` |
| `tasks-host-choice` | changed 2 of 2 | desktop: 1472–1519 px, area 312×112 at 1065,602 (2.7% of the shot), in `region "Task #11 Document the session cookie li…" (div[data-testid=task-detail-view])` |
| `tasks-merge-pending` | changed 2 of 2 | desktop: 1472–1519 px, area 312×112 at 1065,772 (2.7% of the shot), in `region "Task #12 Tighten the session cookie fla…" (div[data-testid=task-detail-view])` |
| `tasks-queued` | changed 2 of 2 | desktop: 1472–1519 px, area 312×112 at 1065,392 (2.7% of the shot), in `region "Task Task #10 feat(auth): Expire idle s…" (div[data-testid=task-detail-view])` |
| `tasks-workflow-approval` | changed 2 of 2 | desktop: 1472–1519 px, area 312×112 at 1065,712 (2.7% of the shot), in `section.sb-sec in region "Task #3 Orders list is slow with >10k r…"` |

**Text changes**

`tablet-tasks-detail`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```

`tasks-claim-prerequisites`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```

`tasks-detail`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ list:
+ listitem: Implementation claude · claude-sonnet-5 1.8M new input · 9.4M cache read · 61k output Oct 1, 07:55 AM · ran…
+ listitem: Review claude · claude-sonnet-5 248k new input · 1.1M cache read · 9k output Oct 1, 08:22 AM · ran 9m 0s
+ listitem: Review fixes claude · claude-sonnet-5 422k new input · 2.3M cache read · 18k output Oct 1, 08:32 AM · ran 1…
+ listitem: CI fix claude · claude-sonnet-5 tokens not recorded Oct 1, 08:50 AM
+ text: "Total: 2.5M new input · 12.8M cache read · 88k output · 1 round not recorded"
```

`tasks-host-choice`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```

`tasks-merge-pending`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```

`tasks-queued`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```

`tasks-workflow-approval`:

```diff
+ button "Rounds" [expanded]:
+ img
+ text: Rounds
+ text: No rounds recorded.
```
