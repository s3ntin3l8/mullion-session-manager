## Visual check

34 shots (16 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 30 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-detail` | changed 2 of 2 | desktop: 1915–1921 px, area 287×72 at 1076,695 (1.6% of the shot), in `region "Task Task #900 Cache the session lookup…" (div[data-testid=task-detail-view])` |
| `tasks-workflow-approval` | changed 2 of 2 | desktop: 1915–1921 px, area 287×72 at 1076,515 (1.6% of the shot), in `p.sb-dim in region "Task #3 Orders list is slow with >10k r…"` |

**Text changes**

`tasks-detail`:

```diff
- definition: none (default)
+ definition:
+ text: none (default)
+ button "Edit"
- paragraph: Locked once a worker has claimed the task. Retry it, or move it to Backlog, to change.
+ paragraph: The worker and host are locked once a worker has claimed the task. Only the reviewer can still be changed.
```

`tasks-workflow-approval`:

```diff
- definition: none (default)
+ definition:
+ text: none (default)
+ button "Edit"
- paragraph: Locked once a worker has claimed the task. Retry it, or move it to Backlog, to change.
+ paragraph: The worker and host are locked once a worker has claimed the task. Only the reviewer can still be changed.
```
