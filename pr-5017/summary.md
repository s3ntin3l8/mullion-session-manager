## Visual check

232 shots (104 scenes) compared: **20 changed** in 10 scene(s), 12 new, 0 removed, 200 identical.

> **Health gate: 1 shot(s) with new findings** (0 new console error(s), 1 new or increased serious/critical axe rule(s)): `settings-host-dialog.desktop.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `phone-settings` | changed 2 of 2 | phone: 2334–2350 px, area 154×275 at 21,504 (12.9% of the shot), in `div.settings-nav-items in region "Settings"` |
| `settings-agent-list` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `settings-agent` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 7494–7553 px, area 154×602 at 222,206 (7.2% of the shot), in `div.settings-nav-items in dialog "Settings"` |
| `settings-devices` | changed 2 of 2 | desktop: 7494–7553 px, area 154×602 at 222,206 (7.2% of the shot), in `div.settings-nav-items in dialog "Settings"` |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes<br>axe `color-contrast` (serious): 0 → 1 nodes (desktop light) |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 259–261 px, area 68×13 at 223,224 (0.1% of the shot), in `span.settings-nav-label in button "Agents"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 259–261 px, area 68×13 at 223,224 (0.1% of the shot), in `span.settings-nav-label in button "Agents"` |
| `settings-hosts-updating` | changed 2 of 2 | desktop: 259–261 px, area 68×13 at 223,224 (0.1% of the shot), in `span.settings-nav-label in button "Agents"` |
| `settings-hosts` | changed 2 of 2 | desktop: 259–261 px, area 68×13 at 223,224 (0.1% of the shot), in `span.settings-nav-label in button "Agents"` |
| `settings-mcp-servers` | changed 2 of 2 | desktop: 3303–3318 px, area 154×291 at 222,518 (3.5% of the shot), in `div.settings-nav-items in dialog "Settings"` |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 10520–11574 px, area 989×582 at 222,227 (44.4% of the shot), in `div.cmux-scroll in dialog "Settings"` |
| `settings-task-master` | changed 2 of 2 | desktop: 15171–15800 px, area 992×291 at 222,518 (22.3% of the shot), in `region "Tier per step" (section.settings-steps)` |

**Text changes**

`phone-settings`:

```diff
- button "Models":
- img
- text: Models
```

`settings-devices-ios-form`:

```diff
- button "Models":
- img
- text: Models
```

`settings-devices`:

```diff
- button "Models":
- img
- text: Models
```

`settings-hosts-update-failed`:

```diff
- button "Models":
- img
- text: Models
```

`settings-hosts-update-unavailable`:

```diff
- button "Models":
- img
- text: Models
```

`settings-hosts-updating`:

```diff
- button "Models":
- img
- text: Models
```

`settings-hosts`:

```diff
- button "Models":
- img
- text: Models
```

`settings-mcp-servers`:

```diff
- button "Models":
- img
- text: Models
```

2 more text change(s) in `summary.json` (`text`).
