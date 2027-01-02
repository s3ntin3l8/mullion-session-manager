## Visual check

138 shots (64 scenes) compared: **18 changed** in 8 scene(s), 4 new, 0 removed, 116 identical.

> **Health gate: 1 shot(s) with new findings** (0 new console error(s), 1 new or increased serious/critical axe rule(s)): `tasks-selection.desktop.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban-tall-column` | changed 2 of 2 | desktop: 4285–4301 px, area 1180×28 at 98,10 (2.5% of the shot), in `group "Quick views" (div.task-views)` |
| `kanban` | changed 2 of 2 | desktop: 4285–4301 px, area 1180×28 at 98,10 (2.5% of the shot), in `group "Quick views" (div.task-views)` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 124589–146448 px, area 1488×1555 at 96,21 (76.5% of the shot), in `div.task-board-lanes in region "Tasks"`<br>tablet: 120363–142192 px, area 1448×1603 at 96,21 (60% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 1316–1473 px, area 962×662 at 70,20 (49.1% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 10584–18476 px, area 1294×440 at 98,10 (43.9% of the shot), in `group "Filter" (div.task-pop-panel)` / `div.task-board-lanes in region "Tasks"` |
| `tasks-phone` | changed 2 of 2 | phone: 584–600 px, area 111×44 at 206,54 (1.5% of the shot), in `button "2/1 slots paused, every worker slot is …" (button.task-slots-phone-btn)` |
| `tasks-selection-phone` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `tasks-selection` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes<br>axe `color-contrast` (serious): 0 → 1 nodes (desktop light) |
| `tasks-slots-phone` | changed 2 of 2 | phone: 48–53 px, area 68×12 at 249,54 (0.2% of the shot), in `button "Select" (button.task-pop-btn)` |
| `tasks-slots` | changed 2 of 2 | desktop: 4292–4548 px, area 1180×28 at 98,10 (2.5% of the shot), in `group "Quick views" (div.task-views)` / `div.task-filter-controls in region "Tasks"` |

**Text changes**

`kanban-tall-column`:

```diff
+ button "Select"
```

`kanban`:

```diff
+ button "Select"
```

`tablet-tasks-board`:

```diff
+ button "Select"
```

`tasks-claim-prerequisites`:

```diff
+ button "Select"
```

`tasks-filter-menu`:

```diff
+ button "Select"
```

`tasks-phone`:

```diff
+ button "Select"
```

`tasks-slots-phone`:

```diff
+ button "Select"
```

`tasks-slots`:

```diff
+ button "Select"
```
