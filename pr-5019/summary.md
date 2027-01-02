## Visual check

232 shots (104 scenes) compared: **10 changed** in 5 scene(s), 0 new, 0 removed, 222 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 5690–7119 px, area 773×495 at 438,228 (29.5% of the shot), in `region "iOS Simulator" (section[data-testid=devices-ios])` |
| `settings-devices` | changed 2 of 2 | desktop: 887–911 px, area 615×469 at 439,246 (22.3% of the shot), in `div.settings-row-desc in region "Android"` |
| `settings-hosts-update-failed` | changed 2 of 2 | desktop: 708–730 px, area 266×11 at 582,572 (0.2% of the shot), in `details.storage-details in dialog "Settings"` |
| `settings-hosts-update-unavailable` | changed 2 of 2 | desktop: 708–730 px, area 266×11 at 582,544 (0.2% of the shot), in `details.storage-details in dialog "Settings"` |
| `settings-hosts` | changed 2 of 2 | desktop: 708–730 px, area 266×11 at 582,544 (0.2% of the shot), in `details.storage-details in dialog "Settings"` |

**Text changes**

`settings-devices-ios-form`:

```diff
- text: Android emulators and phones streamed into the dashboard. Find phones on the network Lists phones that have wir…
- combobox "Find phones on the network": Server default (On)
+ text: Android emulators and phones streamed into the dashboard.
- text: Android Emulators and phones whose screens you can open in a panel. Emulator window Headless skips the emulator…
- combobox "Emulator window": Server default (Headless)
- text: Emulator GPU How the emulator draws. Software rendering works everywhere; the GPU mode “host” uses this machine…
+ text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
```

`settings-devices`:

```diff
- text: Android emulators and phones streamed into the dashboard. Find phones on the network Lists phones that have wir…
- combobox "Find phones on the network": Server default (On)
+ text: Android emulators and phones streamed into the dashboard.
- text: Android Emulators and phones whose screens you can open in a panel. Emulator window Headless skips the emulator…
- combobox "Emulator window": Server default (Headless)
- text: Emulator GPU How the emulator draws. Software rendering works everywhere; the GPU mode “host” uses this machine…
+ text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
```

`settings-hosts-update-failed`:

```diff
- group: "Advanced: addresses, health checks, automation tokens, SSH bridges"
+ group: "Advanced: addresses, offline hosts, automation tokens, SSH bridges"
```

`settings-hosts-update-unavailable`:

```diff
- group: "Advanced: addresses, health checks, automation tokens, SSH bridges"
+ group: "Advanced: addresses, offline hosts, automation tokens, SSH bridges"
```

`settings-hosts`:

```diff
- group: "Advanced: addresses, health checks, automation tokens, SSH bridges"
+ group: "Advanced: addresses, offline hosts, automation tokens, SSH bridges"
```
