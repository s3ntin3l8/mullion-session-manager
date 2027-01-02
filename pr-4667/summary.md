## Visual check

26 shots (13 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 22 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-slots-phone` | changed 2 of 2 | phone: 15221–16431 px, area 366×754 at 12,27 (83.8% of the shot), in `div.task-card in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 23536–24832 px, area 318×648 at 935,52 (15.9% of the shot), in `list "Hosts" (ul.task-slots-hosts)` |

**Text changes**

`tasks-slots-phone`:

```diff
- button "5/6 Auto-claim paused, slots, a task is waiting for a host slot, mac-mini overloaded, travel-laptop offline":…
+ button "6/6 Auto-claim paused, slots, every worker slot is in use, a task is waiting for a host slot, mac-mini overlo…
- strong: 5 of 6 slots used
+ strong: 6 of 6 slots used
- text: online 2 used, no own limit
+ text: online 3 used, no own limit
+ button "Add rate limiting to the login route"
+ text: Orchestrator waiting, no slot
+ list "Working parts of Add rate limiting to the login route":
+ listitem: Login route responses
+ listitem:
+ text: Orchestrator waiting, no slot
… 2 more changed line(s)
```

`tasks-slots`:

```diff
- button "5/6 slots paused, a task is waiting for a host slot" [expanded]: 5/6
+ button "6/6 slots paused, every worker slot is in use, a task is waiting for a host slot" [expanded]: 6/6
- strong: 5 of 6 slots used
+ strong: 6 of 6 slots used
- text: online 2 used, no own limit
+ text: online 3 used, no own limit
+ button "Add rate limiting to the login route"
+ text: Orchestrator waiting, no slot
+ list "Working parts of Add rate limiting to the login route":
+ listitem: Login route responses
+ listitem:
+ text: Orchestrator waiting, no slot
… 2 more changed line(s)
```
