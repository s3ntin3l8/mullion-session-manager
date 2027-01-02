## Visual check

130 shots (60 scenes) compared: **16 changed** in 7 scene(s), 0 new, 0 removed, 114 identical.

> **Health gate: 1 shot(s) with new findings** (0 new console error(s), 1 new or increased serious/critical axe rule(s)): `tasks-filter-menu.desktop.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban-tall-column` | changed 2 of 2 | desktop: 2660–2745 px, area 484×28 at 884,10 (1% of the shot), in `searchbox "Search tasks" (input.ui-input)` |
| `kanban` | changed 2 of 2 | desktop: 2660–2745 px, area 484×28 at 884,10 (1% of the shot), in `searchbox "Search tasks" (input.ui-input)` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 96052–98536 px, area 1488×1392 at 96,160 (68.5% of the shot), in `div.task-board-lanes in region "Tasks"`<br>tablet: 93221–95691 px, area 1448×1392 at 96,208 (52.1% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-detail` | changed 2 of 2 | desktop: 108–621 px, area 138×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 19758–36164 px, area 520×508 at 872,10 (20.4% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` (serious): 0 → 1 nodes (desktop light) |
| `tasks-slots` | changed 2 of 2 | desktop: 24292–39477 px, area 484×550 at 884,10 (20.5% of the shot), in `div.task-slots-panel in group "Worker slots"` / `div.task-board-lanes in region "Tasks"` |
| `tasks-tab` | changed 2 of 2 | desktop: 36051–41320 px, area 296×659 at 1065,77 (15.1% of the shot), in `complementary "Tasks sidebar" (aside.right-sidebar-panel)` |

**Text changes**

`kanban-tall-column`:

```diff
+ searchbox "Search tasks"
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
+ button "2/1 slots paused, every worker slot is in use": 2/1
```

`kanban`:

```diff
+ searchbox "Search tasks"
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
+ button "2/1 slots paused, every worker slot is in use": 2/1
```

`tablet-tasks-board`:

```diff
+ searchbox "Search tasks"
```

`tasks-detail` (desktop dark):

```diff
- text: "Task #38 Cache the session lookup (CI timeout)"
+ text: "Task #42 Cache the session lookup (CI timeout)"
- 'region "Task Task #38 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #42 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #39 Cache the session lookup (CI timeout)"
+ text: "Task #43 Cache the session lookup (CI timeout)"
- 'region "Task Task #39 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #43 Cache the session lookup (CI timeout)"':
```

`tasks-filter-menu`:

```diff
+ searchbox "Search tasks"
- searchbox "Search tasks"
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
+ button "2/1 slots paused, every worker slot is in use": 2/1
```

`tasks-slots`:

```diff
+ searchbox "Search tasks"
- button "3/5 slots paused, a task is waiting for a host slot" [expanded]: 3/5 slots paused
+ button "3/5 slots paused, a task is waiting for a host slot" [expanded]: 3/5
```

`tasks-tab`:

```diff
+ searchbox "Search tasks"
```
