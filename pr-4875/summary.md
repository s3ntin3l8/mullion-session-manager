## Visual check

212 shots (99 scenes) compared: **2 changed** in 1 scene(s), 2 new, 0 removed, 208 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `tasks-feature-build-planned-phone` | new 2 of 2 | axe `region` (moderate): 0 → 1 nodes |
| `tasks-feature-build` | changed 2 of 2 | desktop: 9028–9434 px, area 672×692 at 64,175 (35.9% of the shot), in `div.kanban-column-body in region "Tasks"` |

**Text changes**

`tasks-feature-build`:

```diff
- 'link "Part of the feature build of #40"':
+ 'link "Waits for the feature build of #40"':
- 'button "Task actions: feat(billing): Usage-based billing"':
- img
- text: just now orbit-api pinned · this machine 0/3
+ text: just now orbit-api pinned · this machine 0/3 Planned feature build · 3 open sub-issues
+ button "Build as one feature"
```
