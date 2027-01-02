## Visual check

26 shots (12 scenes) compared: **8 changed** in 3 scene(s), 0 new, 0 removed, 18 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `kanban` | changed 2 of 2 | desktop: 3819–3926 px, area 418×195 at 285,107 (6.3% of the shot), in `div.kanban-column-body in region "Tasks"` |
| `tablet-tasks-board` | changed 4 of 4 | fold: 7229–7230 px, area 320×302 at 476,506 (3.2% of the shot), in `div.task-card in region "Tasks"`<br>tablet: 7229–7230 px, area 320×302 at 476,506 (2.5% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-detail` | changed 2 of 2 | desktop: 620–625 px, area 139×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |

**Text changes**

`kanban`:

```diff
- text: Speed up orders query with an index just now orbit-api pinned · this machine
+ text: Speed up orders query with an index just now orbit-api pinned · this machine Next up
- text: just now aurora-web pinned · this machine In Progress 2
+ text: "just now aurora-web pinned · this machine Queue #2 In Progress 2"
```

`tablet-tasks-board`:

```diff
- text: Speed up orders query with an index just now orbit-api pinned · this machine
+ text: Speed up orders query with an index just now orbit-api pinned · this machine Next up
- text: just now aurora-web pinned · this machine In Progress 2
+ text: "just now aurora-web pinned · this machine Queue #2 In Progress 2"
```

`tasks-detail` (desktop dark):

```diff
- text: "Task #40 Cache the session lookup (CI timeout)"
+ text: "Task #28 Cache the session lookup (CI timeout)"
- 'region "Task Task #40 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #28 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #41 Cache the session lookup (CI timeout)"
+ text: "Task #29 Cache the session lookup (CI timeout)"
- 'region "Task Task #41 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #29 Cache the session lookup (CI timeout)"':
```
