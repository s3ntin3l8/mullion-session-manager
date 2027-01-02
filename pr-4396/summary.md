## Visual check

24 shots (12 scenes) compared: **5 changed** in 3 scene(s), 0 new, 0 removed, 19 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 1752–1811 px, area 699×376 at 438,401 (20.3% of the shot), in `div.dock` |
| `settings-task-master` | changed 2 of 2 | desktop: 8796–9036 px, area 776×194 at 438,615 (11.6% of the shot), in `div.dock-empty` / `div.settings-row in dialog "Settings"` |
| `tasks-phone` | changed 1 of 2 | phone: 29 px, area 6×7 at 330,18 (0% of the shot), in `span.mobile-session-unread in button "Sessions 4"` |

**Text changes**

`settings-task-master-projects`:

```diff
+ text: "Slow claiming: host load Auto-claim takes nothing for a host whose 1-minute load average per core is at or abo…
+ 'spinbutton "Slow claiming: host load"': "1"
+ text: "Slow claiming: provider quota When Runway reports an agent's provider window at or above this, auto-claim take…
+ 'spinbutton "Slow claiming: provider quota"': "80"
+ text: "Slow claiming: rate-limited tasks When this many of an agent's tasks are waiting on a provider rate limit, aut…
+ 'spinbutton "Slow claiming: rate-limited tasks"': "2"
```

`settings-task-master`:

```diff
+ text: "Slow claiming: host load Auto-claim takes nothing for a host whose 1-minute load average per core is at or abo…
+ 'spinbutton "Slow claiming: host load"': "1"
+ text: "Slow claiming: provider quota When Runway reports an agent's provider window at or above this, auto-claim take…
+ 'spinbutton "Slow claiming: provider quota"': "80"
+ text: "Slow claiming: rate-limited tasks When this many of an agent's tasks are waiting on a provider rate limit, aut…
+ 'spinbutton "Slow claiming: rate-limited tasks"': "2"
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
+ button "Sessions 4 unread elsewhere":
+ text: Sessions 4
```
