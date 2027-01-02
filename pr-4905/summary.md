## Visual check

224 shots (102 scenes) compared: **0 changed**, 10 new, 0 removed, 214 identical.

> **Health gate: 6 shot(s) with new findings** (4 new console error(s), 4 new or increased serious/critical axe rule(s)): `settings-agents-expanded.desktop.dark.png`, `settings-agents-expanded.desktop.light.png`, `settings-agents-expanded.phone.dark.png`, `settings-agents-expanded.phone.light.png`, `settings-agents.desktop.light.png`, `settings-agents.phone.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-agents-expanded` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>new console error: `Failed to load resource: the server responded with a status of 503 (Service Unavailable)`<br>axe `color-contrast` (serious): 0 → 5 nodes (desktop light, phone light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-agents` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `color-contrast` (serious): 0 → 3 nodes (desktop light, phone light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
