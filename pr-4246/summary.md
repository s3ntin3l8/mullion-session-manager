## Visual check

126 shots (58 scenes) compared: **1 changed** in 1 scene(s), 2 new, 0 removed, 123 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-task-master` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `tasks-detail` | changed 1 of 2 | desktop: 108 px, area 18×9 at 1138,11 (0% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |

**Text changes**

`tasks-detail`:

```diff
- text: "Task #42 Cache the session lookup (CI timeout)"
+ text: "Task #38 Cache the session lookup (CI timeout)"
- 'region "Task Task #42 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #38 Cache the session lookup (CI timeout)"':
```
