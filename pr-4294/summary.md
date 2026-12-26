## Visual check

22 shots (11 scenes) compared: **5 changed** in 3 scene(s), 0 new, 0 removed, 17 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-hosts` | changed 2 of 2 | desktop: 16016–17742 px, area 778×502 at 437,307 (30.1% of the shot), in `div.cmux-scroll in dialog "Settings"` / `div.dock-empty` |
| `tasks-detail` | changed 2 of 2 | desktop: 102–697 px, area 137×9 at 1138,11 (0.1% of the shot), in `div.sb-vh-title in complementary "Tasks sidebar"` |
| `tasks-phone` | changed 1 of 2 | phone: 29 px, area 6×7 at 330,18 (0% of the shot), in `span.mobile-session-unread in button "Sessions 4"` |

**Text changes**

`settings-hosts` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 7.36 · 12.7 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 1.52 · 12.6 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ text: Background CPU
+ spinbutton "Background CPU for Local"
+ text: "% 2 of 4 cores Background memory"
+ spinbutton "Background memory for Local"
+ text: "%"
```

`settings-hosts` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 7.36 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 1.52 · 12.6 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
+ text: Background CPU
+ spinbutton "Background CPU for Local"
+ text: "% 2 of 4 cores Background memory"
+ spinbutton "Background memory for Local"
+ text: "%"
```

`tasks-detail` (desktop dark):

```diff
- text: "Task #46 Cache the session lookup (CI timeout)"
+ text: "Task #30 Cache the session lookup (CI timeout)"
- 'region "Task Task #46 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #30 Cache the session lookup (CI timeout)"':
```

`tasks-detail` (desktop light):

```diff
- text: "Task #47 Cache the session lookup (CI timeout)"
+ text: "Task #31 Cache the session lookup (CI timeout)"
- 'region "Task Task #47 Cache the session lookup (CI timeout)"':
+ 'region "Task Task #31 Cache the session lookup (CI timeout)"':
```

`tasks-phone`:

```diff
- button "Sessions 2 unread elsewhere":
- text: Sessions 2
+ button "Sessions 4 unread elsewhere":
+ text: Sessions 4
```
