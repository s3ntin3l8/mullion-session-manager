## Visual check

166 shots (76 scenes) compared: **8 changed** in 2 scene(s), 2 new, 0 removed, 156 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-views` | new 2 of 2 | axe `region` (moderate): 0 → 2 nodes |
| `tablet-tasks-board` | changed 4 of 4 | fold: 149459–214606 px, area 1488×1564 at 96,12 (77% of the shot), in `div.task-board-lanes in region "Tasks"`<br>tablet: 155278–231638 px, area 1448×1612 at 96,12 (60.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 38332–39980 px, area 744×534 at 96,12 (13.1% of the shot), in `div#stacked-section-in_progress in region "In Progress"`<br>tablet: 39483–42033 px, area 724×534 at 96,12 (10% of the shot), in `region "Reviewing" (section.stacked-section)`<br>axe `label-content-name-mismatch` fixed (4 nodes) |

**Text changes**

`tablet-tasks-board`:

```diff
- button "Facets panel"
- 'button "Projects: All projects"': All projects
- group "Quick views":
- button "All 18" [pressed]
- button "Needs me 5"
- button "Can start now 2"
- button "Running 3"
- button "Blocked 1"
- button "Not blocked 17"
- button "Awaiting merge 1"
+ button "All 18, quick view, 5 tasks need you": All 18
- button "Views"
… 1 more changed line(s)
```

`tablet-tasks-stacked`:

```diff
- button "Facets panel"
- 'button "Projects: All projects"': All projects
- group "Quick views":
- button "All 18" [pressed]
- button "Needs me 5"
- button "Can start now 2"
- button "Running 3"
- button "Blocked 1"
- button "Not blocked 17"
- button "Awaiting merge 1"
+ button "All 18, quick view, 5 tasks need you": All 18
+ button "2/1 slots paused, every worker slot is in use": 2/1
… 12 more changed line(s)
```
