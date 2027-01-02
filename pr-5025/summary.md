## Visual check

236 shots (105 scenes) compared: **14 changed** in 3 scene(s), 0 new, 0 removed, 222 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-agent-install` | changed 4 of 4 | desktop: 3052–3103 px, area 161×567 at 432,242 (7% of the shot), in `region "Defaults"`<br>phone: 25307–26259 px, area 356×592 at 17,151 (64% of the shot), in `region "Hosts"` |
| `settings-agent-list` | changed 2 of 2 | phone: 2027–2228 px, area 356×526 at 17,224 (56.9% of the shot), in `region "Defaults"` |
| `settings-agent` | changed 8 of 8 | desktop: 3052–3103 px, area 161×567 at 432,242 (7% of the shot), in `region "Defaults"`<br>phone: 25307–26259 px, area 356×592 at 17,151 (64% of the shot), in `region "Hosts"`<br>tablet: 80–224 px, area 58×84 at 791,642 (0.1% of the shot), in `div.settings-dropdown in dialog "Settings"`<br>unfolded: 6594–7121 px, area 304×1103 at 88,515 (12.6% of the shot), in `region "Defaults"` |

**Text changes**

`settings-agent-install` (desktop dark, desktop light):

```diff
- button "Codex Update on 1 host"
+ button "Codex Update failed on 1 host"
+ button "Global launchers actions.json":
+ img
+ text: Global launchers actions.json
- text: Global launchers Custom commands available in every project. Copy the file path to edit it.
- button "Copy path"
```

`settings-agent-install` (phone dark, phone light):

```diff
- text: Hosts This machine 0.180.0 · Installed, not signed in
- code: /usr/local/bin/codex
- text: · checked 1m ago
+ text: Hosts This machine 0.180.0 · Installed, not signed in checked 1m ago
- text: mac-mini 0.170.0 · Update available (0.180.0)
- code: /opt/homebrew/bin/codex
- text: · checked 4m ago
+ text: mac-mini 0.170.0 · Update available (0.180.0) checked 4m ago
- text: "travel-laptop 0.180.0 · Offline. Last check: Up to date"
- code: /home/demo/.local/bin/codex
- text: · checked 3h ago
+ text: "travel-laptop 0.180.0 · Offline. Last check: Up to date checked 3h ago"
```

`settings-agent-list`:

```diff
- button "Codex Update on 1 host":
- text: Codex Update on 1 host
+ button "Codex Update failed on 1 host":
+ text: Codex Update failed on 1 host
+ button "Global launchers actions.json":
+ img
+ text: Global launchers actions.json
+ img
- text: Global launchers Custom commands available in every project. Copy the file path to edit it.
- button "Copy path"
```

`settings-agent` (desktop dark, desktop light, unfolded dark, unfolded light):

```diff
- button "Codex Update on 1 host"
+ button "Codex Update failed on 1 host"
+ button "Global launchers actions.json":
+ img
+ text: Global launchers actions.json
- text: Global launchers Custom commands available in every project. Copy the file path to edit it.
- button "Copy path"
```

`settings-agent` (phone dark, phone light):

```diff
- text: Hosts This machine 0.180.0 · Installed, not signed in
- code: /usr/local/bin/codex
- text: · checked 1m ago
+ text: Hosts This machine 0.180.0 · Installed, not signed in checked 1m ago
- text: mac-mini 0.170.0 · Update available (0.180.0)
- code: /opt/homebrew/bin/codex
- text: · checked 4m ago
+ text: mac-mini 0.170.0 · Update available (0.180.0) checked 4m ago
- text: "travel-laptop 0.180.0 · Offline. Last check: Up to date"
- code: /home/demo/.local/bin/codex
- text: · checked 3h ago
+ text: "travel-laptop 0.180.0 · Offline. Last check: Up to date checked 3h ago"
```

`settings-agent` (tablet dark, tablet light):

```diff
+ option "Global launchers"
- text: Global launchers Custom commands available in every project. Copy the file path to edit it.
- button "Copy path"
```
