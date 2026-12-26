## Visual check

168 shots (77 scenes) compared: **10 changed** in 5 scene(s), 2 new, 0 removed, 156 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-filter-sheet` | changed 2 of 2 | phone: 1992–2374 px, area 390×66 at 0,0 (7.8% of the shot), in `div.tasks-phone-toolbar-row in region "Tasks"` |
| `tasks-overlap-hold` | changed 2 of 4 | phone: 23032–52925 px, area 390×638 at 0,0 (75.6% of the shot), in `div.kanban-unified-main in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tasks-phone-host-warning` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `tasks-phone` | changed 2 of 2 | phone: 25515–41334 px, area 390×777 at 0,0 (92.1% of the shot), in `div.task-board-lanes in region "Tasks"` / `div.kanban-column in region "Tasks"` |
| `tasks-selection-phone` | changed 2 of 2 | phone: 34703–50453 px, area 390×718 at 0,0 (85.1% of the shot), in `div.task-board-lanes in region "Tasks"` / `div.kanban-column-body in region "Tasks"` |
| `tasks-slots-phone` | changed 2 of 2 | phone: 2017–2403 px, area 390×66 at 0,0 (7.8% of the shot), in `div.tasks-phone-toolbar-row in region "Tasks"` |

**Text changes**

`tasks-filter-sheet`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
- img
+ button "2/1 Auto-claim paused, slots, every worker slot is in use": 2/1 Auto-claim paused
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tasks-overlap-hold`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
- img
+ button "2/1 Auto-claim paused, slots, every worker slot is in use, This machine overloaded": 2/1 Auto-claim paused
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
- img
+ button "2/1 Auto-claim paused, slots, every worker slot is in use": 2/1 Auto-claim paused
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tasks-selection-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
- img
+ button "2/1 Auto-claim paused, slots, every worker slot is in use": 2/1 Auto-claim paused
- button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tasks-slots-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
- img
- button "Needs you 5"
- button "3/5 slots paused, a task is waiting for a host slot": 3/5 slots paused
+ button "3/5 Auto-claim paused, slots, a task is waiting for a host slot, mac-mini overloaded, travel-laptop offline":…
+ button "Needs you 5"
```
