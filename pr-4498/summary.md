## Visual check

168 shots (77 scenes) compared: **2 changed** in 1 scene(s), 2 new, 0 removed, 164 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-models` | new 2 of 2 | axe `region` (moderate): 0 → 16 nodes |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 3935–4269 px, area 773×550 at 438,227 (32.8% of the shot), in `div.cmux-scroll in dialog "Settings"` |

**Text changes**

`settings-task-master-projects`:

```diff
- text: "Models per round Run a follow-up round on a different model from the claim. A task's own model or Model: line …
- combobox "Round models agent": Claude Code
- text: Suggestions round
- combobox "Suggestions round model": Default
- text: CI fix round
- combobox "CI fix round model": Default
- text: Merge conflict round
- combobox "Merge conflict round model": Default
- text: Rebase round
- combobox "Rebase round model": Default
- text: PR comment round
- combobox "PR comment round model": Default
… 2 more changed line(s)
```
