## Visual check

194 shots (90 scenes) compared: **8 changed** in 4 scene(s), 0 new, 0 removed, 186 identical.

| Scene | Result | Where and what |
| --- | --- | --- |
| `git-diff-comment` | changed 2 of 2 | desktop: 24385–37933 px, area 315×831 at 1065,69 (20.2% of the shot), in `complementary "Git sidebar" (aside.right-sidebar-panel)` |
| `git-diff` | changed 2 of 2 | desktop: 20896–33605 px, area 315×831 at 1065,69 (20.2% of the shot), in `complementary "Git sidebar" (aside.right-sidebar-panel)` |
| `git-panel` | changed 2 of 2 | desktop: 26924–34846 px, area 315×830 at 1065,70 (20.2% of the shot), in `complementary "Git sidebar" (aside.right-sidebar-panel)` |
| `phone-sidebar-view` | changed 2 of 2 | phone: 16692–26034 px, area 366×648 at 12,135 (72.1% of the shot), in `div.sb-sec-body in dialog "Git view"` |

**Text changes**

`git-diff-comment`:

```diff
- text: Source Control main · 3 changed Local · Project default · main
+ text: Source Control main · 3 changed
```

`git-diff`:

```diff
- text: Source Control main · 3 changed Local · Project default · main
+ text: Source Control main · 3 changed
```

`git-panel`:

```diff
- text: Source Control main · 3 changed Local · Project default · main
- group "Pull other host checkouts":
- button "Pull on mac-mini"
+ text: Source Control main · 3 changed
+ combobox "Checkout": Local · main · 3 changed
```

`phone-sidebar-view`:

```diff
- text: main · 3 changed Local · Project default · main
+ text: main · 3 changed
```
