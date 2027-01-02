## Visual check

228 shots (103 scenes) compared: **8 changed** in 4 scene(s), 14 new, 0 removed, 206 identical.

> **Health gate: 4 shot(s) with new findings** (4 new console error(s), 0 new or increased serious/critical axe rule(s)): `settings-agents-expanded.desktop-tall.dark.png`, `settings-agents-expanded.desktop-tall.light.png`, `settings-agents-expanded.phone-tall.dark.png`, `settings-agents-expanded.phone-tall.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `launcher-cli-missing-on-host` | new 4 of 4 | axe `region` (moderate): 0 → 17 nodes (desktop dark, desktop light)<br>axe `heading-order` (moderate): 0 → 1 nodes (phone dark, phone light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-agents-expanded` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop-tall dark, desktop-tall light)<br>new console error: `Failed to load resource: the server responded with a status of 503 (Service Unavailable)`<br>axe `region` (moderate): 0 → 1 nodes (phone-tall dark, phone-tall light) |
| `settings-agents` | new 4 of 4 | axe `region` (moderate): 0 → 16 nodes (desktop dark, desktop light)<br>axe `region` (moderate): 0 → 1 nodes (phone dark, phone light) |
| `settings-host-dialog` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 5524–5722 px, area 778×128 at 437,455 (7.7% of the shot), in `div[data-testid=host-row-5f0c7a2e-3b1d-4c8e-9…] in dialog "Settings"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 3307–3321 px, area 778×100 at 437,455 (6% of the shot), in `div.dock` |
| `settings-hosts-updating` | changed 2 of 2 | desktop: 7773–7890 px, area 774×354 at 439,455 (21.1% of the shot), in `div[data-testid=host-row-9b3e1f4a-6c2d-4e8b-8…] in dialog "Settings"` |
| `settings-hosts` | changed 2 of 2 | desktop: 3307–3321 px, area 778×100 at 437,455 (6% of the shot), in `div.dock` |

**Text changes**

`settings-hosts-update-failed`:

```diff
- text: mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect v0.3.0 → v0.…
+ text: "mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect CLI updates…
```

`settings-hosts-update-unavailable`:

```diff
- text: mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect v0.3.0 → v0.…
+ text: "mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect CLI updates…
```

`settings-hosts-updating`:

```diff
- text: mac-mini Worker · macOS · capacity unknown · max 2 task workers online
+ text: "mac-mini Worker · macOS · capacity unknown · max 2 task workers CLI updates available: codex online"
- text: build-box Worker · macOS · capacity unknown · max 2 task workers online
+ text: "build-box Worker · macOS · capacity unknown · max 2 task workers CLI updates available: codex online"
- text: slow-laptop Worker · macOS · capacity unknown · max 2 task workers online
+ text: "slow-laptop Worker · macOS · capacity unknown · max 2 task workers CLI updates available: codex online"
```

`settings-hosts`:

```diff
- text: mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect
+ text: "mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect CLI updates…
```
