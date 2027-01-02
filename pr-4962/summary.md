## Visual check

46 shots (22 scenes) compared: **6 changed** in 3 scene(s), 0 new, 0 removed, 40 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-models-phone` | changed 2 of 2 | phone: 1322–1353 px, area 333×30 at 25,187 (3% of the shot), in `p.settings-models-intro in region "Settings"` |
| `settings-models` | changed 2 of 2 | desktop: 1642–1668 px, area 774×29 at 437,245 (1.7% of the shot), in `p.settings-models-intro in dialog "Settings"` |
| `tasks-host-choice` | changed 2 of 2 | desktop: 10486–11332 px, area 315×418 at 1065,388 (10.2% of the shot), in `region "Task #11 Document the session cookie li…" (div[data-testid=task-detail-view])` |

**Text changes**

`settings-models-phone`:

```diff
- text: Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium. A task's
+ text: Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium. A task's own choice…
- text: (both roles) or
- code: "Reviewer-Model:"
- text: line wins, and so does a launcher that passes
+ text: line (worker only) or a launcher that passes
```

`settings-models`:

```diff
- text: Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium. A task's
+ text: Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium. A task's own choice…
- text: (both roles) or
- code: "Reviewer-Model:"
- text: line wins, and so does a launcher that passes
+ text: line (worker only) or a launcher that passes
```

`tasks-host-choice`:

```diff
- text: Small
- combobox "Small model": Default
```
