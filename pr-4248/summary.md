## Visual check

124 shots (57 scenes) compared: **12 changed** in 5 scene(s), 2 new, 0 removed, 110 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban-tall-column` | changed 2 of 2 | desktop: 4243–4357 px, area 753×594 at 297,10 (34.5% of the shot), in `group "Quick views" (div.task-views)`<br>axe `color-contrast` fixed (4 nodes) (desktop dark) |
| `kanban` | changed 2 of 2 | desktop: 8653–11754 px, area 753×427 at 297,10 (24.8% of the shot), in `div.kanban-column-body in region "Tasks"`<br>axe `color-contrast` fixed (4 nodes) (desktop dark) |
| `tablet-tasks-board` | changed 4 of 4 | fold: 25548–42516 px, area 1298×1138 at 148,88 (48.8% of the shot), in `div.task-card in region "Tasks"` / `div.kanban-column-body in region "Tasks"`<br>tablet: 110477–152521 px, area 1448×1508 at 96,88 (56.4% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (4 nodes) (fold dark, tablet dark) |
| `tasks-detail` | changed 2 of 2 | desktop: 42–550 px, area 129×9 at 1147,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |
| `tasks-filter-menu` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-phone` | changed 2 of 2 | phone: 11069–12470 px, area 370×382 at 10,393 (42.9% of the shot), in `div.kanban-column-body in region "Tasks"` |

**Text changes**

`kanban-tall-column`:

```diff
+ button "Can start now 2"
- text: 1h ago orbit-api pinned · this machine
+ text: 1h ago orbit-api pinned · this machine Unblocks 1
```

`kanban`:

```diff
+ button "Can start now 2"
- text: 1h ago orbit-api pinned · this machine
+ text: 1h ago orbit-api pinned · this machine Unblocks 1
```

`tablet-tasks-board`:

```diff
+ button "Can start now 2"
- text: 1h ago orbit-api pinned · this machine
+ text: 1h ago orbit-api pinned · this machine Unblocks 1
```

`tasks-detail` (desktop dark):

```diff
- text: "Task #42 Cache the session lookup (CI timeout)"
+ text: "Task #46 Cache the session lookup (CI timeout)"
- 'region "Task Task #42 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #46 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #43 Cache the session lookup (CI timeout)"
+ text: "Task #47 Cache the session lookup (CI timeout)"
- 'region "Task Task #43 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #47 Cache the session lookup (CI timeout)"':
```

`tasks-phone`:

```diff
- text: 1h ago orbit-api pinned · this machine
+ text: 1h ago orbit-api pinned · this machine Unblocks 1
```
