## Visual check

198 shots (92 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 194 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-slots-phone` | changed 2 of 2 | phone: 19269–21081 px, area 366×504 at 12,278 (56% of the shot), in `div.task-group in region "Tasks"` |
| `tasks-slots` | changed 2 of 2 | desktop: 26300–37593 px, area 340×631 at 924,89 (16.6% of the shot), in `list "Hosts" (ul.task-slots-hosts)` |

**Text changes**

`tasks-slots-phone`:

```diff
+ text: Tasks use 9.9 of 14 cores (11 guaranteed, 3 borrowed)
+ button "About cores for tasks on This machine": "?"
+ text: 9.8 of 13 cores · 11 test workers
+ text: waiting
```

`tasks-slots`:

```diff
+ text: Tasks use 9.9 of 14 cores (11 guaranteed, 3 borrowed)
+ button "About cores for tasks on This machine": "?"
+ text: 9.8 of 13 cores · 11 test workers
+ text: waiting
```
