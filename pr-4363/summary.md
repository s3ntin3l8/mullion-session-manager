## Visual check

146 shots (68 scenes) compared: **20 changed** in 9 scene(s), 2 new, 0 removed, 124 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban-tall-column` | changed 2 of 2 | desktop: 46649–60147 px, area 1344×856 at 48,10 (88.8% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (desktop light) |
| `kanban` | changed 2 of 2 | desktop: 51854–64769 px, area 1344×626 at 48,10 (64.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (desktop light) |
| `tablet-tasks-board` | changed 4 of 4 | fold: 4075–4128 px, area 1001×616 at 579,152 (20.4% of the shot), in `div.task-filter-controls in region "Tasks"`<br>tablet: 4067–4075 px, area 543×88 at 579,200 (1.2% of the shot), in `div.task-filter-controls in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (fold light, tablet light) |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 407–464 px, area 260×11 at 291,53 (0.2% of the shot), in `div.task-pop in region "Tasks"` / `div.task-filter-controls in region "Tasks"` |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 64157–86124 px, area 1344×848 at 48,10 (87.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (desktop light) |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 68121–73958 px, area 1344×626 at 48,10 (64.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (desktop light) |
| `tasks-filter-sheet` | changed 2 of 2 | phone: 6446–24029 px, area 366×653 at 12,121 (72.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-saved-views` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-selection` | changed 2 of 2 | desktop: 1672–1722 px, area 1274×290 at 62,11 (28.5% of the shot), in `div.task-filter-controls in region "Tasks"`<br>axe `color-contrast` fixed (1 nodes) (desktop light) |
| `tasks-slots` | changed 2 of 2 | desktop: 81812–82875 px, area 1344×683 at 48,10 (70.8% of the shot), in `div.task-board-lanes in region "Tasks"` |

**Text changes**

`kanban-tall-column`:

```diff
+ button "Views"
```

`kanban`:

```diff
+ button "Views"
```

`tablet-tasks-board`:

```diff
+ button "Views"
```

`tasks-claim-prerequisites`:

```diff
+ button "Views"
```

`tasks-facets-panel`:

```diff
+ button "Views"
```

`tasks-filter-menu`:

```diff
+ button "Views"
```

`tasks-filter-sheet`:

```diff
+ text: Saved views
+ list:
+ listitem:
+ button "Can start now"
+ button "Move Can start now up" [disabled]: ↑
+ button "Move Can start now down": ↓
+ button "Rename Can start now": ✎
+ button "Delete Can start now"
+ listitem:
+ button "Waiting for a slot"
+ button "Move Waiting for a slot up": ↑
+ button "Move Waiting for a slot down" [disabled]: ↓
… 3 more changed line(s)
```

`tasks-selection`:

```diff
+ button "Views"
```

1 more text change(s) in `summary.json` (`text`).
