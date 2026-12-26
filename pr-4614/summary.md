## Visual check

198 shots (92 scenes) compared: **2 changed** in 1 scene(s), 2 new, 0 removed, 194 identical.

> **Health gate: 4 shot(s) with new findings** (0 new console error(s), 4 new or increased serious/critical axe rule(s)): `tasks-reviewer-limited.desktop.dark.png`, `tasks-reviewer-limited.desktop.light.png`, `tasks-setup-failed.desktop.dark.png`, `tasks-setup-failed.desktop.light.png`. `--fail-on-health` fails on these.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-reviewer-limited` | new 2 of 2 | axe `color-contrast` (serious): 0 → 2 nodes<br>axe `region` (moderate): 0 → 3 nodes |
| `tasks-setup-failed` | changed 2 of 2 | desktop: 4880–5468 px, area 915×787 at 19,70 (55.6% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` (serious): 0 → 2 nodes |

**Text changes**

`tasks-setup-failed`:

```diff
+ status: Codex at its usage limit, review resumes 02:42 PM
+ button "review · exited"
```
