# Documentation index

Start at the repo root [`README.md`](../README.md) for the pitch, quick
start, and feature list. Everything below is deep-dive material, grouped by
when you'd reach for it.

## Using Mullion

- [`sessions.md`](sessions.md) — starting a session: the New session
  launcher (where, agent, model, permission override, shells and scripts) and
  how it relates to the command palette.
- [`workspaces.md`](workspaces.md) — workspaces and groups: the rail's
  workspace picker, reordering by drag or keyboard, moving between groups.
- [`dock.md`](dock.md) — the Dock: a shared rail of per-project monitors
  (`dock.json`), Docker Compose service discovery, dev-server port
  auto-detection.
- [`git-panel.md`](git-panel.md) — branch and worktree management, opened
  from the sidebar's Source Control section or the command palette: delete a
  branch, remove a worktree, prune stale metadata.
- [`browser-previews.md`](browser-previews.md) — embed a project's dev
  server or an external URL in-dashboard, with working HMR.
- [`browser-automation.md`](browser-automation.md) — drive a project's
  Playwright-controlled Chromium programmatically or watch it live.
- [`device-panel.md`](device-panel.md) — run an Android emulator, attach a
  physical Android phone over adb, or boot an iOS Simulator (on macOS) and
  stream its screen into a dockview panel, plus the `mullion device` CLI/MCP
  surface for an agent to screenshot, tap, press buttons, and read logs to
  verify its own UI changes.
- [`devices.md`](devices.md) — Android secure-window capture and Google sign-in
  behaviour on emulators.
- [`github-integration.md`](github-integration.md) — connect a repo for
  issue/PR/CI status, webhook-driven real-time updates, and the optional
  GitHub App.
- [`tasks.md`](tasks.md) — Task Master: turn a labeled issue (or a
  dashboard-created task) into an autonomously-worked, reviewed, and
  promoted pull request.
- [`agent-context.md`](agent-context.md) — a project's own briefing,
  skill, and reviewer subagent: DB-authored with no repo write, or
  scaffolded into the repo itself as a real pull request; also covers the
  install-wide workflow-conventions text (issue #937) and its per-project
  opt-out toggle.
- [`multi-host.md`](multi-host.md) — run sessions on more than one machine
  from a single dashboard.

## Operating it

- [`configuration.md`](configuration.md) — every environment variable, in
  one place; the source every other doc's config section links to.
- [`auth.md`](auth.md) — the optional shared-token gate and native OIDC
  login, and how they compose with an external forwardAuth gateway.
- [`disk-cleanup.md`](disk-cleanup.md) — what Settings → Storage → Disk
  cleanup removes in its safe and aggressive tiers, and the guards on each.
- [`ssh-agent.md`](ssh-agent.md) — give a session access to an SSH agent
  that lives off-host (e.g. your laptop's 1Password agent), without a
  private key ever touching the Mullion host.
- [`../deploy/README.md`](../deploy/README.md) — native `systemd --user`
  install, updates, and the Traefik/Authentik reference config.

## Extending and automating

- [`cli.md`](cli.md) — the `mullion` CLI: session lifecycle, browser
  automation, event tailing, notifications — all over the control socket.
- [`socket-api.md`](socket-api.md) — the control socket's wire protocol,
  for anything talking to it directly instead of through the CLI.
- [`agent-hooks.md`](agent-hooks.md) — the per-session hook socket that
  lets a running agent talk back to Mullion, and how it's auto-injected
  per agent CLI.
- [`mcp-protocol.md`](mcp-protocol.md) — which MCP protocol revision
  Mullion's MCP server speaks, and the decision on 2026-07-28, SDK v2, tasks
  and skills over MCP.
- [`agent-guide.md`](agent-guide.md) — the agent-facing guide auto-injected
  into a session at `SessionStart`; read this if you're an agent CLI
  running inside a Mullion-managed session.
- [`tasks-internals.md`](tasks-internals.md) — Task Master's reconciler
  mechanics: the gates, auto-return, auto-approve, auto-rebase, rate-limit
  grace, GitHub sync, and review-agent internals behind [`tasks.md`](tasks.md)'s
  operator-facing model.

## Contributing

- [`ci-cd.md`](ci-cd.md) — the reusable-workflow callers, permissions rules,
  `ci-cd.yml` structure, test sharding, and required branch-protection
  checks. See [`../CONTRIBUTING.md`](../CONTRIBUTING.md) for the day-to-day
  contributor workflow (setup, the pre-push gate, PR title, worktrees).
- [`motion.md`](motion.md) — the motion tokens, the house spring, and the
  rules every animation in the dashboard follows (including: never animate a
  terminal's size).

## Background

- [`architecture.md`](architecture.md) — the plugins/routes/services tour:
  what lives where.
- [`roadmap.md`](roadmap.md) — phase-by-phase design history and
  architecture decisions. Mostly a historical record, not a forward-looking
  plan — see its own opening note.
- [`audit/`](audit/README.md) — audit reports, one per audit, in a shared
  six-part shape. Start with the index; the first is the frontend UI/UX audit
  ([`audit/2026-10-frontend-ui-ux.md`](audit/2026-10-frontend-ui-ux.md)).
