## Visual check

100 shots (45 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 98 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-detail` | changed 2 of 2 | desktop: 30436–63525 px, area 1406×782 at 26,62 (84.8% of the shot), in `status (div[data-testid=ci-hold-needs-human]) in region "Task Task #35 Cache the session lookup …"` / `region "Task Task #36 Cache the session lookup …" (div[data-testid=task-detail-view])` |

**Text changes**

`tasks-detail`:

```diff
- button "Tasks, 3 need you":
+ button "Tasks, 4 need you":
- button "Notifications, 4 need you": "4"
+ button "Notifications, 5 need you": "5"
- text: REVIEWING 10m ago
+ text: REVIEWING 10m ago CI timed out in test-backend, likely a flake — test-backend
+ status:
+ text: "Needs a human: CI timed out in test-backend, likely a flake — test-backend Approve the task, then use \"Merge …
+ button "Re-run failed jobs"
- button "Tasks, 3" [pressed]:
+ button "Tasks, 4" [pressed]:
```
