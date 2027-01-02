## Visual check

132 shots (61 scenes) compared: **6 changed** in 2 scene(s), 2 new, 0 removed, 124 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tablet-tasks-board` | changed 4 of 4 | fold: 46 px, area 20×18 at 707,978 (0% of the shot), in `div.task-card-meta in region "Tasks"`<br>tablet: 46 px, area 20×18 at 707,1026 (0% of the shot), in `div.task-card-meta in region "Tasks"` |
| `tasks-claim-prerequisites` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-detail` | changed 2 of 2 | desktop: 108–621 px, area 138×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |

**Text changes**

`tablet-tasks-board`:

```diff
- 'img "GitHub sync error: GitHub rejected this write (HTTP 404) for POST /repos/acme/orbit-api/issues/8/comments — the…
```

`tasks-detail` (desktop dark):

```diff
- text: "Task #42 Cache the session lookup (CI timeout)"
+ text: "Task #38 Cache the session lookup (CI timeout)"
- 'region "Task Task #42 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #38 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #43 Cache the session lookup (CI timeout)"
+ text: "Task #39 Cache the session lookup (CI timeout)"
- 'region "Task Task #43 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #39 Cache the session lookup (CI timeout)"':
```
