## Visual check

228 shots (103 scenes) compared: **52 changed** in 23 scene(s), 2 new, 0 removed, 174 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-cards` | changed 2 of 2 | fold: 4518–15528 px, area 320×196 at 476,1170 (2.1% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `fold-tasks-board-views` | changed 2 of 2 | fold: 24190–27401 px, area 696×836 at 120,214 (19.2% of the shot), in `div.task-card in region "Ready"` / `div.task-group in region "Ready"` |
| `kanban` | changed 2 of 2 | desktop: 1451–2858 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 4518–15528 px, area 320×196 at 476,1170 (2.1% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"`<br>tablet: 4518–15528 px, area 320×196 at 476,1170 (1.6% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 44606–59480 px, area 696×836 at 120,214 (19.2% of the shot), in `div.task-group in region "Ready"`<br>tablet: 64702–79560 px, area 676×1396 at 120,214 (24.4% of the shot), in `div.task-group in region "Ready"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 24732–25792 px, area 842×740 at 63,122 (48.1% of the shot), in `div.kanban-column in region "Tasks"` / `div.task-board-lanes in region "Tasks"` |
| `tasks-connection-lost` | changed 2 of 2 | desktop: 1451–2858 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 1394–4226 px, area 172×98 at 463,590 (1.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-feature-build-planned-detail` | changed 2 of 4 | desktop: 1574–4217 px, area 160×98 at 238,611 (1.2% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-feature-build` | changed 2 of 2 | desktop: 1574–4217 px, area 160×98 at 238,611 (1.2% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 1451–2858 px, area 207×85 at 247,590 (1.4% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-groups` | changed 2 of 2 | desktop: 1451–2858 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-merge-pending` | changed 2 of 2 | desktop: 1574–4217 px, area 160×98 at 238,611 (1.2% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-new-plan` | changed 2 of 2 | desktop: 1643–3198 px, area 207×85 at 285,755 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-overlap-hold` | changed 4 of 4 | desktop: 18597–21415 px, area 207×587 at 285,280 (9.4% of the shot), in `div.task-group in region "Tasks"`<br>phone: 13423–17949 px, area 370×368 at 10,415 (41.4% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-pr-blocked` | changed 2 of 2 | desktop: 1387–3941 px, area 160×98 at 238,611 (1.2% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-queued` | new 2 of 2 | axe `region` (moderate): 0 → 58 nodes |
| `tasks-reviewer-limited` | changed 2 of 2 | desktop: 1643–3198 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-saved-views` | changed 2 of 2 | desktop: 1451–2858 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-selection-phone` | changed 2 of 2 | phone: 456–630 px, area 153×44 at 223,729 (2% of the shot), in `button "Back to Ready 1 of 26" (button.task-pop-btn)` |
| `tasks-selection` | changed 2 of 2 | desktop: 1643–3198 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-setup-failed` | changed 2 of 2 | desktop: 1643–3198 px, area 207×85 at 285,590 (1.4% of the shot), in `div.task-card-hint in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 10210–12795 px, area 932×617 at 285,89 (44.4% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-sorted` | changed 2 of 2 | desktop: 1643–3198 px, area 207×85 at 255,622 (1.4% of the shot), in `div.task-group in region "Tasks"` |

**Text changes**

`fold-tasks-board-cards`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`fold-tasks-board-views`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`kanban`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`tablet-tasks-board`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`tablet-tasks-stacked`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`tasks-claim-prerequisites`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`tasks-connection-lost`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

`tasks-facets-panel`:

```diff
- text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4"
+ text: "feat(auth): Expire idle sessions after a week just now aurora-web pinned · this machine Queue #4 Queued — wait…
```

15 more text change(s) in `summary.json` (`text`).
