## Visual check

210 shots (98 scenes) compared: **8 changed** in 4 scene(s), 2 new, 0 removed, 200 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 14821–19379 px, area 778×514 at 437,295 (30.9% of the shot), in `div.settings-list in dialog "Settings"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 13050–17793 px, area 778×501 at 437,295 (30.1% of the shot), in `div.settings-list in dialog "Settings"` / `div.cmux-scroll in dialog "Settings"` |
| `settings-hosts-updating` | changed 2 of 2 | desktop: 17335–25662 px, area 778×514 at 437,295 (30.9% of the shot), in `div.settings-list in dialog "Settings"` / `div.dock-empty` |
| `settings-hosts` | changed 2 of 2 | desktop: 12920–17722 px, area 778×501 at 437,295 (30.1% of the shot), in `div.settings-list in dialog "Settings"` / `div.cmux-scroll in dialog "Settings"` |

**Text changes**

`settings-hosts-update-failed`:

```diff
- text: This machine local · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB · Mullion 1.0.0 always online main …
- spinbutton "Max task workers for Local"
- button "Park"
- button "Config"
- text: Guaranteed for tasks
- spinbutton "Guaranteed for tasks for Local"
- text: "% May borrow up to"
- spinbutton "May borrow up to for Local"
- text: "% 11 of 16 cores guaranteed, up to 14 when the rest is idle. The same value in both turns borrowing off. Backg…
- spinbutton "Background memory for Local"
- text: "%"
+ text: This machine Main · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB online
… 35 more changed line(s)
```

`settings-hosts-update-unavailable`:

```diff
- text: This machine local · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB · Mullion 1.0.0 always online main …
- spinbutton "Max task workers for Local"
- button "Park"
- button "Config"
- text: Guaranteed for tasks
- spinbutton "Guaranteed for tasks for Local"
- text: "% May borrow up to"
- spinbutton "May borrow up to for Local"
- text: "% 11 of 16 cores guaranteed, up to 14 when the rest is idle. The same value in both turns borrowing off. Backg…
- spinbutton "Background memory for Local"
- text: "%"
+ text: This machine Main · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB online
… 35 more changed line(s)
```

`settings-hosts-updating`:

```diff
- text: This machine local · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB · Mullion 1.0.0 always online main …
- spinbutton "Max task workers for Local"
- button "Park"
- button "Config"
- text: Guaranteed for tasks
- spinbutton "Guaranteed for tasks for Local"
- text: "% May borrow up to"
- spinbutton "May borrow up to for Local"
- text: "% 11 of 16 cores guaranteed, up to 14 when the rest is idle. The same value in both turns borrowing off. Backg…
- spinbutton "Background memory for Local"
- text: "%"
+ text: This machine Main · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB online
… 60 more changed line(s)
```

`settings-hosts`:

```diff
- text: This machine local · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB · Mullion 1.0.0 always online main …
- spinbutton "Max task workers for Local"
- button "Park"
- button "Config"
- text: Guaranteed for tasks
- spinbutton "Guaranteed for tasks for Local"
- text: "% May borrow up to"
- spinbutton "May borrow up to for Local"
- text: "% 11 of 16 cores guaranteed, up to 14 when the rest is idle. The same value in both turns borrowing off. Backg…
- spinbutton "Background memory for Local"
- text: "%"
+ text: This machine Main · Linux · 16 cores · load 4.00 · 40.0 GB free of 64.0 GB online
… 34 more changed line(s)
```
