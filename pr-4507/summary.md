## Visual check

180 shots (83 scenes) compared: **40 changed** in 17 scene(s), 2 new, 0 removed, 138 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-cards` | changed 2 of 2 | fold: 21305–36451 px, area 639×683 at 476,703 (14.4% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `fold-tasks-board-views` | changed 2 of 2 | fold: 31274–53846 px, area 696×922 at 120,276 (21.2% of the shot), in `div#stacked-section-ready in region "Ready"` |
| `kanban-tall-column` | changed 2 of 2 | desktop: 3577–3889 px, area 386×281 at 285,586 (8.4% of the shot), in `div.task-card in region "Tasks"` |
| `kanban` | changed 2 of 2 | desktop: 7417–11330 px, area 386×321 at 285,376 (9.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 2788–3536 px, area 265×94 at 738,439 (1.9% of the shot), in `div[data-testid=task-master-project-2] in dialog "Settings"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 21305–36451 px, area 639×683 at 476,703 (14.4% of the shot), in `div.kanban-column-body in region "Tasks"`<br>tablet: 21305–36451 px, area 639×683 at 476,703 (11.3% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 55923–92855 px, area 696×984 at 120,214 (22.6% of the shot), in `div#stacked-section-ready in region "Ready"`<br>tablet: 80049–115915 px, area 676×1520 at 120,238 (26.5% of the shot), in `div#stacked-section-ready in region "Ready"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 10261–10498 px, area 164×343 at 236,378 (4.3% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-connection-lost` | changed 2 of 2 | desktop: 7417–11330 px, area 386×321 at 285,376 (9.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-epic-next` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 7075–10338 px, area 342×321 at 463,376 (8.5% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 7417–11330 px, area 386×321 at 247,376 (9.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-overlap-hold` | changed 4 of 4 | desktop: 10480–14311 px, area 392×408 at 285,416 (12.3% of the shot), in `div.kanban-column-body in region "Tasks"` / `div.task-card in region "Tasks"`<br>phone: 11471–18402 px, area 370×342 at 10,441 (38.4% of the shot), in `div.kanban-column-body in region "Tasks"` / `div.task-card in region "Tasks"` |
| `tasks-saved-views` | changed 2 of 2 | desktop: 7417–11330 px, area 386×321 at 285,376 (9.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-selection` | changed 2 of 2 | desktop: 7533–11719 px, area 386×321 at 285,376 (9.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 7414–11337 px, area 386×458 at 285,252 (13.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-sorted` | changed 2 of 2 | desktop: 602–881 px, area 306×481 at 335,237 (11.4% of the shot), in `span.task-card-donext in region "Tasks"` / `div.task-card-details in region "Tasks"` |
| `tasks-workflow-approval` | changed 2 of 2 | desktop: 5511–6215 px, area 314×232 at 1066,637 (5.6% of the shot), in `div.sb-sec-body in region "Task #3 Orders list is slow with >10k r…"` |

**Text changes**

`fold-tasks-board-cards`:

```diff
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
+ /url: https://github.com/acme/orbit-api/issues/30
+ text: "Queue #2"
… 17 more changed line(s)
```

`fold-tasks-board-views`:

```diff
- text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #2 Queued — waiting for a…
+ text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #3 Queued — waiting for a…
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
… 16 more changed line(s)
```

`kanban-tall-column`:

```diff
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
+ /url: https://github.com/acme/orbit-api/issues/30
+ text: "Queue #2"
… 17 more changed line(s)
```

`kanban`:

```diff
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
+ /url: https://github.com/acme/orbit-api/issues/30
+ text: "Queue #2"
… 17 more changed line(s)
```

`settings-task-master-projects`:

```diff
+ text: Priority
+ combobox "Priority of aurora-web":
+ option "High"
+ option "Normal" [selected]
+ option "Low"
+ text: Priority
+ combobox "Priority of orbit-api":
+ option "High" [selected]
+ option "Normal"
+ option "Low"
```

`tablet-tasks-board`:

```diff
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
+ /url: https://github.com/acme/orbit-api/issues/30
+ text: "Queue #2"
… 17 more changed line(s)
```

`tablet-tasks-stacked`:

```diff
- text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #2 Queued — waiting for a…
+ text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #3 Queued — waiting for a…
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
… 16 more changed line(s)
```

`tasks-claim-prerequisites`:

```diff
+ 'button "Open task: feat(export): Stream large exports to disk"'
+ 'button "Task actions: feat(export): Stream large exports to disk"':
+ img
+ text: "feat(export): Stream large exports to disk"
+ link "#31":
+ /url: https://github.com/acme/orbit-api/issues/31
+ img
+ text: "#31"
+ text: Do next just now orbit-api pinned · this machine
+ 'link "epic #30"':
+ /url: https://github.com/acme/orbit-api/issues/30
+ text: "Queue #2"
… 17 more changed line(s)
```

10 more text change(s) in `summary.json` (`text`).
