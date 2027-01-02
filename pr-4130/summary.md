## Visual check

102 shots (46 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 100 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-hosts` | changed 2 of 2 | desktop: 1953–3643 px, area 411×85 at 774,301 (2.7% of the shot), in `span.settings-list-row-trailing in dialog "Settings"` |

**Text changes**

`settings-hosts` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 6.30 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main
+ text: This machine local · Linux · 4 cores · load 4.95 · 12.6 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ spinbutton "Max task workers for Local"
+ text: Max task workers
+ spinbutton "Max task workers for mac-mini": "2"
```

`settings-hosts` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 6.67 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main
+ text: This machine local · Linux · 4 cores · load 5.52 · 12.6 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ spinbutton "Max task workers for Local"
+ text: Max task workers
+ spinbutton "Max task workers for mac-mini": "2"
```
