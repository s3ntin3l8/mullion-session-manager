## Visual check

130 shots (60 scenes) compared: **12 changed** in 5 scene(s), 4 new, 0 removed, 114 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban-tall-column` | changed 2 of 2 | desktop: 771–835 px, area 173×26 at 1106,11 (0.3% of the shot), in `div.task-pop in region "Tasks"` |
| `kanban` | changed 2 of 2 | desktop: 771–835 px, area 173×26 at 1106,11 (0.3% of the shot), in `div.task-pop in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 716–718 px, area 116×52 at 1336,160 (0.2% of the shot), in `div.task-pop in region "Tasks"`<br>tablet: 716 px, area 116×52 at 1296,208 (0.2% of the shot), in `div.task-pop in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 806–828 px, area 173×26 at 1106,11 (0.3% of the shot), in `div.task-pop in region "Tasks"` |
| `tasks-phone` | changed 2 of 2 | phone: 780–783 px, area 175×44 at 128,54 (2.3% of the shot), in `button "2/1 slots paused, every worker slot is …" (button.task-slots-phone-btn)` |
| `tasks-slots-phone` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `tasks-slots` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |

**Text changes**

`kanban-tall-column`:

```diff
+ button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`kanban`:

```diff
+ button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tablet-tasks-board`:

```diff
+ button "2/1 slots paused, every worker slot is in use": 2/1
```

`tasks-filter-menu`:

```diff
+ button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```

`tasks-phone`:

```diff
+ button "2/1 slots paused, every worker slot is in use": 2/1 slots paused
```
