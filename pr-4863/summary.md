## Visual check

210 shots (98 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 208 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `settings-models` | changed 2 of 2 | desktop: 18985–19395 px, area 775×551 at 438,245 (32.9% of the shot), in `div.cmux-scroll in dialog "Settings"` |

**Text changes**

`settings-models`:

```diff
- text: Install-wide defaults for new sessions and Task Master workers. A task's
+ text: Defaults for new sessions and Task Master workers. A task's
- text: or
+ text: (both roles) or
- text: line overrides them, and
- code: "Model:"
- text: applies to both roles. A launcher that already passes
+ text: line wins, and so does a launcher that passes
- text: (or
- code: "-m"
- text: ", where the CLI has it) is left alone. These are model settings for local CLIs; when the review agent is Herme…
- code: "Model:"
… 37 more changed line(s)
```
