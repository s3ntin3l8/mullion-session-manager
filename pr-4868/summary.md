## Visual check

42 shots (21 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 38 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-feature-build-phone` | changed 2 of 2 | phone: 3637–5130 px, area 344×149 at 23,617 (15.6% of the shot), in `list (ul.feature-parts) in region "Task #40 feat(export): Scheduled exports"` |
| `tasks-feature-build` | changed 2 of 2 | desktop: 22678–29592 px, area 1092×498 at 288,402 (42% of the shot), in `div.empty-grid-dropzone` / `region "Task #40 feat(export): Scheduled exports" (div[data-testid=task-detail-view])` |

**Text changes**

`tasks-feature-build-phone`:

```diff
- text: "feat(export): Scheduled exports"
+ text: "Feature build 3 of 5 parts feat(export): Scheduled exports"
- text: 3h ago orbit-api pinned · this machine Feature build 3 of 5 parts
+ text: 3h ago orbit-api on this machine
+ button "Orchestrator · Waiting for you , agent fake-agent.sh":
+ img
+ text: Orchestrator · Waiting for you , agent fake-agent.sh
- text: 11 3 running · 1 needs you · 6 idle · 1 ended
+ text: 10 2 running · 1 needs you · 6 idle · 1 ended
- text: Feature build · 3 of 5 parts
+ text: Feature build · 3 of 5 parts In review
- text: Store the schedules merged
… 48 more changed line(s)
```

`tasks-feature-build`:

```diff
- text: "feat(export): Scheduled exports"
+ text: "Feature build 3 of 5 parts feat(export): Scheduled exports"
- text: 3h ago orbit-api pinned · this machine Feature build 3 of 5 parts
+ text: 3h ago orbit-api on this machine
+ button "Orchestrator · Waiting for you , agent fake-agent.sh":
+ img
+ text: Orchestrator · Waiting for you , agent fake-agent.sh
- text: 11 3 running · 1 needs you · 6 idle · 1 ended
+ text: 10 2 running · 1 needs you · 6 idle · 1 ended
- text: Feature build · 3 of 5 parts
+ text: Feature build · 3 of 5 parts In review
- text: Store the schedules merged
… 48 more changed line(s)
```
