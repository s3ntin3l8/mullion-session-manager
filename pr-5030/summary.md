## Visual check

260 shots (108 scenes) compared: **12 changed** in 6 scene(s), 44 new, 0 removed, 204 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `phone-settings` | changed 2 of 2 | phone: 5288–5289 px, area 154×629 at 21,151 (29.4% of the shot), in `div.settings-nav-items in region "Settings"` |
| `settings-agent-install` | new 2 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light) |
| `settings-agent-list` | changed 2 of 2 | phone: 1011–1109 px, area 355×71 at 17,671 (7.7% of the shot), in `div.settings-eyebrow-block in region "Defaults"` / `button "Usage limits Runway" (button.list-page-item)` |
| `settings-agent` | new 6 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 20347–21636 px, area 993×582 at 222,227 (44.6% of the shot), in `region "iOS Simulator" (section[data-testid=devices-ios])` |
| `settings-devices` | changed 2 of 2 | desktop: 22899–23725 px, area 993×581 at 222,228 (44.5% of the shot), in `div.settings-form in dialog "Settings"` / `region "Android" (section[data-testid=devices-android])` |
| `settings-general` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-github-reviews` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-page` | new 8 of 8 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 2 nodes (tablet dark, tablet light, unfolded dark, unfolded light) |
| `settings-hosts-update-failed` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-update-unavailable` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-updating` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-mcp-servers` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 29737–30043 px, area 992×582 at 222,227 (44.5% of the shot), in `region "Tier per step" (section.settings-steps)` |
| `settings-task-master` | changed 2 of 2 | desktop: 30061–30074 px, area 993×582 at 222,227 (44.6% of the shot), in `region "Defaults for every project" (section.settings-form-group)` |

**Text changes**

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
… 40 more changed line(s)
```

`settings-agent-list`:

```diff
+ button "Usage limits Runway":
+ img
+ text: Usage limits Runway
+ img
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
… 47 more changed line(s)
```

`settings-devices`:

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
… 47 more changed line(s)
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
… 152 more changed line(s)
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
… 152 more changed line(s)
```
