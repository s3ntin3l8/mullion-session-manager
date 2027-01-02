## Visual check

22 shots (11 scenes) compared: **3 changed** in 2 scene(s), 0 new, 0 removed, 19 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-task-master` | changed 2 of 2 | desktop: 8757–10119 px, area 773×550 at 438,227 (32.8% of the shot), in `div.cmux-scroll in dialog "Settings"` |
| `tasks-phone` | changed 1 of 2 | phone: 29 px, area 6×7 at 330,18 (0% of the shot), in `span.mobile-session-unread in button "Sessions 4"` |

**Text changes**

`settings-task-master`:

```diff
+ text: Avoid file overlap Do not auto-claim a ready task whose issue names a file that a task in progress or in review…
+ button "Avoid file overlap" [pressed]
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
+ button "Sessions 4 unread elsewhere":
+ text: Sessions 4
```
