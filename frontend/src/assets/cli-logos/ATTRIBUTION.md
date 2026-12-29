# CLI logo attribution

The icons in this directory identify third-party CLI tools that this project can
launch as sessions (Claude Code, Codex, opencode, Gemini CLI, Antigravity, Pi Coding
Agent, MiniMax Code, Grok Build). They are used solely to identify those tools in the
session launcher UI and are not modified beyond format conversion, except
`pi-coding-agent-light.svg`, `grok-light.svg` and `grok-dark.svg` (see below).

## homarr-labs/dashboard-icons — Apache License 2.0

Files: `claude-ai.svg`, `opencode-light.svg`, `opencode-dark.svg`, `google-gemini.svg`,
`minimax.svg`, `pi-coding-agent-dark.svg`.

Source: https://github.com/homarr-labs/dashboard-icons

License: Apache License, Version 2.0 — full text in [`LICENSE-Apache-2.0`](./LICENSE-Apache-2.0).

```
Copyright (c) 2024 Bjorn Lammers, Meier Lukas, Thomas Camlong and Homarr Labs
```

`pi-coding-agent-light.svg` is a recolored derivative of the same source
(`pi-coding-agent.svg`, fill changed from white to `#171717`) — dashboard-icons only
publishes one (white-on-transparent) variant, which has poor contrast against this
app's light theme, so a dark-ink twin was made locally for the theme swap, the same
way opencode's native light/dark pair is used elsewhere in this directory.

## lobehub/lobe-icons (`@lobehub/icons-static-svg`) — MIT License

Files: `codex-color.svg`, `antigravity-color.svg`, `grok-light.svg`, `grok-dark.svg`.

Source: https://github.com/lobehub/lobe-icons

The two grok files are the source's `cursor.svg` (Cursor is now Grok Build and keeps the
cube mark) with its title changed and its `currentColor` fill set to `#171717` (light theme)
and `#ffffff` (dark theme): an `<img>` cannot inherit a color.

License: MIT License — full text in [`LICENSE-MIT`](./LICENSE-MIT).

```
Copyright (c) 2023 LobeHub
```

## Trademark notice

All product names, logos, and brand marks referenced here are trademarks of their
respective owners (Anthropic, OpenAI, the opencode project, Google, Google DeepMind,
MiniMax, xAI, earendil-works/the Pi Coding Agent project). Their use here is nominative — to
identify the actual CLI a launcher entry starts — and does not imply sponsorship or
endorsement of this project.
