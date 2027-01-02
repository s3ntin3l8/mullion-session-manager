## Visual check

114 shots (52 scenes) compared: **8 changed** in 4 scene(s), 2 new, 0 removed, 104 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `phone-settings` | changed 2 of 2 | phone: 1370–1380 px, area 101×183 at 21,596 (5.6% of the shot), in `div.settings-nav-items in region "Settings"` |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 7462–7517 px, area 154×602 at 222,206 (7.2% of the shot), in `div.settings-nav-items in dialog "Settings"` |
| `settings-devices` | changed 2 of 2 | desktop: 7462–7517 px, area 154×602 at 222,206 (7.2% of the shot), in `div.settings-nav-items in dialog "Settings"` |
| `settings-hosts` | changed 2 of 2 | desktop: 1223–1231 px, area 154×83 at 222,224 (1% of the shot), in `div.sidebar` |
| `settings-mcp-servers` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |

**Text changes**

`phone-settings`:

```diff
+ button "MCP servers":
+ img
+ text: MCP servers
```

`settings-devices-ios-form`:

```diff
+ button "MCP servers":
+ img
+ text: MCP servers
```

`settings-devices`:

```diff
+ button "MCP servers":
+ img
+ text: MCP servers
```

`settings-hosts` (desktop dark):

```diff
+ button "MCP servers":
+ img
+ text: MCP servers
- text: This machine local · Linux · 4 cores · load 5.35 · 12.4 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 5.92 · 12.3 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
```

`settings-hosts` (desktop light):

```diff
+ button "MCP servers":
+ img
+ text: MCP servers
- text: This machine local · Linux · 4 cores · load 5.00 · 12.4 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
+ text: This machine local · Linux · 4 cores · load 5.92 · 12.3 GB free of 15.3 GB · Mullion 1.0.0 always online main M…
```
