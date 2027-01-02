## Visual check

234 shots (106 scenes) compared: **8 changed** in 4 scene(s), 2 new, 0 removed, 224 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-task-master-projects` | changed 2 of 2 | desktop: 7298–8268 px, area 773×486 at 438,274 (29% of the shot), in `div.cmux-scroll in dialog "Settings"` |
| `settings-task-master` | changed 2 of 2 | desktop: 15803–15946 px, area 777×579 at 438,227 (34.7% of the shot), in `div.cmux-scroll in dialog "Settings"` |
| `tasks-provider-fallback` | new 2 of 2 | axe `region` (moderate): 0 → 3 nodes |
| `tasks-reviewer-limited` | changed 2 of 2 | desktop: 802–861 px, area 832×637 at 19,70 (40.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (2 nodes) |
| `tasks-setup-failed` | changed 2 of 2 | desktop: 802–861 px, area 832×637 at 19,70 (40.9% of the shot), in `div.task-board-lanes in region "Tasks"`<br>axe `color-contrast` fixed (2 nodes) |

**Text changes**

`settings-task-master-projects`:

```diff
- text: Pause auto-claim Stop claiming new ready tasks. Tasks already running are unaffected, tasks parked on a provide…
+ text: Pause auto-claim Stop claiming new ready tasks. Tasks already running are unaffected, tasks parked on a provide…
- text: "Longest rate-limit park When a rate-limited agent's quota resets within this many hours, the task waits and re…
+ text: "Longest rate-limit park When a rate-limited agent's quota resets within this many hours, the task waits and re…
- text: Default agent Agent used for a task when neither the task nor its project names one.
- combobox "Default agent": Claude Code
+ text: Providers The agents Task Master workers run on, in order. A task uses the first one unless its own card, issue…
+ list:
+ listitem:
+ text: Claude CodeDefault
+ button "Move Claude Code up" [disabled]:
+ img
… 7 more changed line(s)
```

`settings-task-master`:

```diff
- text: Pause auto-claim Stop claiming new ready tasks. Tasks already running are unaffected, tasks parked on a provide…
+ text: Pause auto-claim Stop claiming new ready tasks. Tasks already running are unaffected, tasks parked on a provide…
- text: "Longest rate-limit park When a rate-limited agent's quota resets within this many hours, the task waits and re…
+ text: "Longest rate-limit park When a rate-limited agent's quota resets within this many hours, the task waits and re…
- text: Default agent Agent used for a task when neither the task nor its project names one.
- combobox "Default agent": Claude Code
+ text: Providers The agents Task Master workers run on, in order. A task uses the first one unless its own card, issue…
+ list:
+ listitem:
+ text: Claude CodeDefault
+ button "Move Claude Code up" [disabled]:
+ img
… 7 more changed line(s)
```

`tasks-reviewer-limited`:

```diff
- text: "feat(export): Stream large order exports orbit-api pinned · this machine Archived Reviewing 6"
+ text: "feat(export): Stream large order exports orbit-api pinned · this machine Archived Codex, because Claude is out…
```

`tasks-setup-failed`:

```diff
- text: "feat(export): Stream large order exports orbit-api pinned · this machine Archived Reviewing 6"
+ text: "feat(export): Stream large order exports orbit-api pinned · this machine Archived Codex, because Claude is out…
```
