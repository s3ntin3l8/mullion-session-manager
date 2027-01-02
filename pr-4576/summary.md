## Visual check

194 shots (90 scenes) compared: **6 changed** in 3 scene(s), 0 new, 0 removed, 188 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-groups-phone` | changed 2 of 2 | phone: 32–34 px, area 162×772 at 127,29 (38% of the shot), in `span.attention-badge in button "Inbox, 6 need you"` |
| `tasks-groups` | changed 2 of 2 | desktop: 5618–8631 px, area 1405×813 at 26,21 (88.1% of the shot), in `div.task-board-lanes in region "Tasks"` |
| `tasks-merge-pending` | changed 2 of 2 | desktop: 35663–42043 px, area 1405×817 at 26,21 (88.6% of the shot), in `region "Task Task #990 Show the running version…" (div[data-testid=task-detail-view])` |

**Text changes**

`tasks-groups-phone`:

```diff
- button "Needs you 6"
+ button "Needs you 5"
- button "Tasks, 6 need you" [pressed]: Tasks
+ button "Tasks, 5 need you" [pressed]: Tasks
- button "Inbox, 7 need you": Inbox 7
+ button "Inbox, 6 need you": Inbox 6
```

`tasks-groups`:

```diff
- button "Tasks, 6 need you" [pressed]:
+ button "Tasks, 5 need you" [pressed]:
- button "4 Done, 3 need you"
+ button "4 Done, 2 need you"
- button "Notifications, 7 need you": "7"
+ button "Notifications, 6 need you": "6"
- button "Needs me 6"
+ button "Needs me 5"
- button "Merge failed or needs you 3" [disabled] [expanded]
+ button "Merge failed or needs you 2" [disabled] [expanded]
+ button "Waiting for merge 1" [expanded]
- button "Tasks, 6":
… 1 more changed line(s)
```

`tasks-merge-pending`:

```diff
- button "Tasks, 6 need you" [pressed]:
+ button "Tasks, 5 need you" [pressed]:
- button "4 Done, 3 need you"
+ button "4 Done, 2 need you"
- button "Notifications, 7 need you": "7"
+ button "Notifications, 6 need you": "6"
- button "Needs me 6"
+ button "Needs me 5"
- button "Merge failed or needs you 3" [disabled] [expanded]
+ button "Merge failed or needs you 2" [disabled] [expanded]
+ button "Waiting for merge 1" [expanded]
- text: "DONE 30m ago merge failed: Waiting for 1 check: visual / visual-check"
… 7 more changed line(s)
```
