<img src="frontend/public/logo.svg" width="40" height="40" alt="Mullion logo" align="left" />

# Mullion

A self-hosted, tiled, persistent browser dashboard for host-run AI CLI
terminals (Claude Code, Codex, opencode, ...). Sessions run on the host under
`dtach`, so closing the browser tab never kills them — the dashboard is a thin
attach-client, not the process owner.

Backend: [Fastify](https://fastify.dev/) + TypeScript (ESM) +
SQLite/[Drizzle](https://orm.drizzle.team/), with security middleware and full
CI/CD. Frontend: React + [dockview](https://dockview.dev/) (tiled splits/tabs) and
[xterm.js](https://xtermjs.org/).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark-desktop.png" />
    <img src="docs/screenshots/dashboard-light-desktop.png" width="49%" alt="A live terminal session, with the project sidebar showing each session's state" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/kanban-dark-desktop.png" />
    <img src="docs/screenshots/kanban-light-desktop.png" width="49%" alt="Task Master's board, tracking tasks from backlog through review to done" />
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/github-pr-dark-desktop.png" />
    <img src="docs/screenshots/github-pr-light-desktop.png" width="49%" alt="A pull request in the GitHub sidebar: failing checks, review state and its Task Master task" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/git-panel-dark-desktop.png" />
    <img src="docs/screenshots/git-panel-light-desktop.png" width="49%" alt="The Git panel: changes, branches, prunable and merged branches, next to a terminal" />
  </picture>
</p>

## ✨ Features

- **Tiled.** A dockview-based split/tab layout turns the browser into mission
  control for however many terminals you're running at once — drag, split,
  and save named/grouped workspace layouts instead of juggling browser tabs.
- **Persistent.** Every session is a host PTY attached via `dtach`, running
  inside a transient `systemd --user` scope. Sessions survive redeploys,
  service restarts, and closed browser tabs — the dashboard reattaches to
  what's already running rather than owning the process.
- **Mission control.** One dashboard for every host-run AI CLI: a New session
  launcher (pick where, then an agent with its model and permission mode, or a
  shell or script; a sheet with an "Open existing" tab on touch) alongside the
  ⌘K command palette, official CLI logos, project discovery, a
  per-project dock (see [`docs/dock.md`](docs/dock.md)) with branch/worktree
  selection and optional live-sync preview worktrees, and session status
  signals (exited detection, activity/attention) so you always know what's
  running and what needs you.
- **Per-CLI default model.** Settings → Models sets a default model for each
  agent CLI independently. Claude Code, Codex, and agy each get one "Default
  model," added as a `--model` flag to new sessions and Task Master workers
  (a launcher command that already passes its own `--model` is left alone,
  and a task's own `Model:` directive overrides the default). opencode
  instead gets three roles — implementer, reviewer, and a small model for
  lightweight jobs like generating titles — covering Task Master's
  implementer/reviewer sessions and small-model jobs (a task's own
  `Reviewer-Model:`/`SmallModel:` directive overrides those). A fourth
  setting, **Delegate model**, names the cheaper model a Task Master worker
  is told to hand sizeable, independent parts to; it is shown only when it is
  cheaper than the model the worker runs, and empty means no delegation text.
- **Settings, reorganized.** Settings is grouped into Personal/Sessions &
  agents/Workspace/Connections/System sections, and several values that used
  to be env-var-only are now editable from the UI at runtime (GitHub polling
  intervals, host health-check interval, browser pool size/frame rate,
  logging) — each still shows the server's own configured default and marks
  itself when a change needs a server restart to take effect.
- **Push notifications (mobile/background).** Install Mullion as a home-screen
  PWA and enable the Push toggle in Settings to get attention alerts even
  when the tab is closed or the phone is asleep — in addition to the
  existing in-tab browser/sound notifications. Requires a secure (`https://`)
  origin. **On iOS Safari, notification permission can only be granted from
  the installed home-screen app, never from a regular browser tab** — install
  first, then enable the toggle from there.
- **Per-session mute / do-not-disturb.** Silence a single noisy session —
  its OS desktop notification, sound, and in-app unread badge — without
  turning off notifications globally. Toggle it from the session tab's
  overflow menu or the session row's `…` menu; the preference is saved in
  this browser and survives reload/reconnect (timeline history and the
  notification feed are kept). Web-push to other devices is unaffected.
- **Voice dictation.** Hold or tap the mic button in a terminal pane (or hold
  the desktop hotkey — Ctrl+Shift+Space by default, rebindable in Settings →
  Keyboard & input) to dictate into the CLI's prompt via your browser's speech
  engine — a card over the terminal shows what it heard so far, and the
  transcript is inserted for you to review when you stop, never sent
  automatically. Requires a secure (`https://`) origin, and only works in
  browsers that expose the Web Speech API (Chrome and Safari today; the mic
  button is hidden automatically in Firefox, which doesn't). In Chrome,
  recognition audio is sent to Google's servers for transcription — worth
  knowing if you're self-hosting Mullion specifically to keep everything on
  your own infrastructure. This is distinct from, and doesn't require, any
  dictation feature built into the CLI itself.
  **The CLIs' own dictation** (Claude Code's `/voice` and Google Antigravity's,
  F5) records on the Mullion host, which usually has no microphone. With the
  setting `terminal.voice.hostMicrophone` on (off by default; Settings →
  Keyboard & input → "Share microphone with CLIs"),
  new sessions on Linux hosts get an `arecord`/`pw-record` stand-in on `PATH`
  that records from the browser sharing its microphone with that session. It
  needs no packages, sound server or root; each CLI still needs its own login
  with voice dictation available (a Claude.ai account for Claude Code, a Google
  account for Antigravity). Other CLIs, and `rec`/`parec`, are not supported.
  To share, click "Share microphone" at the top right of the session's pane
  (shown on https or localhost only); the browser asks for permission then.
  Audio is sent only while the CLI records. Click again to stop; sharing also
  ends with the pane, the session or its connection, and is never restored. If
  the CLI tries to record while nothing is shared, the pane says so: share, then
  start the CLI's dictation again. Firefox needs version 148 or later.
  **Default hotkey collision:** Ctrl+Shift+Space is 1Password's factory
  Quick Access shortcut on Windows and Linux — if pressing it opens
  1Password instead of starting dictation, rebind either side (Settings →
  Keyboard & input → "Hotkey" here, or 1Password's own Settings → General →
  Shortcuts).
- **Resource monitoring.** Settings → Server shows CPU and memory;
  Settings → Storage shows per-path disk usage (home, Mullion's own
  data/sessions directories, every configured project root) sampled from the
  host, plus a Docker storage breakdown — measured in the background when the
  page opens (or you click "Refresh"), not continuously polled, so a huge
  temp folder never holds the page up — with two-click safe and aggressive
  cleanup. Safe removes dangling Docker images plus stopped containers,
  networks older than 7 days and build cache older than 24 hours, and this user's `/tmp`
  entries untouched for 7+ days; aggressive also removes all unused images
  and build cache, uses a 24h temp window, and clears the npm cache. Claude
  session scratch is removed per session, only once that session is no longer
  running. Optionally, aggressive cleanup also empties ticked `~/.cache`
  subtrees (Playwright, Hugging Face, pre-commit, pip, Go build) — opt-in per
  cache in the same panel.
  Docker volumes are never touched. Separately, dashboard-wide banners poll the
  same system stats every 60s in the background and surface warning/critical
  alerts for low disk space and (on Linux, using `MemAvailable`) low host memory
  (each dismissible for 24h at the warning level with its own preference) even
  if you never open Settings. During a memory alert, **Top sessions by memory**
  lists up to five local sessions by the memory charged to their Linux cgroups.
  Select a session to open it, or select **Stop** and then **Confirm** to end it.
- **Every width, touch included.** Two modes, Workspace (the terminal grid)
  and Tasks (the board), with a left rail and a docked right sidebar from
  700px; two halves side by side on an unfolded foldable; and on a phone a top
  bar with a session switcher (tap its title for a sheet listing every
  session, or swipe it to move to the next one) and a mode bar whose "⋯"
  opens the right sidebar's views full screen. A redesigned key bar
  gives touch typing a sticky Ctrl (tap/lock/off), Esc/Tab/⇧Tab/arrows,
  paste, a copy-view action, and an in-bar dictation mic, without the old
  row's tail keys running off-screen.
- **Live session status in notifications.** The notification panel's group
  headers now show each session's current status live (e.g. "Needs
  permission," "Plan ready," "Finished," "exited"), not just a static
  summary from when the event fired.
- **Multi-host.** Run sessions on more than one machine from a single
  dashboard — every other machine runs the same Mullion build, just started
  as an `agent` instead of the `primary`. See
  [`docs/multi-host.md`](docs/multi-host.md) for setup.
- **Browser previews.** Open a project's dev server — or any external URL —
  in a dockview panel next to your terminals, with working HMR, proxied
  same-origin so it isn't blocked as mixed content. Mullion also notices a
  dev server started by hand in a plain terminal and offers to wire it into
  the preview. See [`docs/browser-previews.md`](docs/browser-previews.md)
  for setup.
- **Browser automation & control.** Drive a project's Playwright-controlled
  Chromium browser programmatically via a REST API (navigate, click, fill,
  eval, snapshot, screenshot) or stream its interactive display over WebSockets.
  Import cookie profiles from Chrome/Firefox to start authenticated. See
  [`docs/browser-automation.md`](docs/browser-automation.md) for details.
- **Android device panel.** Run an Android emulator (or attach to a physical
  phone over adb) on the host and stream its screen into a native dockview
  panel next to your terminals — the Android analogue of the Controllable
  Browser above. A `mullion device` CLI/MCP surface lets an agent
  screenshot, tap, and read logcat to verify its own UI changes. Off by
  default (`DEVICE_ENABLED`) — needs real host provisioning (`/dev/kvm`, an
  Android SDK emulator + system image, `scrcpy-server`). See
  [`docs/device-panel.md`](docs/device-panel.md) for setup.
- **GitHub integration.** Connect a PAT or GitHub OAuth device flow once,
  and any project with a github.com `origin` gets a Dock status widget and
  panel for open issues/PRs and Actions/CI status — with optional webhook-
  driven real-time CI updates, plus an opt-in GitHub App for repo-scoped,
  short-lived installation tokens on Task Master's own writes (see
  [`docs/github-integration.md`](docs/github-integration.md)).
- **Task Master.** Turn a labeled GitHub issue — or a task created directly
  on the board — into an autonomously-worked, reviewed, and promoted pull
  request: an agent claims it into an isolated worktree, works it, and a
  human decides whether to approve or send it back, with a configurable
  concurrency cap, time budget, and pause switch. Ingest is poll-driven by
  default, with optional webhook-driven ingest for near-real-time pickup.
  See [`docs/tasks.md`](docs/tasks.md) for the full design.
- **Optional in-process auth.** A shared-token gate and/or native OIDC login
  (e.g. against Authentik) — either or both, off by default, composable
  with (not a replacement for) an external forwardAuth gateway. See
  [`docs/auth.md`](docs/auth.md) for setup.
- **SSH agent access from a session.** Point `MULLION_SSH_AUTH_SOCK` at a
  unix socket implementing the SSH agent protocol — e.g. one forwarded in
  from a laptop's 1Password/`ssh-agent` via OpenSSH's native `ssh -R` unix-
  socket forwarding — and every session gets a working `SSH_AUTH_SOCK`
  without a private key ever touching this host. See
  [`docs/ssh-agent.md`](docs/ssh-agent.md) for setup.
- **Persistent, queryable session history (opt-in).** Turn on
  Settings' event-persistence toggle to mirror notification events to a
  durable `session_events` table (with configurable retention), queryable
  via `GET /api/events`, the control socket's `events.query` op,
  `mullion history`, or the session timeline's own search — fleet-wide
  (cross-host) capture, not just the primary (see
  [`docs/socket-api.md`](docs/socket-api.md)/[`docs/cli.md`](docs/cli.md)).

## 📚 Documentation

See [`docs/README.md`](docs/README.md) for the full index: subsystem
deep-dives, the environment-variable reference, deployment, and the
`mullion` CLI / control socket / agent-hook surfaces. Contributing?
See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## 🚀 Quick Start

```bash
make install          # install dependencies
cp .env.example .env  # configure environment (optional; defaults work)
make dev              # start backend (tsx watch) + frontend (Vite, HMR) together
```

`make dev` proxies the frontend's `/api` and `/ws` to the backend for you.
To run the frontend on its own instead: `cd frontend && npm install && npm run dev`.

Backend API smoke test:

```bash
curl localhost:3000/health
curl localhost:3000/ready
curl -X POST localhost:3000/api/projects -H 'content-type: application/json' \
  -d '{"name":"my-project","cwd":"/home/me/projects/my-project","createDir":true}'
curl localhost:3000/api/projects
```

`cwd` must already exist unless `createDir: true` is set, in which case only
the final path component is created (the parent directory must already
exist).

## 📁 Structure

See [`docs/architecture.md`](docs/architecture.md) for the full
plugins/routes/services tour.

## 🔧 Configuration

All config is validated at startup by `@fastify/env`. See
[`docs/configuration.md`](docs/configuration.md) for every variable, its
default, and what it does — this file used to carry its own copy of that
table; it's the single source now.

## 🛠️ Commands

Backend (repo root):

- `make install` / `make install-hooks` — install dependencies / pre-commit +
  pre-push git hooks
- `make dev` — backend + frontend dev servers together, with reload
- `make test` / `make lint` / `make typecheck` — Vitest / ESLint / `tsc`,
  across **both** the backend and `frontend/` workspaces
- `make test-backend` — Vitest, backend only (the fast inner loop)
- `make test-coverage` — Vitest with coverage, backend only
- `make test-patch-coverage` — verify ≥75% patch test coverage on new/modified
  lines against `origin/main` (required before pushing — see
  [`AGENTS.md`](AGENTS.md))
- `make test-e2e` — opt-in socket API e2e suite (real Unix sockets, a real
  spawned `mullion` CLI process, a real Chromium); not part of `make test`,
  but **is** its own job in CI — see [`test/e2e/README.md`](test/e2e/README.md)
- `make format` / `make format-check` — Prettier, repo-wide (covers
  `frontend/` too)
- `make build` — production build to `dist/`
- `make clean` — remove `node_modules`, `dist`, and caches
- `make wt name=<slug>` — create a developer worktree under `.wt/` off the
  latest `origin/main`, running both `npm ci`s for you
  (see [`CONTRIBUTING.md`](CONTRIBUTING.md))
- `make check-scope-leaks` — scan for leaked `crs-session-*` systemd scopes
  (issue #1137); standalone, not part of `make test`/`make lint`
- `make help` — list every target (the `.DEFAULT_GOAL`)
- `npm run db:generate` — generate a migration from schema changes
- `npm run db:migrate` — apply migrations (also run automatically at startup)
- `npm run db:seed` — seed initial data

Frontend (`frontend/`):

- `npm run dev` — Vite dev server (proxies `/api`, `/ws` to the backend)
- `npm run build` — production build to `frontend/dist`
- `npm run lint` / `npm run typecheck` / `npm run test` / `npm run preview`

`mullion` CLI (see [`docs/cli.md`](docs/cli.md)):

- A versioned install links it at `~/.local/bin/mullion`
  (`deploy/install.sh`); from a source checkout, run it directly:
  `node src/cli/mullion.mjs <command>`.
- Session lifecycle, the full browser-automation surface, project/preview/
  dock management, event tailing, and notifications — all over the same
  local Unix control socket the frontend itself talks to
  ([`docs/socket-api.md`](docs/socket-api.md)), no HTTP base URL or bearer
  token required when run from inside a session.

## 🛡️ Security

- `@fastify/helmet` (security headers), `@fastify/rate-limit`, and
  `@fastify/cors` are wired into every app via `src/plugins/security.ts`.
- Optional AES-256-GCM encryption-at-rest via `DB_ENCRYPTION_KEY` (see the
  `users.notes` column for an example).
- CodeQL scanning and dependency review run in CI; `detect-secrets` runs
  pre-commit. Follows the
  [s3ntin3l8 Global Security Policy](https://github.com/s3ntin3l8/.github/blob/main/SECURITY.md).

## 🚢 Deploy

Mullion runs **natively on the host** under `systemd --user`, not in a
container — the app shells out to `systemd-run`/`systemctl` and `dtach` to
keep terminal sessions alive across redeploys, which a container lifecycle
can't guarantee. There is no Docker image; `deploy/install.sh` bootstraps a
fresh host into a versioned-release layout (fed by a CI-built release
tarball) with a `systemd --user` unit, and updates after that go through the
in-app Settings → Server "Update now" button. This is fully supported,
not a stopgap: `deploy/` also has a Traefik dynamic-config router and an
Authentik forwardAuth reference — see
[`deploy/README.md`](deploy/README.md) for the full layout and install
steps.

**Adding a host.** On macOS or Windows, install
[the Mullion desktop app](https://github.com/s3ntin3l8/mullion-helper/releases/latest)
([macOS DMG](https://github.com/s3ntin3l8/mullion-helper/releases/latest/download/mullion-arm64.dmg),
[Windows installer](https://github.com/s3ntin3l8/mullion-helper/releases/latest/download/mullion-setup-x64.exe), from desktop app v0.1.21 on;
not code-signed yet, so Gatekeeper/SmartScreen warn) and pair it from
Settings → Hosts → Add host. On Linux, a server or a headless machine, run the
scripted install that card prints:
[`mullion-install.sh`](https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.sh)
or, on Windows,
[`mullion-install.ps1`](https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.ps1).
Details: [`deploy/README.md`](deploy/README.md), "Adding a host".

## 📦 Releases

Automated via [Release Please](https://github.com/googleapis/release-please).
Use [Conventional Commits](https://www.conventionalcommits.org/) to trigger
version bumps.

## 🙏 Credits

The session launcher's CLI logos are sourced from
[homarr-labs/dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
(Apache-2.0) and [lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)
(MIT) — see
[`frontend/src/assets/cli-logos/ATTRIBUTION.md`](frontend/src/assets/cli-logos/ATTRIBUTION.md)
for full attribution and license texts.

## License

Copyright (C) 2026 Björn Hansen

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU Affero General Public License as published by the Free
Software Foundation, either version 3 of the License, or (at your option) any
later version (SPDX: `AGPL-3.0-or-later`). See [LICENSE](LICENSE).
