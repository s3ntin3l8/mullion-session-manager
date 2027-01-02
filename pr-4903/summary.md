## Visual check

216 shots (100 scenes) compared: **10 changed** in 5 scene(s), 0 new, 0 removed, 206 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-host-dialog` | changed 2 of 2 | desktop: 52–100 px, area 23×25 at 436,527 (0% of the shot), in `button "Advanced: addresses, health checks, aut…"` / `div.dock-header` |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 5524–5722 px, area 778×128 at 437,455 (7.7% of the shot), in `div[data-testid=host-row-5f0c7a2e-3b1d-4c8e-9…] in dialog "Settings"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 3307–3321 px, area 778×100 at 437,455 (6% of the shot), in `div.dock` |
| `settings-hosts-updating` | changed 2 of 2 | desktop: 7773–7890 px, area 774×354 at 439,455 (21.1% of the shot), in `div[data-testid=host-row-9b3e1f4a-6c2d-4e8b-8…] in dialog "Settings"` |
| `settings-hosts` | changed 2 of 2 | desktop: 3307–3321 px, area 778×100 at 437,455 (6% of the shot), in `div.dock` |

**Text changes**

`settings-host-dialog`:

```diff
- text: mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect
+ text: "mac-mini Worker · macOS · capacity unknown · max 2 task workers · waiting for the agent to connect CLI updates…
```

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
