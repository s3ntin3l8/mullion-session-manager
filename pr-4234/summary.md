## Visual check

26 shots (13 scenes) compared: **3 changed** in 2 scene(s), 0 new, 0 removed, 23 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-detail` | changed 2 of 2 | desktop: 621–722 px, area 139×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |
| `tasks-phone` | changed 1 of 2 | phone: 29 px, area 6×7 at 330,18 (0% of the shot), in `span.mobile-session-unread in button "Sessions 4"` |

**Text changes**

`tasks-detail` (desktop dark):

```diff
- text: "Task #44 Cache the session lookup (CI timeout)"
+ text: "Task #28 Cache the session lookup (CI timeout)"
- 'region "Task Task #44 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #28 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #45 Cache the session lookup (CI timeout)"
+ text: "Task #29 Cache the session lookup (CI timeout)"
- 'region "Task Task #45 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #29 Cache the session lookup (CI timeout)"':
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
+ button "Sessions 4 unread elsewhere":
+ text: Sessions 4
```
