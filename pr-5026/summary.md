## Visual check

236 shots (105 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 232 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-devices-ios-form` | changed 2 of 2 | desktop: 5690–7119 px, area 773×495 at 438,228 (29.5% of the shot), in `region "iOS Simulator" (section[data-testid=devices-ios])` |
| `settings-devices` | changed 2 of 2 | desktop: 3780–3980 px, area 776×488 at 438,227 (29.2% of the shot), in `div.settings-row-desc in region "Android"` |

**Text changes**

`settings-devices-ios-form`:

```diff
- text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
- combobox "Emulator GPU": Server default (swiftshader_indirect)
+ text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
+ combobox "Emulator GPU": swiftshader_indirect
```

`settings-devices`:

```diff
- text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
- combobox "Emulator GPU": Server default (swiftshader_indirect)
+ text: Android Emulators and phones whose screens you can open in a panel. Emulator GPU How the emulator draws. Softwa…
+ combobox "Emulator GPU": swiftshader_indirect
```
