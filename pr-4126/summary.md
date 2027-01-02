## Visual check

102 shots (46 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 100 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-merge-pending` | changed 2 of 2 | desktop: 16536–17224 px, area 315×416 at 1065,456 (10.1% of the shot), in `region "Task #12 Tighten the session cookie fla…" (div[data-testid=task-detail-view])` |

**Text changes**

`tasks-merge-pending`:

```diff
- text: "Merge attempt failed: GitHub API error (HTTP 404) for GET /repos/acme/aurora-web/pulls/19: {\"message\":\"Not …
- button "Merge now"
+ button "Retry merge"
- text: "Merge attempt failed: GitHub API error (HTTP 404) for GET /repos/acme/aurora-web/pulls/19: {\"message\":\"Not …
+ text: "Merge attempt failed: GitHub API error (HTTP 404) for GET /repos/acme/aurora-web/pulls/19: {\"message\":\"Not …
```
