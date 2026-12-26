## Visual check

142 shots (66 scenes) compared: **2 changed** in 1 scene(s), 0 new, 0 removed, 140 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `terminal-copy-phone` | changed 2 of 2 | phone: 2630–2694 px, area 181×386 at 12,190 (21.2% of the shot), in `textbox "Terminal text" (textarea.copy-mode-text)` |

**Text changes**

`terminal-copy-phone`:

```diff
- text: Scrollback
+ text: Current screen
- textbox "Terminal text"
+ textbox "Terminal text":
+ /placeholder: Nothing to copy yet.
+ text: Claude Code v2.1.0 > fix the flaky login test Looking at the test file. Read auth.test.ts Found it — a race on …
```
