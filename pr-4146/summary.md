## Visual check

110 shots (50 scenes) compared: **3 changed** in 2 scene(s), 0 new, 0 removed, 107 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `memory-alert` | changed 2 of 2 | desktop: 6670–60154 px, area 1054×429 at 337,59 (34.9% of the shot), in `list in region "Session memory usage"` / `region "Session memory usage" (section.resource-alert-sessions)` |
| `tasks-detail` | changed 1 of 2 | desktop: 555 px, area 129×9 at 1146,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |

**Text changes**

`memory-alert`:

```diff
+ region "Session memory usage":
+ group:
+ text: Top sessions by memory
+ list:
+ listitem:
+ button "Workspace build aurora-web":
+ strong: Workspace build
+ text: aurora-web
+ text: 6.8 GiB
+ button "Stop"
+ listitem:
+ button "Integration tests orbit-api":
… 10 more changed line(s)
```

`tasks-detail`:

```diff
- text: "Task #37 Cache the session lookup (CI timeout)"
+ text: "Task #33 Cache the session lookup (CI timeout)"
- 'region "Task Task #37 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #33 Cache the session lookup (CI timeout)"':
```
