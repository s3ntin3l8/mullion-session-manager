## Visual check

30 shots (15 scenes) compared: **4 changed** in 2 scene(s), 2 new, 0 removed, 24 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-models-phone` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `settings-models` | changed 2 of 2 | desktop: 20566–23514 px, area 773×606 at 438,200 (36.1% of the shot), in `region "Models" (section.settings-form-group)` |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 715–726 px, area 277×8 at 611,227 (0.2% of the shot), in `div.settings-row-desc in dialog "Settings"` |

**Text changes**

`settings-models`:

```diff
- text: Default model for each agent CLI.
+ text: A model per tier and a tier per step.
- text: Defaults for new sessions and Task Master workers. A task's
+ text: Each step of work has a tier, and each tier has a model per CLI. A new session uses Medium. A task's
- text: . Hermes reviews use Review relay → Review policy → Model.
- radiogroup "Agent CLI":
- radio "Claude Code" [checked]
- radio "Codex"
- radio "opencode"
- radio "Antigravity"
- radio "MiniMax Code"
- radio "Grok Build"
… 108 more changed line(s)
```

`settings-task-master-projects`:

```diff
- text: Models Which model each agent runs, per round too, is set on one page.
+ text: Models Which model each agent runs, and which tier each step uses, is set on one page.
```
