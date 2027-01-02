## Visual check

176 shots (81 scenes) compared: **44 changed** in 19 scene(s), 0 new, 0 removed, 132 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `fold-tasks-board-views` | changed 2 of 2 | fold: 19515–43647 px, area 1086×1387 at 120,222 (49.8% of the shot), in `div#stacked-section-ready in region "Ready"` |
| `kanban-tall-column` | changed 2 of 2 | desktop: 9170–10636 px, area 622×710 at 76,138 (34.1% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `kanban` | changed 2 of 2 | desktop: 12285–21627 px, area 622×442 at 76,138 (21.2% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 32376–66321 px, area 962×1080 at 152,228 (34.4% of the shot), in `div.kanban-column-body in region "Tasks"`<br>tablet: 32376–66321 px, area 962×1080 at 152,228 (26.8% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tablet-tasks-stacked` | changed 4 of 4 | fold: 44886–90808 px, area 1086×1395 at 120,214 (50.1% of the shot), in `div#stacked-section-ready in region "Ready"`<br>tablet: 73057–117952 px, area 1066×1955 at 120,214 (53.8% of the shot), in `div#stacked-section-ready in region "Ready"` / `div.task-board-lanes in region "Tasks"` |
| `tasks-claim-prerequisites` | changed 2 of 2 | desktop: 13224–13544 px, area 1198×539 at 92,141 (49.8% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-connection-lost` | changed 2 of 2 | desktop: 12285–21627 px, area 622×442 at 76,138 (21.2% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-facets-panel` | changed 2 of 2 | desktop: 11828–20930 px, area 515×542 at 290,138 (21.5% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-filter-menu` | changed 2 of 2 | desktop: 12181–21528 px, area 612×442 at 48,138 (20.9% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-host-choice` | changed 2 of 2 | desktop: 737–765 px, area 168×22 at 1133,171 (0.3% of the shot), in `button "Move to Backlog" (button.notif-gate-btn)` |
| `tasks-overlap-hold` | changed 4 of 4 | desktop: 16525–25515 px, area 622×539 at 76,138 (25.9% of the shot), in `div.kanban-column-body in region "Tasks"`<br>phone: 20164–31290 px, area 390×604 at 0,175 (71.6% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-phone-host-warning` | changed 2 of 2 | phone: 241–243 px, area 126×55 at 239,452 (2.1% of the shot), in `span.task-card-queue in region "Tasks"` |
| `tasks-phone` | changed 2 of 2 | phone: 241–243 px, area 126×55 at 239,452 (2.1% of the shot), in `span.task-card-queue in region "Tasks"` |
| `tasks-queued` | changed 2 of 2 | desktop: 256–275 px, area 62×22 at 1170,155 (0.1% of the shot), in `button "Do next" (button.notif-gate-btn)` |
| `tasks-saved-views` | changed 2 of 2 | desktop: 12285–21627 px, area 622×442 at 76,138 (21.2% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-selection-phone` | changed 2 of 2 | phone: 237–239 px, area 61×20 at 239,487 (0.4% of the shot), in `span.task-card-queue in region "Tasks"` |
| `tasks-selection` | changed 2 of 2 | desktop: 16437–23018 px, area 1228×719 at 97,138 (68.1% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 14737–22806 px, area 637×568 at 76,129 (27.9% of the shot), in `div.kanban-column-body in region "Tasks"` / `div.task-board-lanes in region "Tasks"` |
| `tasks-sorted` | changed 2 of 2 | desktop: 12980–18033 px, area 620×440 at 48,172 (21% of the shot), in `div.kanban-column-body in region "Tasks"` |

**Text changes**

`fold-tasks-board-views`:

```diff
- text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Next up Queued — waiting for a …
+ 'button "Task actions: feat(auth): Expire idle sessions after a week"':
+ img
+ text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #2 Queued — waiting for a…
- 'button "Open task: perf(db): speed up orders query with an index"'
- text: "perf(db): speed up orders query with an index just now orbit-api pinned · this machine Queue #2"
+ 'button "Task actions: Document the session cookie lifetime"':
+ img
- text: "just now aurora-web pinned · this machine Queue #3 Unblocks 1"
+ text: "Needed for #13 just now aurora-web pinned · this machine Next up Unblocks 1"
+ 'button "Task actions: Publish the session policy page"':
+ img
… 21 more changed line(s)
```

`kanban-tall-column`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 20 more changed line(s)
```

`kanban`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 20 more changed line(s)
```

`tablet-tasks-board`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 20 more changed line(s)
```

`tablet-tasks-stacked`:

```diff
- text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Next up Queued — waiting for a …
+ 'button "Task actions: feat(auth): Expire idle sessions after a week"':
+ img
+ text: "feat(auth): Expire idle sessions after a week aurora-web pinned · this machine Queue #2 Queued — waiting for a…
- 'button "Open task: perf(db): speed up orders query with an index"'
- text: "perf(db): speed up orders query with an index just now orbit-api pinned · this machine Queue #2"
+ 'button "Task actions: Document the session cookie lifetime"':
+ img
- text: "just now aurora-web pinned · this machine Queue #3 Unblocks 1"
+ text: "Needed for #13 just now aurora-web pinned · this machine Next up Unblocks 1"
+ 'button "Task actions: Publish the session policy page"':
+ img
… 21 more changed line(s)
```

`tasks-claim-prerequisites`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 21 more changed line(s)
```

`tasks-connection-lost`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 20 more changed line(s)
```

`tasks-facets-panel`:

```diff
+ 'button "Task actions: feat(settings): add dark mode toggle"':
+ img
+ 'button "Task actions: fix(sessions): stabilise the flaky session-reconciler test"':
+ img
+ 'button "Task actions: docs(webhooks): document the retry policy"':
+ img
+ 'button "Task actions: refactor(github): migrate PR badge polling to WS push"':
+ img
+ 'button "Task actions: fix(previews): investigate slow cold-start"':
+ img
+ 'button "Task actions: feat(palette): add keyboard shortcut for history"':
+ img
… 20 more changed line(s)
```

12 more text change(s) in `summary.json` (`text`).
