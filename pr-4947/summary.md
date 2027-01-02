## Visual check

228 shots (103 scenes) compared: **54 changed** in 24 scene(s), 2 new, 0 removed, 172 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-cards` | changed 2 of 2 | fold: 39763–78651 px, area 320×1504 at 476,230 (15.9% of the shot), in `div.task-group in region "Tasks"` |
| `fold-tasks-board-views` | changed 2 of 2 | fold: 19694–25379 px, area 696×822 at 120,228 (18.9% of the shot), in `div.task-group in region "Ready"` |
| `kanban-tall-column` | changed 2 of 2 | desktop: 7471–10909 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `kanban` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 39763–78651 px, area 320×1504 at 476,230 (15.9% of the shot), in `div.task-group in region "Tasks"`<br>tablet: 43654–82605 px, area 320×1720 at 476,230 (14.2% of the shot), in `div.task-group in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 39421–58288 px, area 696×822 at 120,228 (18.9% of the shot), in `div.task-group in region "Ready"`<br>tablet: 71639–101051 px, area 676×1396 at 120,214 (24.4% of the shot), in `div#stacked-section-ready in region "Ready"` |
| `tasks-connection-lost` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-epic-next` | changed 2 of 2 | desktop: 42978–50904 px, area 1342×523 at 49,344 (54.2% of the shot), in `div.kanban-board in region "No epic"` |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 18180–27739 px, area 532×728 at 463,139 (29.9% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-feature-build-planned-detail` | changed 2 of 4 | desktop: 14511–22890 px, area 160×726 at 238,141 (9% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-feature-build` | changed 2 of 2 | desktop: 13945–22494 px, area 160×726 at 238,141 (9% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 247,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-groups` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-merge-pending` | changed 2 of 2 | desktop: 18071–26601 px, area 498×726 at 238,141 (27.9% of the shot), in `div.task-group in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tasks-new-plan` | changed 2 of 2 | desktop: 12647–16415 px, area 207×563 at 285,304 (9% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-one-queue` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-overlap-hold` | changed 4 of 4 | desktop: 20058–26878 px, area 639×728 at 285,139 (35.9% of the shot), in `div.kanban-column-body in region "Tasks"`<br>phone: 16058–23799 px, area 370×599 at 10,184 (67.3% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-pr-blocked` | changed 2 of 2 | desktop: 18071–26601 px, area 498×726 at 238,141 (27.9% of the shot), in `div.task-group in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tasks-reviewer-limited` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-saved-views` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-selection` | changed 2 of 2 | desktop: 20257–25623 px, area 1186×709 at 188,139 (64.9% of the shot), in `div.task-group in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tasks-setup-failed` | changed 2 of 2 | desktop: 16303–21931 px, area 207×728 at 285,139 (11.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-slots-phone` | changed 2 of 2 | phone: 37 px, area 7×10 at 139,132 (0% of the shot), in `span.kanban-column-title in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 17337–22593 px, area 932×778 at 285,89 (55.9% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-sorted` | changed 2 of 2 | desktop: 17003–22559 px, area 207×696 at 255,171 (11.1% of the shot), in `div.task-group in region "Tasks"` |

**Text changes**

`fold-tasks-board-cards`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`fold-tasks-board-views`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`kanban-tall-column`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`kanban`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`tablet-tasks-board`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`tablet-tasks-stacked`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`tasks-connection-lost`:

```diff
- button "Can start 6" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
+ img
+ text: Waiting for desktop
… 21 more changed line(s)
```

`tasks-epic-next`:

```diff
+ button "Queue 0 Paused" [expanded]
+ button "Not queued 1" [expanded]
- button "Can start 5" [expanded]
+ button "Queue 3 Paused" [expanded]
+ 'button "Open task: fix(export): Resume an interrupted export"'
+ 'button "Task actions: fix(export): Resume an interrupted export"':
+ img
+ text: "fix(export): Resume an interrupted export Continues just now orbit-api pinned · this machine Next up Queued — …
+ 'button "Open task: feat(export): Offer CSV next to JSON"'
+ 'button "Task actions: feat(export): Offer CSV next to JSON"':
+ img
+ text: "feat(export): Offer CSV next to JSON just now orbit-api pinned · this machine Queue #2"
… 23 more changed line(s)
```

16 more text change(s) in `summary.json` (`text`).
