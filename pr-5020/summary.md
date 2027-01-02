## Visual check

236 shots (105 scenes) compared: **10 changed** in 2 scene(s), 4 new, 0 removed, 222 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `launcher-cli-missing-on-host` | changed 2 of 4 | desktop: 773–1594 px, area 477×26 at 430,664 (1% of the shot), in `button "Install" (button.sb-btn)` |
| `settings-agent-install` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-agent` | changed 8 of 8 | desktop: 18668–19021 px, area 566×550 at 648,259 (24% of the shot), in `region "Hosts"`<br>phone: 20506–21437 px, area 356×592 at 17,151 (64% of the shot), in `region "Hosts"`<br>tablet: 62475–68923 px, area 1017×1052 at 523,838 (27.6% of the shot), in `region "Hosts"`<br>unfolded: 58726–65188 px, area 861×1060 at 519,558 (34.3% of the shot), in `region "Hosts"` |

**Text changes**

`launcher-cli-missing-on-host`:

```diff
+ button "Install"
```

`settings-agent` (desktop dark, desktop light):

```diff
- text: Hosts This machine 0.180.0 · Up to date
+ text: Hosts This machine 0.180.0 · Installed, not signed in
- button "Check This machine": Check
+ button "Sign in Codex on This machine": Sign in
+ button "More for This machine":
+ img
- button "Check mac-mini": Check
+ alert: "Update failed: npm is not on the login shell's PATH"
+ button "Try again Codex on mac-mini": Try again
+ button "More for mac-mini":
+ img
- button "Check build-box": Check
… 11 more changed line(s)
```

`settings-agent` (phone dark, phone light, tablet dark, tablet light, unfolded dark, unfolded light):

```diff
- text: Hosts This machine 0.180.0 · Up to date
+ text: Hosts This machine 0.180.0 · Installed, not signed in
- button "Check This machine": Check
+ button "Sign in Codex on This machine": Sign in
+ button "More for This machine":
+ img
- button "Check mac-mini": Check
+ alert: "Update failed: npm is not on the login shell's PATH"
+ button "Try again Codex on mac-mini": Try again
+ button "More for mac-mini":
+ img
- button "Check build-box": Check
… 17 more changed line(s)
```
