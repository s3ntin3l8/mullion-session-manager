## Visual check

28 shots (14 scenes) compared: **8 changed** in 4 scene(s), 0 new, 0 removed, 20 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 17156–20974 px, area 778×468 at 437,341 (28.1% of the shot), in `div.settings-list in dialog "Settings"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 15476–19254 px, area 778×468 at 437,341 (28.1% of the shot), in `div.settings-list in dialog "Settings"` / `div.dock` |
| `settings-hosts-updating` | changed 2 of 2 | desktop: 15249–22768 px, area 778×453 at 437,341 (27.2% of the shot), in `div.settings-list in dialog "Settings"` |
| `settings-hosts` | changed 2 of 2 | desktop: 15898–19715 px, area 778×468 at 437,341 (28.1% of the shot), in `div.settings-list in dialog "Settings"` / `div.dock` |

**Text changes**

`settings-hosts-update-failed` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 5.94 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 3.46 · 12.3 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```

`settings-hosts-update-failed` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 5.94 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 4.17 · 12.4 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```

`settings-hosts-update-unavailable` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 5.41 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 3.41 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```

`settings-hosts-update-unavailable` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 5.41 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 3.41 · 12.4 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```

`settings-hosts-updating` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 6.18 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 4.17 · 12.4 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 4 more changed line(s)
```

`settings-hosts-updating` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 6.18 · 12.1 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 4.17 · 12.2 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 4 more changed line(s)
```

`settings-hosts` (desktop dark):

```diff
- text: This machine local · Linux · 4 cores · load 5.18 · 12.1 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 2.84 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```

`settings-hosts` (desktop light):

```diff
- text: This machine local · Linux · 4 cores · load 5.41 · 12.2 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 2.84 · 12.5 GB free of 15.6 GB · Mullion 1.0.0 always online main M…
- text: Background CPU
- spinbutton "Background CPU for Local"
- text: "% 2 of 4 cores Background memory"
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for Local"
+ text: "% May borrow up to"
+ spinbutton "May borrow up to for Local"
+ text: "% 2 of 4 cores guaranteed, up to 3 when the rest is idle. The same value in both turns borrowing off. Backgrou…
+ text: Guaranteed for tasks
+ spinbutton "Guaranteed for tasks for mac-mini"
… 1 more changed line(s)
```
