## Visual check

194 shots (90 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 190 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-slots-phone` | changed 2 of 2 | phone: 13464–15157 px, area 366×544 at 12,232 (60.5% of the shot), in `listitem "travel-laptop unreachable burst 0/1 slo…" (li.task-slots-host)` |
| `tasks-slots` | changed 2 of 2 | desktop: 14801–25483 px, area 340×515 at 924,159 (13.5% of the shot), in `list "Hosts" (ul.task-slots-hosts)` / `div.task-slots-panel in group "Worker slots"` |

**Text changes**

`tasks-slots-phone`:

```diff
- term: CPU load
+ term: CPU
- meter "CPU load on This machine"
+ meter "CPU on This machine"
- term: CPU load
+ term: CPU
- meter "CPU load on mac-mini"
- text: 132%
+ meter "CPU on mac-mini"
+ text: 59%
+ term: Load
+ definition: 1.3 per core
```

`tasks-slots`:

```diff
- term: CPU load
+ term: CPU
- meter "CPU load on This machine"
+ meter "CPU on This machine"
- term: CPU load
+ term: CPU
- meter "CPU load on mac-mini"
- text: 132%
+ meter "CPU on mac-mini"
+ text: 59%
+ term: Load
+ definition: 1.3 per core
```
