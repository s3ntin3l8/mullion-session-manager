## Visual check

262 shots (108 scenes) compared: **10 changed** in 5 scene(s), 54 new, 0 removed, 198 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `launcher-cli-missing-on-host` | changed 2 of 4 | desktop: 773–1594 px, area 477×26 at 430,664 (1% of the shot), in `button "Install" (button.sb-btn)` |
| `phone-settings` | changed 2 of 2 | phone: 5258–5262 px, area 154×628 at 21,151 (29.4% of the shot), in `div.settings-nav-items in region "Settings"` |
| `settings-agent-install` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-agent-list` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `settings-agent` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 21381–22737 px, area 993×597 at 222,206 (45.7% of the shot), in `region "iOS Simulator" (section[data-testid=devices-ios])` |
| `settings-devices` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-general` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-github-reviews` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-page` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-hosts-update-failed` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-update-unavailable` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-updating` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-mcp-servers` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 26169–26987 px, area 992×582 at 222,227 (44.5% of the shot), in `region "Tier per step" (section.settings-steps)` |
| `settings-task-master` | changed 2 of 2 | desktop: 30515–30796 px, area 993×582 at 222,227 (44.6% of the shot), in `region "Defaults for every project" (section.settings-form-group)` |

**Text changes**

`launcher-cli-missing-on-host`:

```diff
+ button "Install"
```

`phone-settings`:

```diff
- button "Account":
- img
- text: Account
- button "Appearance":
- img
- text: Appearance
- button "Terminal":
+ button "General":
- text: Terminal
- button "Keyboard & input":
+ text: General
+ button "Terminal & input":
… 43 more changed line(s)
```

`settings-devices-ios-form`:

```diff
- button "Account":
- img
- text: Account
- button "Appearance":
- img
- text: Appearance
- button "Terminal":
+ button "General":
- text: Terminal
- button "Keyboard & input":
+ text: General
+ button "Terminal & input":
… 55 more changed line(s)
```

`settings-task-master-projects`:

```diff
- button "Account":
- img
- text: Account
- button "Appearance":
- img
- text: Appearance
- button "Terminal":
+ button "General":
- text: Terminal
- button "Keyboard & input":
+ text: General
+ button "Terminal & input":
… 126 more changed line(s)
```

`settings-task-master`:

```diff
- button "Account":
- img
- text: Account
- button "Appearance":
- img
- text: Appearance
- button "Terminal":
+ button "General":
- text: Terminal
- button "Keyboard & input":
+ text: General
+ button "Terminal & input":
… 126 more changed line(s)
```
