## Visual check

262 shots (108 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 260 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `project-allowed-hosts` | changed 2 of 2 | desktop: 8686–8791 px, area 480×620 at 480,194 (23% of the shot), in `group "Paths on other hosts" (div.create-modal-field)` |

**Text changes**

`project-allowed-hosts`:

```diff
- text: Pre-provision checkouts
- combobox "Pre-provision checkouts": None — clone on first use
- text: A git project is cloned onto a host the first time something is placed there. Pre-provision clones it ahead of …
+ text: A git project is cloned onto a host the first time something is placed there. Needs the host's projects roots.
- text: /tmp/mullion-demo-9AGJzR/projects/aurora-web
+ text: /tmp/mullion-demo-eaEc9u/projects/aurora-web
```
