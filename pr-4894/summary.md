## Visual check

46 shots (22 scenes) compared: **8 changed** in 4 scene(s), 0 new, 0 removed, 38 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-feature-build-planned-detail` | changed 2 of 4 | desktop: 312–314 px, area 123×10 at 425,538 (0.1% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-feature-build` | changed 2 of 2 | desktop: 1236–1318 px, area 832×76 at 425,538 (4.9% of the shot), in `list (ul.feature-parts) in region "Task #40 feat(export): Scheduled exports"` |
| `tasks-slots-phone` | changed 2 of 2 | phone: 11068–11904 px, area 366×277 at 12,506 (30.8% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 20579–21517 px, area 696×450 at 557,246 (24.2% of the shot), in `listitem "mac-mini online 2/2 slots CPU 59% Load …" (li.task-slots-host)` |

**Text changes**

`tasks-feature-build-planned-detail`:

```diff
- text: 3h ago orbit-api on this machine Prune old runs
+ text: 3h ago orbit-api on this machine Send the export by email
```

`tasks-feature-build`:

```diff
- text: 3h ago orbit-api on this machine Prune old runs
+ text: 3h ago orbit-api on this machine Send the export by email
- text: Send the export by email in review
+ text: running Send the export by email in review
```

`tasks-slots-phone`:

```diff
- text: Orchestrator waiting, no slot
+ text: Orchestrator waiting, no slot Running now
- listitem: Login route responses
+ listitem: Login route responses · being built
- text: Orchestrator waiting, no slot
+ text: Orchestrator waiting, no slot Running now
- listitem: Limit store and counters
+ listitem: Limit store and counters · in review
- text: 2h ago aurora-web pinned · this machine 2 parts being built
+ text: 2h ago aurora-web pinned · this machine 2 parts running
```

`tasks-slots`:

```diff
- text: Orchestrator waiting, no slot
+ text: Orchestrator waiting, no slot Running now
- listitem: Login route responses
+ listitem: Login route responses · being built
- text: Orchestrator waiting, no slot
+ text: Orchestrator waiting, no slot Running now
- listitem: Limit store and counters
+ listitem: Limit store and counters · in review
- text: 2h ago aurora-web pinned · this machine 2 parts being built
+ text: 2h ago aurora-web pinned · this machine 2 parts running
```
