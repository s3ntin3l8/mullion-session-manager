## Visual check

184 shots (85 scenes) compared: **45 changed** in 20 scene(s), 4 new, 0 removed, 135 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-cards` | changed 2 of 2 | fold: 96146–188332 px, area 1108×1388 at 476,208 (50.9% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `fold-tasks-board-views` | changed 2 of 2 | fold: 52511–83501 px, area 698×1453 at 119,237 (33.5% of the shot), in `div#stacked-section-ready in region "Ready"` |
| `kanban-tall-column` | changed 2 of 2 | desktop: 29299–38116 px, area 870×765 at 285,102 (51.4% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `kanban` | changed 2 of 2 | desktop: 39549–68071 px, area 870×675 at 285,128 (45.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 96146–188332 px, area 1108×1388 at 476,208 (50.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>tablet: 93144–183576 px, area 1068×1388 at 476,208 (38.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 76195–176700 px, area 698×1453 at 119,237 (33.5% of the shot), in `region "Ready" (section.stacked-section)`<br>tablet: 83346–188376 px, area 676×1546 at 120,214 (27% of the shot), in `region "Ready" (section.stacked-section)` / `div.task-board-lanes in region "Tasks"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 38943–40007 px, area 989×746 at 63,122 (56.9% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-connection-lost` | changed 2 of 2 | desktop: 39549–68071 px, area 870×675 at 285,128 (45.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-epic-next` | changed 2 of 2 | desktop: 25202–33207 px, area 870×351 at 285,516 (23.6% of the shot), in `div.kanban-board in region "No epic"` |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 39522–66564 px, area 728×675 at 463,128 (37.9% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 39456–67541 px, area 852×675 at 247,128 (44.4% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-groups-phone` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `tasks-groups` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-overlap-hold` | changed 4 of 4 | desktop: 46317–64217 px, area 870×739 at 285,128 (49.6% of the shot), in `div.kanban-column-body in region "Tasks"` / `div.task-board-lanes in region "Tasks"`<br>phone: 21497–45481 px, area 370×620 at 10,163 (69.7% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-phone-host-warning` | changed 2 of 2 | phone: 10864–15081 px, area 370×362 at 10,421 (40.7% of the shot), in `div.task-card in region "Tasks"` / `div.task-group in region "Tasks"` |
| `tasks-phone` | changed 2 of 2 | phone: 10864–15081 px, area 370×362 at 10,421 (40.7% of the shot), in `div.task-card in region "Tasks"` / `div.task-group in region "Tasks"` |
| `tasks-saved-views` | changed 2 of 2 | desktop: 39388–67677 px, area 870×675 at 285,128 (45.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-selection-phone` | changed 2 of 2 | phone: 15484–19768 px, area 370×352 at 10,421 (39.6% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-selection` | changed 2 of 2 | desktop: 45478–77352 px, area 1089×695 at 285,128 (58.4% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 38255–66846 px, area 649×621 at 285,128 (31.1% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-sorted` | changed 2 of 2 | desktop: 38593–64980 px, area 870×675 at 255,160 (45.3% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-workflow-approval` | changed 1 of 2 | desktop: 31 px, area 12×771 at 26,63 (0.7% of the shot), in `span.left-rail-badge in button "Tasks, 5 need you"` |

**Text changes**

`fold-tasks-board-cards`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 46 more changed line(s)
```

`fold-tasks-board-views`:

```diff
- 'button "Open task: Cache the session lookup"'
- text: Cache the session lookup
- 'link "PR #17"':
- /url: https://github.com/acme/aurora-web/pull/17
- text: 10m ago aurora-web pinned · this machine
+ button "Needs you 2" [disabled] [expanded]
+ button "In review 1" [expanded]
+ 'button "Open task: Cache the session lookup"'
+ text: Cache the session lookup
+ 'link "PR #17"':
+ /url: https://github.com/acme/aurora-web/pull/17
+ text: 10m ago aurora-web pinned · this machine
… 44 more changed line(s)
```

`kanban-tall-column`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 46 more changed line(s)
```

`kanban`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 46 more changed line(s)
```

`tablet-tasks-board`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 46 more changed line(s)
```

`tablet-tasks-stacked`:

```diff
- 'button "Open task: Cache the session lookup"'
- text: Cache the session lookup
- 'link "PR #17"':
- /url: https://github.com/acme/aurora-web/pull/17
- text: 10m ago aurora-web pinned · this machine
+ button "Needs you 2" [disabled] [expanded]
+ button "In review 1" [expanded]
+ 'button "Open task: Cache the session lookup"'
+ text: Cache the session lookup
+ 'link "PR #17"':
+ /url: https://github.com/acme/aurora-web/pull/17
+ text: 10m ago aurora-web pinned · this machine
… 44 more changed line(s)
```

`tasks-claim-prerequisites`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 56 more changed line(s)
```

`tasks-connection-lost`:

```diff
+ button "Can start 3" [expanded]
- 'button "Open task: Publish the session policy page"'
- 'button "Task actions: Publish the session policy page"':
- img
- text: Publish the session policy page
- link "#13":
- /url: https://github.com/acme/aurora-web/issues/13
- img
- text: "#13"
- text: Do next just now aurora-web pinned · this machine
- 'img "Blocked by #11"'
- 'button "Open task: feat(export): Paginate the orders export"'
… 46 more changed line(s)
```

13 more text change(s) in `summary.json` (`text`).
