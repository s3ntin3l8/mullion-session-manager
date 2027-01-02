## Visual check

36 shots (18 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 32 identical.

> **Health gate: 1 shot(s) with new findings** (0 new console error(s), 1 new or increased serious/critical axe rule(s)): `tasks-feature-build-phone.phone.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-feature-build-phone` | changed 2 of 2 | phone: 28656–76792 px, area 370×524 at 10,235 (58.9% of the shot), in `div[data-testid=feature-stop] in region "Task #40 feat(export): Scheduled exports"` / `textbox (textarea#feature-reply-904) in region "Task #40 feat(export): Scheduled exports"`<br>axe `color-contrast` (serious): 0 → 1 nodes (phone light) |
| `tasks-feature-build` | changed 2 of 2 | desktop: 29983–66330 px, area 319×702 at 1063,198 (17.3% of the shot), in `div[data-testid=feature-stop] in region "Task #40 feat(export): Scheduled exports"` / `region "Task #40 feat(export): Scheduled exports" (div[data-testid=task-detail-view])` |

**Text changes**

`tasks-feature-build-phone`:

```diff
- text: The schedule form and the runner are in the feature branch. Open the preview and try a daily export. Continue w…
+ paragraph:
+ strong: "New:"
+ text: the schedule form and the runner.
+ list:
+ listitem: Open the export page and create a daily export.
+ listitem: The next run time should read right.
+ paragraph:
+ strong: "Not final:"
+ text: the email is still in review. Do the times read right?
+ button "Open preview"
+ text: Feedback (optional)
```

`tasks-feature-build`:

```diff
- text: The schedule form and the runner are in the feature branch. Open the preview and try a daily export. Continue w…
+ paragraph:
+ strong: "New:"
+ text: the schedule form and the runner.
+ list:
+ listitem: Open the export page and create a daily export.
+ listitem: The next run time should read right.
+ paragraph:
+ strong: "Not final:"
+ text: the email is still in review. Do the times read right?
+ button "Open preview"
+ text: Feedback (optional)
```
