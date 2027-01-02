## Visual check

22 shots (11 scenes) compared: **3 changed** in 2 scene(s), 0 new, 0 removed, 19 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-task-master` | changed 2 of 2 | desktop: 6378–7599 px, area 773×533 at 438,227 (31.8% of the shot), in `div.cmux-scroll in dialog "Settings"` |
| `tasks-phone` | changed 1 of 2 | phone: 29 px, area 6×7 at 330,18 (0% of the shot), in `span.mobile-session-unread in button "Sessions 4"` |

**Text changes**

`settings-task-master`:

```diff
+ text: "Nit sweep: batch size Docs and nit suggestions from approved reviews are filed as one low-priority issue per p…
+ 'spinbutton "Nit sweep: batch size"': "10"
+ text: "Nit sweep: longest wait File the issue anyway once the oldest collected nit is this old."
+ 'spinbutton "Nit sweep: longest wait"': "7"
+ text: "Nit sweep: approve automatically Approve the sweep issue as soon as it is filed, so a worker can claim it. Off…
+ 'button "Nit sweep: approve automatically"'
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
+ button "Sessions 4 unread elsewhere":
+ text: Sessions 4
```
