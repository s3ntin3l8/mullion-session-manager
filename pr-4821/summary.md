## Visual check

26 shots (13 scenes) compared: **4 changed** in 2 scene(s), 0 new, 0 removed, 22 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-models` | changed 2 of 2 | desktop: 2078–2085 px, area 750×113 at 452,501 (6.5% of the shot), in `div.settings-models-rounds-grid in dialog "Settings"` |
| `tasks-stats` | changed 2 of 2 | desktop: 18119–18690 px, area 848×189 at 296,711 (12.4% of the shot), in `list (ul.task-stats-groups) in region "Tokens by round type"` |

**Text changes**

`settings-models`:

```diff
- combobox "Claude Code Suggestions round model": Same as implementer
```

`tasks-stats`:

```diff
- term: Had a suggestions round
- definition:
- strong: 48%
- text: of 29 tasks. Counted over tasks with recorded usage.
```
