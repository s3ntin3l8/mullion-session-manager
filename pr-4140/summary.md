## Visual check

108 shots (49 scenes) compared: **1 changed** in 1 scene(s), 2 new, 0 removed, 105 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `session-handoff` | new 2 of 2 | axe `region` (moderate): 0 → 55 nodes |
| `tasks-detail` | changed 1 of 2 | desktop: 731 px, area 139×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |

**Text changes**

`tasks-detail`:

```diff
- text: "Task #40 Cache the session lookup (CI timeout)"
+ text: "Task #36 Cache the session lookup (CI timeout)"
- 'region "Task Task #40 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #36 Cache the session lookup (CI timeout)"':
```
