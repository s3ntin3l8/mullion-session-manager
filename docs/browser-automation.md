# Browser Automation & Control

Mullion features an in-app controllable browser (Phase 3) that allows AI agents to inspect, navigate, and interact with web pages and dev servers. This de-risks development loops by enabling agents to verify their own work (e.g., loading a page, filling forms, asserting UI changes) directly inside a browser Mullion controls.

The browser pane is fully integrated into the tiled Dockview layout (`BrowserPane.tsx`) as a WebSocket-driven canvas client.

**Agent's browser or preview?** Mullion has two browsers that look alike. The **Agent's browser** described here is one session's server-side Chromium, the one its agent drives, streamed into the pane as a canvas. Open it from a session pane's menu ("Open browser") or from the command palette ("Open browser: agent's browser · <session>", offered while a terminal session is the active pane). On the phone and the rails layouts (below 1100px) the palette command opens the right sidebar's Browser view instead of a pane. Below 1100px the pane menu offers no browser item at all, `rails-full` included (#3370), so the pane menu and the palette agree on every band. The **Preview** ([browser-previews.md](browser-previews.md)) is an iframe embedding a project's dev server, a branch preview or any URL in your own browser; its palette entries read "Open browser: preview…", "Open browser: blank preview" and "Open browser: <label>". From 1100px the Agent's browser and the preview share one **Browser** pane: a switch in its toolbar flips between Preview and Agent's browser, and the pane's title says which ("Browser · Agent's browser: <session>"); see "One Browser pane, two modes" in [browser-previews.md](browser-previews.md). Flipping the switch to Agent's browser asks for the session's browser bindings first and never launches a browser on its own; only the pane menu, the palette or the pane's **Open browser** button attach (and so launch) one. A fresh Agent's browser starts on `about:blank`: the address bar shows its placeholder rather than that address, and Go on an empty address sends nothing.

---

## Architecture & Lifecycle

- **Pooled Playwright Instance:** Browsers are managed by `BrowserManager` (`src/services/browser-manager.ts`). Mullion runs **one Chromium browser instance per execution target** — see below — rather than per session.
- **On-Demand Launch:** Chromium launches headlessly on the host the first time a bound session is opened or an automation call is made. It is gated by `BROWSER_ENABLED=true` in `.env`.
- **SSRF & Security Guards:** Headless Chromium is launched with `--no-sandbox` (for container compatibility) but is strictly restricted by `src/routes/browser.ts` to navigate **only** to `http://` or `https://` schemes. Direct filesystem (`file://`) or internal (`chrome://`) navigation is blocked to prevent local data exfiltration.

---

## Execution targets

A browser belongs to an **execution target**: the project plus the **host** and **checkout** (the project directory or a sibling worktree) a session works in. The target comes from the same execution-context resolver the session git routes and previews use (`src/services/browser-target.ts`), so the browser panel (`/ws/browser/:sessionId`), the agent's automation (`POST /api/sessions/:id/browser`, `/find`, and the `use_browser` hook path) and the session's preview all point at the same place.

- **Reuse:** sessions sharing a target share one browser context (cookies, navigation, downloads). There is never a Chromium per coding session or per target.
- **One Chromium per machine:** the primary runs one Chromium process, and each agent host runs its own; every target on a machine is an isolated `BrowserContext` inside it. The process launches lazily when the first target opens, closes after the last target closes, and relaunches on the next request. `BROWSER_MAX_INSTANCES` (Settings → Browser, "max instances") bounds the number of **contexts** (open targets) per process; exceeding it reports `Browser pool exhausted`.
- **Crash recovery:** if the shared process dies, all of its targets are closed at once and the next request relaunches Chromium with a fresh context for that target. A pooled entry carries a `closed` flag and an `onClosed` hook that fire on a crash and on a deliberate close alike; the browser panel's socket uses it to send `{type:"exited"}` instead of waiting on frames that will not come. An automation call that was mid-flight sees Playwright's own "target closed" error. A single page that crashes (typically out of memory) or closes on its own, with the process still alive, closes only its target: storage state is saved, the pane gets `exited`, and the next request opens a new context and page with the saved cookies. The crashed page is not reloaded. An action that was running during a page crash reports that the page crashed and that the next action starts a new one.
- **Failed open:** if a step after the context was created fails (`newPage()`, cookie load), the context is closed again before the error is returned, so it neither lingers in the shared process nor counts against `BROWSER_MAX_INSTANCES`.
- **Close in flight:** a target being closed (saving storage state, finishing downloads) stays counted against the pool until the close finishes, and a `getOrLaunch` for the same target waits for it, then starts clean — it never wipes the downloads or reads the half-written storage file of the context that is still closing. The shared process is not shut down while any target is still closing.
- **Isolation:** a different checkout (worktree), endpoint or host gets its own context, with its own cookies, navigation history, downloads and persisted storage state, even when the path or the dev-server port is the same on both.
- **Endpoint in the key:** the pool key is project + checkout + preview endpoint (the host is the pool itself). Two previews served from one checkout get separate contexts.
- **When a session's endpoint is fixed (decided once, never changed):** the session's endpoint is decided when the session **first binds a browser**, not at spawn: the panel opens, or `use_browser` / `POST /api/sessions/:id/browser` drives it. The resolver (`browser-target.ts`) takes the slug of the preview row bound to the session (`previews.session_id`, in the project) at that moment and stores it in the binding (`session_browsers.target_endpoint`); every later resolve and the close at session end use the stored value, so a dev server accepted afterwards never re-points an open browser. A session with no preview then keeps the legacy value (`""`) and the legacy storage file. A branch preview is bound to the dock session running in its own worktree, so it resolves its own checkout and endpoint.
- **Remote sessions:** the spawn carries the legacy target only (no preview exists yet) and records a binding with an _unfixed_ endpoint (`target_endpoint` NULL), so the session end can still close the agent's browser. The first time the primary serves the session's browser it resolves the endpoint, writes it to the binding and sends it to the agent (`POST /internal/sessions/:id/browser-target`; the panel and automation proxy also name it in `?endpoint=`). If the agent already runs a context for the session (its own `use_browser` opened one with the spawn-time target) it keeps that one and the primary adopts the answer, so there is never a second context. An unreachable agent leaves the endpoint undecided until the next use.
- **Capability, older agents:** an agent advertises the `browser-endpoints` operation when it keys its browser by endpoint and accepts the target push. Against an agent without it (including one that predates the handshake) the primary sends the legacy value on every path (spawn, push, proxy query, close), so the panel and `use_browser` use the same key and one close is enough. (An agent that has `browserTarget` but not `endpoint` strips the property from the spawn body without error; the capability gate is what keeps the primary from keying differently.)
- **The legacy cookie jar is never orphaned silently:** the project's default checkout keeps `project-<id>.json`. The first endpoint of that checkout to load it claims it (`project-<id>.owner`), whether the empty legacy endpoint or a preview slug the session received after its dev server was accepted. Only when the user opens a _second_, different endpoint in the same checkout does that one get a hashed file of its own.
- **Agent-side persistence:** an agent keeps each session's target under `SESSIONS_DIR` (`browser-targets.json`). Its `savedAt` is refreshed whenever the session is seen alive (the primary's status poll, or the session using its browser; throttled to hourly), and an entry is pruned only when the PTY manager does not know the session and it has not been seen alive for 30 days, so a long-running session never loses its target to another spawn's prune.
- **`localhost` is the target host's:** a remote session's browser runs on its agent, so `http://localhost:5173` there is that machine's loopback.
- **Binding:** the target is fixed when a panel opens or automation first drives the session (`session_browsers.target_host_id` / `target_checkout_root`). Changing which session is focused, or later re-placing a session, never re-points an open panel or an existing binding.
- **No fallback:** a target that cannot be resolved (host unavailable, directory outside the project) is reported (400/503); a host whose Mullion predates per-target browsers (no `browser-targets` operation in its agent protocol) is reported as unsupported (501, with an update hint). Mullion never substitutes the project's host or checkout.
- **No project-only lookup:** the pool has no "the project's browser" — every caller names a target. An agent browser route called without one (an older primary sending only `?projectId=`) answers 400 "update the primary".
- **Legacy mapping:** the project's default checkout on its default host keeps the storage state it had before targets (`project-<id>.json`). Every other target gets its own `project-<id>-<hash>.json`, so state is never shared across unrelated checkouts. A binding row written before targets (NULL target columns) maps to that default target.
- **Re-validation:** a binding that still resolves is used as is, so a focus change never re-targets an open panel. A binding whose checkout directory was deleted (local) or whose host was removed from the registry is reported unavailable (400, `binding_unavailable`) instead of failing until the session ends; `DELETE /api/sessions/:id/browser` unbinds it (closing the target's browser if no other session uses it) and the next attach resolves the session's current host and checkout. The response carries `code: "binding_unavailable"`; the browser pane offers **Re-bind** / **Unbind**, and `mullion browser unbind` (control-socket op `browser.unbind`) is the CLI way. `mullion browser …` and `use_browser` print the reason, which names that way out. A remote host that is merely offline is not a reason to drop a binding: it reports unavailable while down and works again on its return.
- **Binding order:** a remote panel's binding is recorded only once the upstream WebSocket is open (an upstream that never opens is dropped after 15 s), so a failed upstream leaves none; a local one after the browser launched; a remote automation call (`POST /api/sessions/:id/browser`, `.../find`) after the agent took the call. A binding that cannot be recorded (for example the session row was deleted mid-launch) ends the attach window, closes the context when nothing else uses it and reports an error to the panel. An attach in flight counts as use of the target, so a session ending at that moment does not close the browser out from under the viewer that is attaching.
- **Cleanup:** when the last session bound to a target ends, that target's context is closed (storage state saved; the Chromium process exits with the last context) — on the primary for a local target, via `POST /internal/browser/close` on the owning agent for a remote one. Deleting or merging a project closes all of its targets. Removing a worktree (a session's worktree reclaim, task approval or abandonment, the claim rollback, the session reconciler, promote rollback and branch previews all go through `src/services/checkout-removal.ts`; the Source Control remove action calls `closeCheckoutBrowsers` directly) closes the browsers running in that checkout, drops the bindings pointing at it and deletes the targets' `project-<id>-<hash>.json` storage files and downloads (`POST /internal/browser/forget` on a remote host); the project default's `project-<id>.json` is kept. A preview endpoint that was not running when the worktree went away cannot be found (its file name is a one-way hash of the endpoint) and keeps its file.
- **Undelivered closes are retried:** a remote close the primary cannot deliver (host offline, agent without `browser-targets`, request error) is stored in `pending_browser_closes` and retried with backoff (1 min doubling to 15 min) by a periodic timer on the primary that runs whether or not the primary's own browser is enabled, including after a restart. A target a session has bound to again is dropped from the queue, as are rows for a host that was removed from the registry; a new close request for a target whose row already gave up re-arms it with a fresh age. After 24 hours the retry stops and the browser counts as leaked: `GET /api/hosts` reports `leakedBrowsers` per host and Settings → Hosts shows "N leaked browsers" until the host's Mullion restarts.
- **Imported cookie profiles** are project-scoped, not target-isolated: they are applied to every target of the project when its context opens, so an imported login is available in each of the project's worktrees and endpoints. The targets' own cookie jars still diverge afterwards.
- **Agent-host sessions:** an agent has no database, so the primary resolves the session's target once, when it launches the session, and sends it in the spawn body (the `browserTarget` launch option). The agent's hook-socket browser (`use_browser`) serves exactly that target, so it lands on the same pool entry as the panel and the same storage file (`project-<id>.json` for the default checkout), and it never derives one from the session's working directory. The primary also records the binding at that point, so ending the session closes the target through the normal cleanup. The agent also writes the target to `browser-targets.json` under its `SESSIONS_DIR` (like its machine identity) and reloads it, so a session that outlives an agent restart or redeploy (dtach keeps it alive) keeps `use_browser`; the entry is removed when the session is terminated, and an entry for a session the agent no longer knows expires after 30 days. A session whose primary sent none (an older primary) is refused with a message rather than guessed at. An agent that knows its own host id (an enrolled agent) also refuses a target that names another host, on every `/internal/.../browser` route. An agent with no enrolled identity (a legacy or manual deployment) has no id to compare against and accepts the name the primary gave it, deliberately: the request already passed the agent's token and only selects a context in that machine's own pool.
- **Reported URL:** a session's `browserUrl` (shown in the session list) is the page of the browser at the session's own target and nothing else; a session in another worktree never reports a different worktree's page, which can carry tokens or query secrets.

---

## 1. REST API for agent's browser control

Agents control the session's bound browser by sending requests to the following endpoints. They share the same authentication and network boundaries as the rest of the Mullion API.

### `POST /api/sessions/:id/browser`

Performs an automation action on the session's bound browser. Every response automatically includes the current page URL, page title, and accessibility tree snapshots so that agents do not need to issue separate "read" requests.

#### Request Body Schema

The request must include an `action` property:

- **`navigate`**: Go to a specific URL.
  ```json
  {
    "action": "navigate",
    "url": "http://localhost:5173",
    "wait_until": "networkidle"
  }
  ```
  `wait_until` options: `"load"`, `"domcontentloaded"`, `"networkidle"`, or `"commit"`.
- **`click`**: Click an element by selector or reference.
  ```json
  {
    "action": "click",
    "ref": "e1"
  }
  ```
- **`fill`**: Populate an input field.
  ```json
  {
    "action": "fill",
    "ref": "e2",
    "value": "my-text-input"
  }
  ```
- **`eval`**: Execute arbitrary JavaScript in page context (or a `frame`'s context — see below).
  ```json
  {
    "action": "eval",
    "script": "document.querySelector('h1').innerText"
  }
  ```
- **`screenshot`**: Capture a PNG screenshot (returned as a base64-encoded string).
  ```json
  {
    "action": "screenshot"
  }
  ```
- **`snapshot`**: Refresh the current accessibility tree.
- **`download`** (issue #381): Retrieve a file the previewed app triggers a
  browser download for. See [The `download` action](#the-download-action-issue-381)
  below.
- **`upload`**: Put files into a file input, or into the file picker an
  element opens. See [The `upload` action](#the-upload-action) below.

The full action set also includes `press`, `type`, `select`, `check`,
`uncheck`, `wait`, `dialog`, `hover`, `scroll`, `get`, `console`, and
`errors` (`src/routes/browser-automation.ts`) — keyboard/form input beyond
`fill`, waiting for a selector/condition, handling a native `alert`/
`confirm`/`prompt` dialog, and reading back the page's console/error buffers
without a separate `eval` round trip.

#### The `download` action (issue #381)

A download event fires during the **preceding** action (e.g. a `click` on a
"Download CSV" button), not during a later `download` action call — so
`page.waitForEvent("download")` called only when `download` itself runs
would frequently miss it. Mullion instead installs a `page.on("download",
...)` listener once, at browser-launch time
(`BrowserManager.getOrLaunch`, `src/services/browser-manager.ts`), and every
completed download is saved to a stable on-disk path (Playwright deletes a
download's own temp file once the browser context that produced it closes)
and buffered (capped at 50 entries — the oldest is evicted, deleting its
file, once the cap is exceeded).

```json
{
  "action": "download",
  "timeout_ms": 10000,
  "contents": true,
  "max_bytes": 65536,
  "clear": true
}
```

- `timeout_ms` (default `30000`, clamped to a max of `120000`): if a
  download is already buffered when this action runs, it returns
  immediately; otherwise it waits up to `timeout_ms` for one to arrive, then
  returns whatever's there (possibly empty).
- `contents` (default `false`): include the file's contents as base64.
- `max_bytes` (default **and hard cap** `1048576`, 1 MiB): an agent-supplied
  value above the cap is clamped down to it, never allowed to exceed it —
  the control socket (`src/plugins/control-socket.ts`) caps an NDJSON line
  at 2 MiB, and base64 inflates raw bytes by ~4/3, so 1 MiB raw stays safely
  under that line cap even with the rest of the JSON envelope added. Do not
  expect a larger cap: it would make `mullion browser download --contents`
  trip the socket's own oversized-line guard on exactly the large files it
  exists to help fetch.
- `clear` (default `false`): remove the entries returned in _this_ response
  from the server's buffer afterward (by identity, not a blunt clear — a
  download that completes concurrently between reading and clearing is not
  discarded). This does not delete the file on disk.
- `save` (default `false` here and in the CLI, `true` from the MCP
  `use_browser`/`browser_action` tools): copy each returned file into the
  session's temp dir, `<sessionsDir>/<id>.tmp/mullion-downloads/` (the
  session's `$TMPDIR`; `os.tmpdir()/mullion-downloads-<instance>-<id>` when
  the session has none, removed with the session), under its sanitised name
  with `-1`, `-2`, ... on a clash, and return it as `savedPath` with its
  `savedSha256`, plus `savedHost` (the host the copy is on). The
  copy outlives the 50-entry buffer and the target's own downloads dir (which
  is deleted when the target closes); it goes when the session does. The
  server picks the destination — a caller cannot name one, and a directory
  there that is a symlink or another user's is refused. Asking for the same
  buffered download again returns the same copy. A session's saved downloads
  and staged uploads together may hold at most 2 GiB; past that a save is
  refused. An entry that cannot be saved carries `saveError` instead of
  `savedPath`. The MCP tools retry a
  refused default save as a plain download (adding `saveSkipped`), and so
  does the CLI's `--out`; an explicit `save: true` / `--save` is not retried.

Response: `{ "downloads": [ { "filename", "path", "url", "size",
"timestamp", "contents"?, "truncated"?, "savedPath"?, "savedSha256"?, "saveError"? } ], "savedHost"? }`, newest first. `contents` is
present only when requested and the file is within `max_bytes`; otherwise,
if `contents` was requested, `truncated: true` is set instead (the base64
string itself is never partially truncated, nor is the field silently
omitted with no explanation).

**Multi-host caveat:** `path` names a file on whichever host actually ran
the browser — meaningless to a caller on a different host (see
`docs/multi-host.md`). `contents` (base64) is the actually-portable field,
exactly like `screenshot`'s own base64 response. The browser runs on the
session's own host, so for the session's agent `savedPath` is a local path.

#### The `upload` action

```json
{
  "action": "upload",
  "selector": "input[type=file]",
  "files": ["/path/to/worktree/fixtures/avatar.png"]
}
```

Sets the files of the `<input type=file>` at `ref`/`selector` (Playwright's
`setInputFiles`). When the target is not a file input — a button or label
that opens a picker — it is clicked and the picker that opens (within 15s) is
answered with the files. `frame` is allowed. The response adds
`uploaded`: the real paths that were set.

`files` are paths on the browser's host (the session's own host); no bytes
cross a socket. Each is checked in `src/services/browser-file-transfer.ts`
and the whole call is refused when one fails:

- 1 to 10 files, each an existing regular file of at most 100 MiB;
- its real path (symlinks and `..` resolved) must lie under one of the
  session's directories: the browser target's checkout, the session's launch
  cwd, its temp dir, or its saved-downloads dir. Anything else is refused
  with "copy it into your worktree or $TMPDIR first", so a page cannot talk
  the agent into uploading `~/.ssh`. The named path must already lie under a
  root as written, before symlinks are resolved, so a path outside every root
  is refused without touching the filesystem, even when it is a symlink that
  leads inside. The shell's live cwd is not a root (it
  comes from terminal output). A relative path resolves against the session's
  launch cwd (the CLI and the MCP tool resolve against their own cwd first).

The browser never gets the named paths. Each checked file is opened without
following a final symlink, must still be the same file (device and inode)
that its current real path names inside a root, and is copied from that open
file into a private per-call dir under the session's temp dir
(`mullion-uploads/`, kept for the session's lifetime because a page may read
the file only at form submit; they count toward the same 2 GiB). A file swapped for a symlink, or moved by
swapping a parent directory, between the check and the upload is refused.
On a remote host the target's checkout comes from the primary, so the agent
uses it as a root only when it matches the target the agent itself stored
for the session; otherwise uploads are limited to the session's cwd and
temp dir.

`upload` and a `download` with `save` need the browser to run where the
session runs. A stale binding (the session moved hosts since the browser was
bound) is refused with `code: "binding_unavailable"` and the way out
(`mullion browser unbind`); a remote host whose agent predates them (no
`browser-files` operation) is refused with a 501 asking for an update.

#### The `frame` field (issue #382)

Any of `click`, `fill`, `select`, `check`, `uncheck`, `hover`, `get`, `upload`, `wait`,
`scroll`, `snapshot`, `find` (its own endpoint, below), and `eval` may also
include a `frame` field: a CSS selector for an **iframe host element** (not
the frame's own body). When present, the action resolves and executes
against that iframe's own document instead of the top-level page:

```json
{
  "action": "click",
  "frame": "#payment-iframe",
  "selector": "#submit"
}
```

`press`/`type` also accept `frame`, but only when a `ref`/`selector` target
is also given — their no-target fallback (`page.keyboard.press`/`type`) is a
global key action with no frame-scoped analogue, and is rejected with a 400
if combined with `frame`.

`frame` is rejected with a 400 on `navigate`, `screenshot`, `dialog`,
`console`, `errors`, and `download` — these are page-or-manager-level by
nature (there's no per-frame navigation, screenshot, dialog queue,
console/error buffer, or download buffer).

**How it resolves:** `frame` is passed to
`page.locator(frameSelector).elementHandle()`, then `.contentFrame()`, to
get a real Playwright `Frame` object (not a `FrameLocator`, which has no
`.evaluate()` — needed for ref-tagging). If the selector matches more than
one element, Playwright's own "strict mode" error propagates as a 400
(ambiguous selectors are rejected, not silently resolved to the first
match).

**No ref collision, even with an identical ref string:** a frame's own
snapshot restarts its `e1, e2, ...` ref counter independently of the main
document's. `page.locator()` never descends into an iframe's separate
document tree, and every ref-resolving call is always scoped to whichever
root the caller explicitly named via `frame` — so `{"ref": "e3"}` (no
`frame`) and `{"frame": "#widget", "ref": "e3"}` can never resolve to each
other's elements, even though the ref string is identical.

**Response envelope:** when a `frame` field was given, the response's
trailing snapshot (see below) is taken of the **resolved frame**, not the
main page — that's the context with fresh refs the caller needs to keep
working — and the response includes `"frame": "<the selector>"` so it's
unambiguous which document the returned refs belong to. `url`/`title`
always describe the top-level page, regardless of `frame`.

**v1 limitation — no nested iframes:** `frame` takes exactly one selector,
resolved against the top-level document only. An iframe inside another
iframe is not reachable. This is a deliberate scope cut, not an oversight.

#### Response Format

```json
{
  "ok": true,
  "url": "http://localhost:5173/",
  "title": "My App Dashboard",
  "result": {},
  "snapshot": {
    "tree": "heading \"Welcome to My App\"\nbutton \"Click me\"",
    "elements": [
      {
        "ref": "e1",
        "role": "button",
        "name": "Click me",
        "tag": "button"
      }
    ]
  }
}
```

---

### `POST /api/sessions/:id/browser/find`

Locates specific elements in the active viewport using Playwright's locator engines. Matches are tagged with temporary reference handles (`ref`).

#### Request Body Schema

```json
{
  "by": "text" | "role" | "label" | "placeholder" | "testid",
  "value": "search string or role name",
  "name": "accessible name filter (only for by: role)",
  "limit": 10,
  "frame": "CSS selector for an iframe host element (optional — see the frame field above)"
}
```

#### Response Format

```json
{
  "ok": true,
  "matchCount": 1,
  "elements": [
    {
      "ref": "e1",
      "role": "button",
      "name": "Sign In",
      "tag": "button"
    }
  ]
}
```

---

## 2. Element Reference-Tagging (`data-mullion-ref`)

To bypass the need for agents to write fragile CSS/XPath selectors:

1. When a snapshot or find is requested, Mullion runs an in-page script to identify visible interactive elements.
2. These elements are tagged in the DOM with a custom attribute: `data-mullion-ref="e1"`, `data-mullion-ref="e2"`, etc.
3. Agents can target these elements in future `click` and `fill` actions by providing the `"ref"` key (e.g. `"ref": "e1"`).

> [!WARNING]
> References (`ref`) are short-lived. They are regenerated on every navigation, snapshot, or find call. Callers should resolve and use them within the same turn.

---

## 3. Cookie & Profile Import

To facilitate logging into corporate or personal staging environments, users can import cookies from their real browser profile (Chrome or Firefox) on the host, or upload a cookie export directly.

- **Storage & Retrieval:** Profile paths and metadata are saved in the `browser_cookies` table; the cookie values themselves are encrypted at rest via `app.encryption` (AES-256-GCM, when `DB_ENCRYPTION_KEY` is set — same convention as other encrypted-at-rest tables). Actual cookies are decrypted and loaded directly into the Playwright browser context when the project's browser launches (`BrowserManager.getOrLaunch`).
- **Re-import older profiles:** profiles imported before Mullion handled Chrome's cookie database version 24 (Chrome 130+) and Firefox's schema version 16 (Firefox 142+) hold wrong values. Delete and import them again.
- **Rejected cookies:** a cookie the browser refuses is skipped, and the number skipped is logged; the others still load.
- **Endpoints:**
  - **`GET /api/projects/:projectId/browser-cookies`**: List imported cookie profiles for a project. Returns metadata summaries only; decrypted cookie values are **never** returned.
  - **`POST /api/projects/:projectId/browser-cookies/import`**: Synchronously parse and import cookies from a browser profile _path_ on the host's filesystem. Local-host projects only — a remote-hosted project's profile path lives on the agent's disk, not this process's; use Upload instead.
    ```json
    {
      "browser": "chrome",
      "profilePath": "/home/user/.config/google-chrome/Default",
      "label": "My Dev Profile"
    }
    ```
  - **`POST /api/projects/:projectId/browser-cookies/upload`**: Import cookies from an uploaded file's own bytes instead of a host path — works for any project regardless of which host it runs on.
    ```json
    {
      "browser": "chrome",
      "fileBase64": "<base64-encoded cookie export>",
      "label": "My Dev Profile"
    }
    ```
  - **`DELETE /api/projects/:projectId/browser-cookies/:id`**: Remove an imported cookie profile.

---

## 4. WebSocket Streaming Endpoint

The frontend `BrowserPane` attaches to the browser's live display via a dedicated WebSocket pipeline:

```
GET /ws/browser/:sessionId
```

- **Binary Frame Streaming:** Playwright captures page screenshot frames (`page.screenshot()`) and streams them down to the client as raw JPEG binary blobs.
- **Backpressure Handling:** To prevent network flooding and buffering lag, Mullion monitors socket queue size (`BACKPRESSURE_MAX_BUFFERED_BYTES = 4MB`). If client rendering falls behind, newer frames are dropped rather than queued. Captures do not queue either: while a viewer's screenshot is still running, its timer ticks are skipped.
- **Event Proxying:** Mouse clicks, movements, scroll wheels, and key events are serialized in the frontend and sent up to the WebSocket server, which replays them using Playwright's `page.mouse` and `page.keyboard` input APIs.
- **macOS Cmd mapping (#1503):** the remote page is headless _Linux_
  Chromium, where Meta+A/Z/… are not editing shortcuts. When the client is
  macOS (`navigator.userAgentData.platform` / `navigator.platform`, see
  `frontend/src/browserKeyMap.ts`), `BrowserPane` maps Cmd chords itself — the
  server can't tell a Cmd key from a real Win/Meta key, so it does no mapping.
  The Cmd keydown/keyup is swallowed (never sent as `Meta` or `Control`), and
  each chord goes out as one atomic `{type: "key", action: "press"}`:
  Cmd+_key_ → `Control+<key>` (so Cmd+A/Z/Y, Cmd+Shift+Z, …), Cmd+Left/Right →
  `Home`/`End` (line navigation; Ctrl+Left/Right would jump a word on Linux),
  Cmd+Up/Down → `Control+Home`/`Control+End`, and Cmd+Backspace →
  `Control+Backspace` (an approximation: deletes the previous word, not to the
  line start). Shift is not included in the chord string — the client already
  forwarded the real Shift keydown, and naming it again would release it when
  the press completes. Cmd+V/C/X keep the clipboard handling below. Cmd+Alt
  chords are not mapped (forwarded as-is).
- **Clipboard sync:** Three additional message types cover paste/copy/cut,
  gated behind an explicit user gesture inside the pane rather than any
  generic clipboard mirroring:
  - `{type: "clipboard", text}` (client → server): a host paste
    (Ctrl/Cmd+V), captured by the client's own `paste` DOM event, not by
    forwarding the raw keystroke — the server calls `page.keyboard.insertText()`.
    Text is capped at the same byte limit the device clipboard feature uses
    (`docs/device-panel.md`) to bound the payload.
  - `{type: "copy"}` / `{type: "cut"}` (client → server): sent only from the
    client's own keydown handler on an explicit Ctrl/Cmd+C or +X inside the
    pane. The server reads the page's current selection via `frame.evaluate()`
    _before_ pressing the real key (a cut destroys the selection), replies
    with `{type: "clipboard", text}` if non-empty, then presses
    `Control+c`/`Control+x` so the page's own copy/cut handlers (and, for
    cut, the deletion) still run. The press is modifier-aware (#1491): the
    server tracks, per page, which of Control/Meta/Alt/Shift the client's
    forwarded key down/up stream says are held. If Control is held it
    presses the bare `c`/`x` instead of the chord, so Control stays down in
    Playwright (a chord press would release it, and a follow-up Ctrl+A would
    type a literal). If Meta (Cmd) is held it lifts Meta, presses
    `Control+c`/`Control+x`, then re-presses Meta. A `press` message naming a
    modifier (e.g. `Control+a`) clears it from the tracked state. A macOS
    client never forwards Meta at all (see "macOS Cmd mapping" above), so the
    Meta branch only matters for a real Win/Meta key on another platform.
  - `{type: "clipboard", text}` (server → client): the reply to the above,
    written to the host clipboard by the client only while the tab has
    focus.
  - **Iframes:** the selection is read in the frame that holds the focus,
    same-origin or cross-origin, nested ones included. Finding the frame and
    reading it are time-limited; when the limit is hit there is no clipboard
    reply, but the key is still pressed.
  - **By design, not a gap:** a page's own clipboard writes (e.g. its own
    `navigator.clipboard.writeText()` call, or an in-page "Copy" button) are
    never synced to the host — only an explicit Ctrl/Cmd+C/+X gesture inside
    the pane triggers a copy/cut read. See
    [issue #1478](https://github.com/s3ntin3l8/mullion-session-manager/issues/1478).

---

## 5. Configuration and stream settings

`BROWSER_ENABLED` (default off) gates the whole feature. Settings → Browser
adds two UI-configurable runtime knobs, each falling back to a server-side
env default:

- **Browser pool size** (`BROWSER_MAX_INSTANCES`, clamped 1–32) — most
  browsers running at once, one per project. Marked restart-required: takes
  effect after the server next restarts.
- **Stream frame rate** (`BROWSER_FRAMERATE`) — frames per second for the
  live display above. No restart needed, but only applies to a newly opened
  pane for a project on this (the primary's own) machine, not one already
  streaming and not a remote-hosted project's pane.

See [`configuration.md`](configuration.md) for the full env var reference.

## 6. CLI and MCP

The same actions are reachable outside the dashboard: `mullion browser
<action>` (over the control socket, like the rest of the CLI) and the
`use_browser`/`browser_action` MCP tools (over the per-session hook socket,
`src/mcp/client.mjs` — the same channel the agent hooks in
[`agent-hooks.md`](agent-hooks.md) speak, not the control socket) both mirror
this action set. See [`cli.md`](cli.md)'s `browser` command section for the
full action list.
