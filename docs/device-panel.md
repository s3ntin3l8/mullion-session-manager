# Device panel

Mullion can run an Android emulator, attach to a physical Android phone over
adb, or boot an iOS Simulator (on macOS) and stream its screen into a native
dockview panel alongside your terminals — the mobile analogue of the
[Controllable Browser](browser-automation.md). It also exposes a one-shot
`mullion device` CLI/MCP surface so an agent can screenshot, tap, press
buttons, and read logs to verify its own UI changes, the same way it already
can for the web via `mullion browser`.

Gated by `DEVICE_ENABLED=true` (default off) — this needs real host
provisioning most deployments won't have: `/dev/kvm` passthrough, an
installed Android SDK emulator + system image, and the `scrcpy-server`
binary (its path configured via `DEVICE_SCRCPY_SERVER_PATH`; when that is
empty Mullion downloads the pinned release on first use — see
[`configuration.md`](configuration.md)). See the
`ansible-playbooks` repo's `lxc-kvm`/`android-sdk` roles. `DEVICE_ADB_SERVER_PORT`
(default `5037`, adb's own universal default) is the TCP port the local adb
server listens on — only worth changing if something else on the host
already holds `5037`. At boot Mullion runs `adb start-server` on that port
(via `ANDROID_ADB_SERVER_PORT`) and logs the outcome: `adb server started`,
or a warning with adb's stderr. A refused connection later reads "adb server
is not running on 127.0.0.1:<port>" so the expected port is visible.

**Linux and macOS** (issues
[#1720](https://github.com/s3ntin3l8/mullion-session-manager/issues/1720),
[#1854](https://github.com/s3ntin3l8/mullion-session-manager/issues/1854), and
[#1943](https://github.com/s3ntin3l8/mullion-session-manager/issues/1943),
roadmap 8.6). What the panel can do is a capability per platform _and_ device
kind (`DEVICE_PLATFORM_CAPABILITIES` in `src/services/device-manager.ts`):

| Platform | Physical (adb wireless) | Emulator | iOS Simulator |
| -------- | ----------------------- | -------- | ------------- |
| Linux    | yes                     | yes      | no            |
| macOS    | yes                     | yes      | yes           |
| Windows  | no                      | no       | no            |

A **physical** device needs no scope at all — Mullion talks to the adb server
over TCP and pushes the scrcpy server jar, so it only needs `adb` on the host.
An **iOS Simulator** is supervised by CoreSimulator itself, so it has no
`ScopeBackend` either (its runtime gate is `iosSimulatorAvailable()` in
`src/services/device-kinds.ts` — see [iOS Simulator](#ios-simulator) below).
An **emulator** runs in a _device scope_, supplied per platform behind the
`ScopeBackend` seam (`getDeviceScopeBackend`, `src/services/scope/`):

- **Linux** — a `systemd --user` scope: `systemd-run` starts the emulator,
  `systemctl` reads its liveness and tears it down; the scope's `Description`
  carries the marker-file path that identifies it as this instance's own.
- **macOS** — a detached, launchd-reparented process: Node spawns the emulator
  with `detached: true` (its own process group, adopted by launchd when Mullion
  exits, so it survives a restart the way a dtach master does) and records
  **`{pid, lstart}`** — the pid and its start time, read under `TZ=UTC
LC_ALL=C` — as JSON in the device's marker file (`<sessionsDir>/<id>.device`).
  A later Mullion trusts that pid only while the start time still matches and
  the command is an emulator binary (`emulator` or `qemu-system-*`; the
  launcher `exec`s into qemu in the same pid, so only the latter is normally
  seen). Teardown signals the process group (`SIGTERM`, then `SIGKILL` after
  10 s) and only ever for an identity it has just re-confirmed.

Both backends share one trust rule: a scope whose ownership can't be confirmed
is **"unknown"** — never "dead" (which would make the manager mark a live
device exited and tear it down) and never "not ours". `getOrCreate()` reports
an unknown scope as an error rather than spawning a second emulator over a
possibly-live one. On macOS "unknown" covers an unreadable `ps`, an unreadable
marker, a marker with no recorded launch _yet_ (empty and younger than 60 s — a
launch in flight), and a pid whose start time changed but is still an emulator.
"Dead" is an absent marker, a pid gone from the process table, a pid now running
some other program, or an **empty marker older than 60 s**: no pid was ever
recorded, which is what a Mullion that died mid-launch leaves behind, and
reading it as "dead" lets the next launch reclaim the id instead of wedging it.

On a platform without a capability, the routes that **add, start or change**
such a device answer **400** with the platform named ("Emulator devices are not
supported on `<platform>` …") rather than a raw spawn error. `GET
/api/server-info` reports the kinds a host can run as `features.deviceKinds`
and the platforms as `features.devicePlatforms` (`android`, plus `ios` when the
iOS Simulator is available: macOS, `DEVICE_IOS_ENABLED`, the `xcode` host
capability and an executable `DEVICE_IDB_COMPANION_PATH`; empty when the panel
is off),
and the Settings → Devices page hides the emulator controls when `"emulator"` is
not listed. The `/api/devices` reads and the teardown routes (`POST
/api/devices/:id/stop`, `DELETE /api/devices/:id`) stay open on purpose — an
operator must be able to stop a device even where the panel cannot create one.

### An installed Android SDK (macOS with Android Studio)

A Mac with Android Studio needs **no `DEVICE_*` Android lines** — just
`DEVICE_ENABLED=true`. With `DEVICE_ADB_PATH` empty and
`DEVICE_ANDROID_AUTODETECT` on (the default), Mullion looks at boot for an
installed SDK, in this order: `$ANDROID_HOME`, `$ANDROID_SDK_ROOT`,
`~/Library/Android/sdk` (where Android Studio installs it on macOS) and
`~/Android/Sdk` (Linux). The first one with an executable
`platform-tools/adb` wins, and every **empty** path that exists in it is filled
in: `DEVICE_ADB_PATH`, `DEVICE_EMULATOR_PATH` (`emulator/emulator`),
`DEVICE_AVDMANAGER_PATH` and `DEVICE_SDKMANAGER_PATH`
(`cmdline-tools/latest/bin/`) and `DEVICE_ANDROID_SDK_ROOT`. A value you set
always wins — and an explicit `DEVICE_ANDROID_SDK_ROOT` is then the only SDK
looked at, so the tools never come from a second SDK. The first candidate with
an adb wins even when a later one is more complete (an `ANDROID_HOME` holding
only platform-tools fills adb alone). The log says what was filled
(`android sdk detected at <root>`). No SDK found leaves the host as it was:
iOS-only, below. Detection is skipped on Windows. Creating an AVD or installing
a system image needs the SDK's command-line tools (Android Studio → SDK
Manager → "Android SDK Command-line Tools"); without them those routes report
so and existing AVDs still run.

The `scrcpy-server` binary is not part of the SDK. With
`DEVICE_SCRCPY_SERVER_PATH` empty, the first Android stream start downloads
scrcpy v3.3.3's `scrcpy-server-v3.3.3` release asset from GitHub — the
protocol version `@yume-chan/adb-scrcpy` speaks — into
`<SESSIONS_DIR>/scrcpy-server`. It is pinned by a sha256 in the code (a
mismatch is refused), written atomically and reused afterwards; concurrent
starts share one download, and nothing is fetched at boot, so an offline boot
is not blocked. A failed download is that device's start error, naming
`DEVICE_SCRCPY_SERVER_PATH` as the manual fix.

### iOS-only hosts (no Android SDK)

An empty `DEVICE_ADB_PATH` that SDK detection (above) could not fill means
"Android is not configured" (#3436). Mullion
then starts no adb server, `features.deviceKinds` omits `physical` and
`emulator`, `features.devicePlatforms` lists only `ios` (when the iOS Simulator
is available) and any Android create/start answers "Android devices are not
configured", naming where detection looked and `DEVICE_ADB_PATH`. A Mac with Xcode and no Android SDK can
therefore enable just the simulator with `DEVICE_ENABLED=true`,
`DEVICE_IOS_ENABLED=true` and `DEVICE_IDB_COMPANION_PATH`. A failing
`adb start-server` (bad path, missing binary) is logged and never stops the
backend; the first real Android operation reports it.

### Why a host offers no Android devices

A host that cannot pair a phone or run an emulator says why.
`GET /internal/devices/kinds` (agent) and each entry of `GET /api/devices/hosts`
(primary, which passes an agent's answer through) carry optional
`unavailable.android` (no Android device at all) or `unavailable.androidEmulator`
(phones pair, emulators cannot run), each naming the setting that fixes it, plus
`unavailable.androidShort`, a few words for a host picker. One function builds
them (`androidUnavailableReason()` in `src/services/device-kinds.ts`); the first
condition that holds wins:

| Reason shown                                                                          | Picker says              | Fix                                                                                                              |
| ------------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Android devices are not supported on Windows hosts yet.                               | not supported on Windows | None yet: the platform has no Android capability (`DEVICE_PLATFORM_CAPABILITIES`). Sent even with the panel off. |
| Device panel is disabled — set DEVICE_ENABLED=true.                                   | device panel off         | Set `DEVICE_ENABLED=true` and restart.                                                                           |
| Android devices are not configured (set DEVICE_ADB_PATH).                             | Android not set up       | Set `DEVICE_ADB_PATH` to the SDK's `platform-tools/adb` and restart.                                             |
| Android emulators are not configured — set DEVICE_EMULATOR_PATH … (`androidEmulator`) | cannot run emulators     | Set `DEVICE_EMULATOR_PATH` to the SDK's `emulator/emulator` and restart. Phones still pair.                      |

A platform that supports phones but not emulators would send its own
`androidEmulator` line ("Emulator devices are not supported on …"); none does
today. The demo instance sends no Android reason.

The Android SDK paths (`DEVICE_ADB_PATH`, `DEVICE_EMULATOR_PATH` and, to make
AVDs, `DEVICE_AVDMANAGER_PATH`/`DEVICE_SDKMANAGER_PATH`) must currently be set by
hand in an agent host's `.env`. Nothing finds an installed SDK on its own.

Where it shows: the pairing flow's Host picker labels a host that cannot pair
(`macbook — Android not set up`) and, when the host in use or the only host
cannot pair, shows the full reason under the picker. The emulator form
(Settings → Devices and the sidebar's) lists every host, disables those that
cannot run an emulator, and shows the reason the same way. When no host can pair
or run an emulator, the sidebar's ＋ **Add a device** entry is disabled with the
reason as its tooltip, and the empty state says it once under its buttons. An
agent that predates the field sends no reason, and the pickers fall back to
`cannot pair devices` / `cannot run emulators`
(`frontend/src/deviceHostSupport.ts`).

### iOS Simulator

The iOS Simulator driver (`src/services/device-drivers/ios-simulator.ts`, with its
screenshot in `ios-screenshot.ts` and the `xcrun simctl` runner in `simctl.ts`,
[#1943](https://github.com/s3ntin3l8/mullion-session-manager/issues/1943)) runs
on macOS hosts when all of the following hold (`iosSimulatorAvailable()` in
`src/services/device-kinds.ts`):

- **macOS host** (`process.platform === "darwin"`), with `DEVICE_ENABLED=true`
  so the device panel itself is active.
- **`DEVICE_IOS_ENABLED=true`** (default `false`).
- **`xcode` host capability** (`src/services/host-capabilities.ts`): full
  Xcode selected (`xcrun --find simctl`), first-launch setup complete
  (`xcodebuild -checkFirstLaunchStatus`), and at least one iOS simulator
  runtime available (`xcrun simctl list runtimes available -j`). iOS Simulator
  is **not** a separate placement capability — it reuses `xcode` and is
  reported via `features.devicePlatforms` (`"ios"`) and
  `GET /internal/devices/kinds`'s `platforms` list.
- **`DEVICE_IDB_COMPANION_PATH`** (empty by default, no `PATH` fallback)
  pointing to an executable `idb_companion` binary (see
  [`deploy/README.md`](../deploy/README.md#preparing-a-mac-to-build-mobile-tasks)
  for `brew install facebook/fb/idb-companion`).

**Why a Mac offers no iOS Simulator (#3510).** When a macOS host cannot run the
simulator, `GET /internal/devices/kinds` (agent) and each entry of `GET
/api/devices/hosts` (primary, which passes an agent's answer through) carry an
optional `unavailable: { ios: "<reason>" }`, and Settings → Devices shows it
under the iOS Simulator section as `Mac (<host name>): <reason>`, even when no
host can run iOS (the section is otherwise hidden). The reason is the first
condition that fails, checked in this order (`localDeviceSupport()` in
`src/services/device-kinds.ts`):

| Reason shown                                                             | Fix                                                                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Device panel is disabled — set DEVICE_ENABLED=true.                      | Set `DEVICE_ENABLED=true` (default `false`) and restart.                               |
| iOS Simulator is off — set DEVICE_IOS_ENABLED=true.                      | Set `DEVICE_IOS_ENABLED=true` (default `false`) and restart.                           |
| Xcode is not ready — install it, select it with xcode-select, …          | Install full Xcode, `xcode-select -s` it, finish its first launch, add an iOS runtime. |
| idb_companion is not configured — set DEVICE_IDB_COMPANION_PATH …        | Set `DEVICE_IDB_COMPANION_PATH` to the `idb_companion` binary (no `PATH` fallback).    |
| idb_companion at DEVICE_IDB_COMPANION_PATH is missing or not executable. | Point it at an existing file and `chmod +x` it.                                        |

A host that is not macOS sends no reason (iOS is not a thing there, whatever its
panel setting), nor does the demo instance or an agent that predates the field;
the `platforms` list is unchanged either way.

**How it works (`simctl` + `idb_companion`).** `xcrun simctl` handles simulator
lifecycle (`boot`, `bootstatus -b`, `shutdown` — `stop()` shuts the simulator
down only if this Mullion process booted it, and never deletes or erases it; a
server shutdown or restart leaves it running and only stops the `idb_companion`
process and its streams, while a physical iPhone's `xcodebuild` and syslog
processes are stopped),
screenshots (`simctl io <udid> screenshot --type=png <file>`, see below), logs
(`simctl spawn <udid> log show --last 5m --style compact`), and clipboard
(`pbcopy`/`pbpaste`, over stdin/stdout).
`openurl` runs `simctl openurl <udid> <url>`: `mullion device openurl <id> <url>`,
the `use_device` MCP tool's `openurl` action, or an "Open … on <device>" row in the
Dock's Preview menu. Only http(s) URLs are accepted (`simctl openurl` would otherwise
launch any registered URL scheme). It is manual: nothing opens on dev-server start.
On Android the same verb runs `am start -a android.intent.action.VIEW -d <url>`
(see "Opening a URL on Android" below).

**iOS screenshots go through a temp file (#3517).** `screenshot()`
(`simctlScreenshot` in `src/services/device-drivers/ios-screenshot.ts`) makes a fresh
directory under `os.tmpdir()` with `mkdtemp` (mode 0700), has `simctl` write
`screenshot.png` there, checks its size against the 64 MiB cap before reading it,
checks the PNG signature and header, and removes the directory in a `finally`,
whatever happened. It never passes `-` for stdout: Xcode 27's `simctl` (seen on
27.2, 27B52, with an iOS 27.0 simulator) takes `-` as a filename, writes a file
literally named `-` into its working directory, prints `Wrote screenshot to:
<cwd>/-` on stderr and nothing on stdout, so every screenshot failed with
`screencap did not return a PNG` and left a stray `-` behind. When no PNG comes
back, the 502 quotes the first 200 bytes of what `simctl` printed (stderr, then
stdout) and of the file it wrote, whichever are non-empty. No other `simctl` call writes output to a
path: `pbcopy`/`pbpaste` use stdin/stdout and there is no `recordVideo`.

**What the Preview menu opens (#3429, #3491, #3559).** One set of rows per running
iOS Simulator or Android emulator/phone, labelled "Open dev server on <device>" and
"Open <target> on <device>" (`frontend/src/lib/deviceUrl.ts` picks the route). A
device that is still starting or booting is listed disabled until it is running:

- **The dev server, device on the same host.** `http://127.0.0.1:<port>`, straight
  to the dev server's loopback, with no proxy and no auth (on Android the port is
  first mapped back to the host with `adb reverse`, below) (always http: a certificate
  for `localhost` cannot match `127.0.0.1`). "The same host" is the host the dev
  server runs on: the Browser pane's dev-server destination, which follows a running
  Dock control to its host.
- **The dev server, device on another host** ("… (via preview)"). The project's
  Mullion preview, `<dashboard scheme>//preview-<slug>.<PREVIEW_BASE_HOST>/`, which
  proxies to the dev server on whichever host it runs.
- **Each named preview target** ("Open <name> on <device>"). The target's preview
  (`POST /api/previews` with `kind: "target"`), on any host, so the proxy applies the
  target's connection origin exactly as for the Browser pane.

A preview row is listed **disabled, with the reason as its tooltip**, while the server's
preview settings are still loading or could not be read (retried every 10 seconds), when
previews are not enabled (`PREVIEW_BASE_HOST` unset: there is no preview URL to hand over), or when
`PREVIEW_BASE_HOST` is a loopback name (`localhost`, `*.localhost`, `127.x`, `::1`, `0.0.0.0`)
and the device is on an agent host, which cannot resolve it to the primary. Beyond
that, `preview-<slug>.<PREVIEW_BASE_HOST>` must resolve from the device (the
simulator's Mac, or the Android device's own DNS) and, over https, present a
certificate the device trusts, the same as for a browser on that machine. The
bootstrap token below is appended the same way on Android.

**Preview auth inside the simulator's Safari.** The simulator's Safari has no
dashboard session, so with `PREVIEW_AUTH_REQUIRED=true` a bare preview URL would only
get the proxy's 401 page. The menu therefore mints the same 60-second bootstrap token
the Browser pane's iframe uses (`POST /api/previews/:slug/token`, at click time) and
appends it as `?__mullion_preview=<token>`. On that first top-level load the preview
proxy trades the token for its host-only preview cookie (302 + `Set-Cookie`, the token
stripped from the redirect), and every later request in that Safari tab rides the
cookie (`src/plugins/preview-proxy.ts`'s `evaluatePreviewAuth`, covered by
`test/plugins/preview-proxy-auth.test.ts`). As a top-level navigation the preview is the
first party, so the cookie is stored whether it is the `Secure; SameSite=None;
Partitioned` variant (https) or `SameSite=Lax` (http). The token is bound to that one preview and
expires after 60 seconds, so a URL left in the simulator's history is useless once that minute has passed;
once the cookie lapses (a 24-hour lifetime, slid forward while the preview is in use) Safari shows the 401 page again and
re-opening from the menu mints a fresh token. With preview auth off no token is minted
and the URL is the bare preview URL. This was established from the proxy's code and
tests, not observed on a live simulator.

**Opening a URL on Android (#3559).** `AndroidDriver.openUrl`
(`src/services/device-drivers/android.ts`) accepts the same http(s)-only URLs and runs
`am start -a android.intent.action.VIEW -d <url>` over the device's adb shell (each
argument single-quoted, as for every other Android shell action), so the device's
default browser opens it. `am start` exits 0 even when no activity takes the intent,
so a line starting with `Error` in its output is answered with a 502. A loopback URL
(`127.0.0.1`, `localhost`, `*.localhost`, `[::1]`, `0.0.0.0`) means the host running adb, not the
device: before opening it Mullion runs the equivalent of `adb -s <serial> reverse
tcp:<port> tcp:<port>` (`Device.reversePort`, through the adb server Mullion already
talks to), which works on an emulator and on a USB or wireless physical device alike
(an emulator's own `10.0.2.2` alias does not exist on a phone). The mapping is
**removed when the device is stopped** (`Device.teardownProcess`, best-effort, all
ports at once within a 2-second bound), so a phone left connected does not keep pointing its loopback port at
the host. The bookkeeping is in memory, so this holds within one backend run: a mapping
made before a backend restart, or during a boot that then failed, stays until adb drops
the device (`adb -s <serial> reverse --remove-all` clears it by hand). A port already
mapped by something else (`adb reverse` from a shell) is replaced by the same mapping and
removed with it. A loopback URL on the scheme's default port (80/443) needs adbd to bind
a privileged port on the device, which usually fails on an unrooted phone with a 502
naming `adb reverse`; give the dev server a port above 1023. A URL on any other host (a
Mullion preview URL) is opened as is. Verified on an `android-35` emulator on this
host: the VIEW intent opened Chrome on `http://127.0.0.1:<port>`, the host's server
logged the request, `reverse --list` showed the mapping, and it was gone after stop.

The Preview menu lists an Android device only while its live status is not `exited` or
`error`, and disables its rows while it is `starting` or `booting`. An iOS Simulator's
live status describes its idb video stream rather than its boot, so it is not consulted:
the rows stay usable while the stream is reconnecting.

Live H.264 video and HID input come from `idb_companion` over gRPC
(`@grpc/grpc-js`, one companion process per device), which is restarted after
every simulator boot because its HID connection goes stale across a reboot.

**The Settings → Devices page** has one section per platform. **Android** holds
the Android devices (emulators and phones), **Create an emulator** and **Pair a
phone or tablet**, the emulator window and GPU settings, and **SDK system
images**; **iOS Simulator** holds the simulators and **Add a simulator**. A
platform no host can run is not shown (an iOS-only Mac has no Android section
and no SDK images), and a host reports what it runs in `GET /api/devices/hosts`
(`platforms`).

**Choosing a simulator.** Xcode provisions a default set of simulators for every
installed runtime, so `simctl` lists far more than anyone uses and cannot say
which are whose. The picker opens on the ones in use (booted now, already added
to Mullion, or booted before: simctl's `lastBootedAt`), grouped by runtime with
the newest first, iPhones before iPads. **Show all N** reveals the rest and the
search box matches any simulator by name, runtime or state. A host with none in
use (a fresh Xcode) shows them all. This is a heuristic: a simulator Xcode
created and someone booted once counts as used.

**Creating a simulator.** **+ New simulator**, under the picker, is the
counterpart of **+ New AVD**. It lists the target host's own device types
(iPhone and iPad, newest first, searchable) and available iOS runtimes (newest
first, the newest preselected) (`GET /api/simulators/catalog?hostId=`, answered
by `GET /internal/simulators/catalog` on an agent), and `POST /api/simulators`
(`{hostId?, name, deviceTypeId, runtimeId}`, forwarded to `POST
/internal/simulators` on an agent) runs `xcrun simctl create`. The name is
optional and defaults to `<device type> (<runtime>)`. The ids are checked
against that catalog and the name against a conservative pattern (1-64
characters, a letter or digit first, then letters, digits, spaces and
`. _ ( ) ' -`; accented and non-Latin letters are fine) before anything runs,
and everything reaches `simctl` as separate argv elements. The new simulator
comes back `Shutdown` and is preselected in the form; adding it as a device is
still the form's own **Create** step. Mullion only ever creates: it never
deletes or erases a simulator. An agent that predates the routes answers
"update its agent".

**Video behaviour.** `idb_companion`'s `video_stream` opens with
`format: "H264"`, `fps: 30`, and `key_frame_rate: 0` (idb's default GOP
interval — keyframes arrive roughly every 4 s). `IosSimulatorDriver` buffers
the active GOP (`GopBuffer`) so a newly attached panel receives configuration
(SPS/PPS) and an IDR immediately. Because `idb_companion` has no on-demand
force-keyframe control, `requestKeyframe()` restarts the `video_stream` (which
opens with fresh SPS/PPS/IDR), throttled to at most once per 5 s
(`KEYFRAME_RESTART_MIN_INTERVAL_MS`).

### Stream tuning

The emulator has no hardware H.264 encoder, so every streamed frame is
encoded in software on the same guest vCPUs that render it. A phone-native
screen (e.g. 1344×2992) is far more pixels than a panel of a few hundred CSS
pixels can show, so the stream is bounded by default:

| Variable                   | Default                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEVICE_VIDEO_MAX_SIZE`    | `1280`                 | Longest side of the streamed video, px (scrcpy `--max-size`). `0` = native.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `DEVICE_VIDEO_MAX_FPS`     | `60`                   | Frame-rate cap (scrcpy `--max-fps`). `0` = uncapped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEVICE_VIDEO_BIT_RATE`    | `8000000`              | H.264 bit rate, bits/s. Lower it for a remote viewer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DEVICE_EMULATOR_GPU`      | `swiftshader_indirect` | Emulator `-gpu` mode. The default is software rendering (works headless anywhere). `host` requires a usable GLX display and access to the host graphics driver stack; restart Mullion and confirm the emulator uses the host GPU. See [Host GPU rendering](#host-gpu-rendering) for setup. Other common values: `auto`, `swangle_indirect`, `guest`. Settings → Devices can override this for the next emulator start on a primary. An agent host has no settings DB, so an emulator launched there uses this env value only. |
| `DEVICE_EMULATOR_HEADLESS` | `true`                 | Pass `-no-window` when launching an emulator. The panel already shows the guest through scrcpy, and a headless service has no display for a window. Set `false` only when a workflow needs the emulator's own window (camera, AR, visual debugging). Settings → Devices can override this for the next emulator start on a primary. An agent host has no settings DB, so an emulator launched there uses this env value only. `-no-audio` and the allocated `-port` stay fixed.                                               |

### Host GPU rendering

Host GPU rendering can work without a physical display, but the emulator still
needs a GL/EGL display. The usual headless setup runs a virtual Wayland
compositor with GL rendering and Xwayland. `WAYLAND_DISPLAY` names the
compositor's Wayland socket; the emulator's `-gpu host` GLX renderer connects
to Xwayland through `DISPLAY`. Make Xwayland's `DISPLAY` available in the
Mullion service environment. A headless X server such as Xvfb can also provide
`DISPLAY` if its GLX implementation can use the host GPU; a virtual display
alone may still use software rendering. On systemd deployments, configure
`DISPLAY` in Mullion's `EnvironmentFile` or a service drop-in, then restart the
service.

These service-level `DISPLAY`/`WAYLAND_DISPLAY` values are for the emulator
only: Mullion scrubs them from terminal sessions, so TUIs such as Codex copy
via OSC 52 (to the browser clipboard) instead of the headless display's
invisible clipboard.

Mullion launches the emulator with `systemd-run --user --scope`, so a
variable exported only in an interactive shell will not necessarily reach the
running service. The emulator also needs access to the host GPU's render device
(typically under `/dev/dri`) and the matching host graphics driver and GL/EGL
libraries. Container and virtual machine deployments may need to pass through
the render device and make the graphics libraries available explicitly; the
exact setup depends on the host and its GPU driver.

Once the host display and GPU are available to Mullion, set
`DEVICE_EMULATOR_GPU=host` and restart the service. Confirm that the emulator
uses the host GPU before comparing performance. This accelerates guest graphics
rendering; scrcpy's H.264 encoding remains software-based, so host GPU rendering
does not remove that cost or guarantee a faster stream on every workload.

These bound the **stream** only — `tap`/`swipe` and the CLI/dashboard
`screenshot` still operate at native screen resolution (the MCP `use_device`
screenshot is downscaled by default, see "Screenshots for agents" below). If the guest itself renders slowly (software
SwiftShader drawing a 4-megapixel screen), lowering the AVD's own `hw.lcd`
resolution helps more than any stream setting — the encoder and the software
renderer compete for the same guest CPUs. In the browser, the pane draws frames with WebGL when available and
falls back to a slower bitmap renderer otherwise.

---

## Architecture & Lifecycle

Mirrors the session model's own "DB row is intent, an in-memory manager is
live truth" split (see `AGENTS.md`'s "non-obvious session model" note) —
deliberately a **separate** implementation from `PtyManager`/
`session-process.ts`, not a generalization of them (see
`src/services/device-process.ts`'s own header for why).

- **`devices` table** (`src/db/schema.ts`) — one row per device
  Mullion manages (Android or iOS). `kind: "emulator"` rows work as described
  below; `kind: "physical"` rows (a phone connected over adb **wireless
  debugging**) get a row too, keyed on `serial` (the adb TCP address)
  instead of `avdName`/`port` — every route, the WS panel, the CLI, and MCP
  all address a device by its numeric row id, so a row-less physical device
  would need a parallel identifier scheme through all of them. Mullion never
  _spawns_ a physical device (no systemd scope, no marker, no port pool
  slot) — only connects to one the user already paired; see
  `Device.connectPhysical()`'s own comment. Pairing (`adb pair`) writes into
  the adb **server's** own keystore, which outlives Mullion restarts, so
  reconnect-after-restart needs nothing persisted beyond the address itself:
  `getOrCreate()` just calls `wireless.connect()` again. A killed physical
  row does **not** disconnect the phone from the host's adb server — that
  connection table is shared with the user's own adb tooling, outside
  Mullion's ownership.
- **Boot wait before scrcpy.** An emulator's serial shows up on `adb devices`
  well before Android finishes booting, so `spawn()` (and `attach()`) poll
  `getprop sys.boot_completed` until it reads `1` before starting the scrcpy
  server (issue #2127). A scrcpy failure after that is a normal `error` status
  on the device, never an unhandled rejection.
- **`DeviceManager`** (`src/services/device-manager.ts`) — an in-memory
  `Map<string, Device>`. Starting a device runs the emulator inside a
  transient `systemd --user` scope (`crs-device-<instanceId>-<id>`, same
  per-instance namespacing as a session's `crs-session-*` scope) — the
  underlying process does survive a Mullion redeploy, and Mullion
  **reattaches** to it: the `devices.port` DB column persists the adb port
  `Device.spawn()` allocated (written immediately, before the scope is even
  launched, via `DeviceManagerOptions.onPortAssigned` — see that field's own
  comment on why immediately rather than after boot succeeds). A server
  shutdown (`DeviceManager.detachAll()`, issue #4412) only closes the scrcpy
  and adb connections and leaves the scope, marker file and port in place, an
  emulator still booting included, so a shutdown never stops an emulator; the
  explicit Stop and Delete actions still do. A physical Android phone's connection is closed the same way
  a Stop closes it. Nothing is reattached at boot: that happens on first use.
  When `getOrCreate()` finds a scope still running (`isScopeAlive()`) with no
  in-memory `Device` to represent it, it reconstructs the `emulator-<port>`
  serial from that persisted port and confirms the serial is still live on
  `adb devices` — awaited, and listed again for a few seconds while the serial
  is missing (`REATTACH_LIST_TIMEOUT_MS`), so a confirmed-gone process (the
  emulator itself died, not just Mullion) rejects `getOrCreate()` with a clear
  error, the same way the WS route already surfaces a getOrCreate() failure
  to the client, rather than hanging in a boot-wait poll loop that was never
  going to succeed or failing silently inside a fire-and-forget call the
  route would never observe. Once confirmed alive, it attaches a **fresh**
  `AdbScrcpyClient` to the already-running emulator (`Device.attach()`,
  fire-and-forget from here on, same as a normal spawn) — skipping
  `systemd-run`/`buildDeviceLaunchPlan`/`touchDeviceMarker` entirely, since
  the emulator process itself is already up; only the adb+scrcpy connection
  needs (re)establishing. A failure past this point (a transient adb hiccup,
  say) never stops the scope — `attach()` didn't create it, and the process
  is already confirmed alive, so only the connection attempt itself gets
  torn down; a later `getOrCreate()` call simply retries. The only case that
  still needs a manual `systemctl --user stop` is a scope that survived with
  **no persisted port to reattach with** (a row from before this column
  existed, or one whose `Device` never got far enough to record one) —
  `getOrCreate()` still surfaces that plainly, naming the command, rather
  than colliding with the leftover scope's still-occupied unit name.
  Reattaching does **not** resume the exact same scrcpy session state (e.g.
  mid-gesture) — only that the emulator process is still running and worth
  resuming a stream to; scrcpy is stateless from the client's perspective, so
  starting a fresh connection against an already-running emulator is normal,
  expected usage. Port reservation isn't limited to devices that have
  actually been reattached to, either: `allocatePort()`'s round-robin scan
  only sees ports recorded in its own in-memory set, which starts empty on
  every boot, so `src/plugins/device.ts` pre-populates it at construction
  from every `status: "active"` row's persisted `port` column — a
  restart-surviving device sitting untouched since boot (nobody has called
  `getOrCreate()` for it yet, so `reservePort()` never fired) still keeps its
  port out of the pool a brand-new device's fresh `spawn()` draws from.
  `getOrCreate()` releases a pre-populated port again as soon as it can
  positively confirm that device's own scope/process is actually gone (both
  the no-scope-survived fallthrough and the scope-alive-but-adb-can't-see-it
  branch above) — otherwise a device whose emulator died independently of
  Mullion (a host reboot, a crash) while its row stayed `status: "active"`
  would strand that pool slot for the rest of the process's lifetime.
  Populated synchronously (better-sqlite3, no plugin-registration ordering
  issue). On an agent host (which has no `app.db`) this seed is empty; the
  primary instead names the ports of that host's other active devices in every
  spawn request (`reservedPorts`, see "Devices on agent hosts" below).
- **Scope ownership**, unlike a session's, isn't anchored on a real dtach
  socket (an emulator has neither dtach nor a PTY) — `device-process.ts`
  makes `systemd-run` set the scope's `Description` explicitly to a
  self-controlled marker string, embedding the same
  `<sessionsDir>/<id>` ownership shape a session's dtach socket path
  provides. That marker is backed by a real, empty file
  (`touchDeviceMarker`/`removeDeviceMarker`) specifically so
  `scripts/check-scope-leaks.ts`'s existing leak heuristics apply to
  `crs-device-*` scopes unmodified — a leaked emulator holds a KVM handle
  and several GB, worse than a leaked shell.
- **`/ws/device/:deviceId`** (`src/routes/device.ts`) streams H.264 video
  packets to the frontend `DevicePane` and proxies touch/scroll/key/text
  input back, fanned out from the one live `Device` to however many panels
  are attached — push-based, not polled, unlike the Controllable Browser's
  JPEG-screenshot-on-a-timer stream. Backpressure only ever drops a `data`
  packet, never a `configuration` one (SPS/PPS — the decoder can't start
  without it), and requests a fresh keyframe (`resetVideo()`) once a
  backlog clears, instead of leaving the frontend decoder to free-run
  against a stream with a hole in it.

  **Wire protocol.** Server→client video frames are binary:
  `[1 byte type][1 byte flags][payload]` — `type` `0` = configuration
  (SPS/PPS), `1` = data; `flags` bit 0 = keyframe. There is deliberately no
  `pts` field — receive-time pacing is enough for a live, audio-less stream.
  Frames are cached per packet object (a `WeakMap`), so N attached sockets
  fanned out from one `Device` don't each re-encode the same packet. The
  server can also send out-of-band **JSON text frames** on the same socket:
  `{"type":"error","message":string}` (a `getOrCreate()` failure, socket
  closed right after), `{"type":"exited"}` (the device process died, socket
  closed right after), `{"type":"clipboard", text}` (the device's own
  clipboard changed — see "Clipboard and screenshots in the panel" below),
  and `{"type":"secure","secure":boolean}` (the focused Android window's
  capture protection changed).
  Client→server messages are JSON text frames, a `type`-discriminated union:
  `tap`/`touchDown`/`touchMove`/`touchUp`/`scroll` (all carry `x`/`y` plus
  `videoWidth`/`videoHeight` — the device's **video-pixel space**, see §1
  below — touch messages also carry `pointerId`), `text` (`{text: string}`),
  `keyEvent` (`{androidKeyCode: number, action: "down"|"up"}`, plus an
  optional `metaState?: number` — scrcpy's `AndroidKeyEventMeta` bitmask,
  e.g. the Ctrl/Shift bits a modifier chord sets; defaults to `0`),
  `clipboard`
  (`{text: string}`, host clipboard text to paste onto the device — see
  below), `back` (no fields), `rotate` (no fields — toggles the
  emulator's orientation), `button` (`{button: "home"|"lock"|"side"|"siri"}` —
  iOS hardware/assistant buttons, ignored on Android), and `hidKey`
  (`{usage: number, action: "down"|"up"}`, USB HID usage integer `0`–`0xFFFF` —
  iOS HID key events, ignored on Android). Neither a malformed (unparseable JSON,
  server-logged) nor an unrecognized (valid JSON, wrong shape, silently
  ignored) message ever produces an error frame back to the client — see
  `parseDeviceInput`'s own comment (`services/device-drivers/input.ts`).

- **`DevicePane.tsx`** decodes with
  [`@yume-chan/scrcpy-decoder-webcodecs`](https://www.npmjs.com/package/@yume-chan/scrcpy-decoder-webcodecs)
  (WebCodecs `VideoDecoder` under the hood) onto a `<canvas>` — needs a
  current Chromium-based browser; shows an explicit "unsupported" state
  otherwise.

**Wired into the dashboard UI (issue #1326, lifecycle rework).** The right
sidebar has a **Devices** view (the rail's device icon on tablet and desktop;
on the phone the tab bar's More sheet opens it above the tab bar) listing every
device row that still exists — active _and_ stopped. It is host-global, so it
shows no project picker. It is the one place to add a device (#3744): its
header's **＋ Add a device** menu offers **Pair a phone** (the pairing flow,
inline in the view), **Create an emulator** (the emulator form, inline too;
#3749) and **Add an iOS simulator** (opens Settings → Devices), and its ⋯ menu
has **Manage devices…** (Settings → Devices). When the server runs no
emulators (`features.deviceKinds` lists kinds without `emulator`, the same
`emulatorsOn` check Settings uses) the emulator entry is disabled and says
"Emulators are off on this host". With zero devices it shows an empty state
with **Pair a phone** and **Create an emulator** buttons. If the first fetch of the list
fails, it says "Couldn't load devices." until a later poll succeeds.
A row's status dot reflects its live state, a stopped row renders dimmed with
a **Start** control (an active row gets **Stop** instead), and clicking the row
itself shows that device's screen — deliberately starting it first when it was
stopped, since a screen pointed at a stopped device is just a 404ing websocket.
The view
polls while it is open (even at zero devices), so a device created purely
through the CLI/MCP surface below (no panel ever opened) still appears without
a reload. The view is mounted only while it is the right sidebar's active view,
so an open device panel also polls the list for its own row (#3540): its
platform, and its stopped/removed overlays, must not depend on which sidebar
view is showing. It skips a tick while its own request is pending or while any
poller requested the list within the last three quarters of the interval, so
several panes plus the sidebar cost about one `GET /api/devices` (and one
agent-host fan-out) per tick between them.

**Where a device's screen opens (issue #3748).** A phone's screen opens
_inside_ the Devices view, beside your terminals: a portrait screen fits the
sidebar column, and the everyday use is watching the app on a phone while an
agent works. The view switches to that device (its `devicesView` mode in the
store, persisted, so a reload comes back to the same device): ← in the strip
returns to the list, the strip names the device and shows its status dot, and a
one-row toolbar under the screen has rotate, home, back (Android), "type on the
device" (puts keyboard focus on the screen) and screenshot. The touch key bar
under the grid types into the active terminal, not the device, so it hides
while focus is in the device's screen, as it does when a device pane is the
active panel. It is `DevicePane`
itself in its `compact` variant, so streaming, touch, keyboard and the
stopped/removed overlays behave exactly as in a pane. The screen is scaled to
fit the sidebar's width and height; opening a device never changes the
sidebar's width. Leaving the view (another rail view, or closing the sidebar)
closes the stream, and coming back reconnects: closing the sidebar ends a
pairing but keeps the device on screen. A phone paired from the view (#3744)
opens through the same rule, so its screen shows here.

`actions.onOpenDevice` decides where a device opens (`deviceOpenTarget`,
`frontend/src/lib/deviceScreen.ts`):

- **Portrait, or never seen yet** → the Devices view.
- **Landscape** (a tablet, or a phone last seen rotated) → a grid pane via
  `openDevicePanel`, as before. Each pane or view records the orientation of
  the frames it decodes, per device, in the store (persisted).
- **Already in a pane** → that pane is focused, on every tier (on the phone the
  view closes over it). Its row shows an "in pane" chip, and the view never
  streams a device that has a pane: a restored layout's pane wins over a
  restored screen (until the first layout restore the view shows its list),
  and the screen mode is then dropped, so closing that pane later
  does not start the view's stream again by itself. One stream per device.
- **Phone tier** → otherwise always the Devices view, full screen, with no
  pop-out (there is no grid to pop out to). The back gesture leaves the screen
  for the list before it closes the view.

To watch several devices side by side, **pop them out** into grid panes: the
⧉ button in the view's header, or drag a row from the list into the grid (a
`application/x-mullion-device` drag, handled by `useDockviewDrop` like a
session row: onto a group, or onto empty grid space). Popping out returns the
view to its list first, so the pane's stream replaces the view's. A device
that turns landscape while in the view is letterboxed to the view's width with
"Landscape is small at this width. Pop out to a pane" under it.

Settings → Devices is the lifecycle surface — create, and, on _every_ row
regardless of status: start, stop, edit a physical device's adb address, and
delete. Delete is the irreversible half (it removes the row, which is what
clears a pre-existing row stuck in the list); stop keeps the row and lists it
as `stopped`. Its **Pair a phone** button closes Settings and opens the
pairing flow in the sidebar's Devices view (described next; on the phone tier,
the navigator's Devices view), and it is where a new AVD can be provisioned from an
installed system image (see "AVD provisioning" below) before a device is ever
created from it.

Reopening a device panel after a Mullion restart resumes streaming from the
existing emulator (see the reattach behavior above) rather than requiring a
manual `systemctl --user stop` first. A restored layout that points at a
device which has since been stopped or deleted closes that panel instead of
restarting the device as a side effect of a page load — reopening it from the
Devices view (which lists stopped rows) starts it deliberately.

Creating an emulator from the sidebar (#3749) is the same `DeviceCreateForm`
Settings uses, in its `compact` layout, in the Devices view's `emulator` mode
(← back to the list). An existing AVD is picked first; the picker's last option,
**＋ New virtual device…**, adds the new AVD's name, system image and device
profile, with RAM, SD card and data partition under a collapsed **More
options**, and one **Create** then makes the AVD and the device from it. A
device that fails after its AVD was made is retried on its own, without a
second AVD. Creating boots the emulator (`POST /api/devices`); the view goes
back to the list with the new row highlighted, and opens its screen when
**Show its screen here** (on by default) is ticked. That goes through
`actions.onOpenDevice`, like any device: a new emulator has no known
orientation, so its screen shows in the view (#3748), and one already known
to be landscape opens as a grid pane. The store puts a created or paired device in the list as soon
as the API returns it, ahead of its follow-up list read: opening its screen at
once would otherwise find the id missing from a loaded list, which the
stale-screen rule (`useLeaveStaleDeviceScreen`) takes for a deleted device. Installing SDK system
images, the emulator window and GPU settings, and iOS simulators stay in
Settings → Devices: with no system image installed the form says so and links
there. The demo instance (`MULLION_DEMO`) lists fixed AVD names
(`DEMO_AVDS`), so the form has something to pick without an Android SDK.

Pairing a phone (issue #1379, inline since #3744) happens in the Devices view,
which swaps its list for `PairDeviceFlow.tsx` and shows a ← back to the list.
The view's mode (`devicesView` in the UI store) is app-wide, so switching rail
views or a fold crossing layout tiers keeps a pairing in progress. With more
than one host that can pair, a **Host** picker comes first (the same
`GET /api/devices/hosts` read as Settings, `useDeviceHosts`). A **Set up your
phone** block lists the steps (same Wi-Fi as the host, Developer options,
Wireless debugging, "Pair device with pairing code"); it is open while the scan
has found no pairable phone and closes once one appears. The flow polls `GET /api/devices/discovered`
(issue #1378's mDNS snapshot) and lists phones that are advertising Wireless
debugging. A phone that is only advertising its connect port (the phone is
already paired, or its "Pair device with pairing code" screen is closed) is
shown but can't be picked. The user picks a phone, enters the 6-digit code, and
one **Pair & Connect** click calls `POST /api/devices/pair-and-connect`, which
pairs, connects and creates the device row in a single request. If nothing is
found within ~3 s, a **Pair manually** form opens (scanning continues above
it). This form is the fallback for networks mDNS can't reach, and it takes the
pairing address, the device (connect) address and the code, since the endpoint
needs both ports in manual mode. After a successful pairing (by either tab) the view returns to
its list, highlights the new row and opens the device's screen, except when the
dashboard runs on the phone being paired (an Android browser at the phone
layout tier): there the flow first says how to read the code (split screen, or
switch apps), and the screen is not opened, since it would stream the phone
into itself. The per-row **Edit address** button stays as
the post-hoc override when Android rotates the connect port.

**Pairing by QR code (issue #3745).** The flow has two tabs, **QR code** (first)
and **Pairing code** (everything above). The QR tab starts a session with
`POST /api/devices/qr-pairing` (`hostId` targets an agent host, as for
pair-and-connect): the server makes up a service name (`mullion-` + 10
characters) and a 10-character password and answers the code's payload,
`WIFI:T:ADB;S:<service>;P:<password>;;`, plus the code itself as a matrix it
encoded (`qrcode-generator`), so neither the dashboard nor the CLI needs an
encoder and the payload, a credential, is never sent to a QR service. The tab
draws it as SVG (dark on white with a quiet zone, in both themes) and polls
`GET /api/devices/qr-pairing/:sessionId`: waiting (with a countdown; the code
lasts 2 minutes), pairing (code dimmed, "Pairing <phone>…"), connected,
expired (code blurred, **New code**) and failed (the reason, **New code**,
**Use pairing code**). The phone scans the code from Wireless debugging →
**Pair device with QR code**, then advertises `_adb-tls-pairing._tcp` under the
code's service name; the session (`src/services/device-qr-pairing.ts`) reads
the host's mDNS snapshot every second, pairs **only** the phone advertising its
own service name (another phone in pairing mode is never touched), with the
password, then connects that phone's `_adb-tls-connect._tcp` address (the same
SRV hostname group, waited for up to 30 s after the pair) through
pair-and-connect's own row claim. The password lives only in the session's
memory: it is not logged, not in a status answer, an error or the device row,
and is dropped once used or when the session ends. `DELETE` cancels a session;
the tab does on Cancel, ←, a switch to the code tab, a host change or unmount.
The code tab is selected first instead when the dashboard is the phone being
paired (a phone cannot scan its own screen), and the flow falls back to it when
the session cannot start: phone discovery is off on that host
(`DEVICE_DISCOVERY_ENABLED`), or an agent that predates QR pairing (it reports
`qrPairing` in `/internal/devices/kinds`; its `/internal/devices/pair` accepts
the 10-character password as well as the 6-digit code). QR pairing needs mDNS
to reach the phone; on a network where it cannot, use the code tab's **Pair
manually** with both addresses. The CLI is `mullion device pair-qr`
([`docs/cli.md`](cli.md)).

**Reconnect prompt (issue #1380).** Android picks a new connect port every time
Wireless debugging is toggled, which used to strand a paired phone until the
user clicked **Edit address** (issue #1347). When discovery is on
(`DEVICE_DISCOVERY_ENABLED`, UI-configurable as Settings → Devices → "Find
phones on the network" — a change there needs a server restart to take
effect), Settings → Devices polls `GET /api/devices/discovered` every ~5 s (only
while an active physical row exists and the tab is visible) and compares it
with the stored rows. A row whose stored address is no longer advertised, but
whose host is (or, if the phone also changed IP, whose name matches the
advertised name/model), gets an inline **Reconnect to _name_?** note. Clicking it
sends the same `PATCH /api/devices/:id` as Edit address — no new row, no new
protocol, and never without a click. When several phones or rows match (for
example two Pixels behind one host), the note lists one button per candidate
instead. The name-only fallback can also match a _different_ phone that shares
the advertised name/model while the real one is offline, so that case is always
shown as a confirm-style prompt. If the phone needs a fresh pairing code, delete and re-pair as before.
The prompt only appears when mDNS can reach the device; otherwise **Edit
address** remains the manual path.

### Devices on agent hosts (issue #3200)

A device runs on the host its `devices` row names (`hostId`, default `"local"`).
`POST /api/devices` takes an optional `hostId` (otherwise the project's host,
else the primary) and refuses, before inserting a row, a kind that host cannot
serve: an agent reports the kinds it can run, and its `platforms`, at `GET /internal/devices/kinds` (an answer without `platforms` is read as Android-only)
(empty while its own
`DEVICE_ENABLED` is off); an agent that predates the route is refused with
"update its agent".

Every route on the primary resolves the row's host through a `DeviceHost`
(`src/services/device-host.ts`): the local one drives this process's
`DeviceManager`; the remote one calls the agent's `/internal/devices*` routes
(`src/routes/internal-devices.ts`), which run the same `DeviceManager` and the
same driver code. The agent has no database, so each request carries what it
needs:

- `POST /internal/devices` is an idempotent get-or-create from the full spawn
  spec: id, kind, AVD name or adb address, label, the row's persisted emulator
  `port` (so a scope that survived an agent restart reattaches) and
  `reservedPorts`, the ports of the host's _other_ active emulator rows. The
  agent skips those when it allocates a fresh port, because it keeps no record
  of them across a restart. It answers the live info and the port it holds,
  which the primary persists on the row.
- `GET /internal/devices/live`, `POST /internal/devices/:id/terminate`,
  `POST /internal/devices/:id/action`, `POST /internal/devices/pair` and
  `GET /internal/devices/discovered` are the live-list, stop/delete,
  one-shot-action, pairing and mDNS discovery counterparts.
  `GET /internal/simulators`, `GET /internal/simulators/catalog` and
  `POST /internal/simulators` serve an iOS host's simulator list, create catalog
  and simulator creation (see [Creating a simulator](#ios-simulator)).
  `GET /internal/devices/live` also carries each emulator's port in an optional
  `ports` map (absent from an agent that predates it); while listing, the
  primary backfills a null `devices.port` from it and logs instead of
  overwriting when the persisted port differs. On the primary,
  `POST /api/devices/pair`, `POST /api/devices/pair-and-connect` and
  `GET /api/devices/discovered?hostId=…` accept an optional `hostId` (default
  `"local"`): an unknown host or an agent predating those routes answers `400`,
  an unreachable agent answers `503`, and a `discoveryId` only resolves against
  the host it was listed from. The action runs through the same `DeviceDriver`
  as a local one, so a driver's 4xx (no live adb connection, unsupported
  action) is forwarded with its own status and message. A device-reason failure
  on an agent (such as a 5xx `DeviceActionError` or a failed teardown) is
  answered with 424 by the agent and mapped back on the primary, so it keeps its
  status and message instead of reading as unreachable.
- `/internal/ws/device/:id` is the agent half of the panel's socket. The
  primary's `/ws/device/:id` proxies to it (`proxyToRemoteDevice`): it first
  runs the same get-or-create over REST, then relays control messages up and
  frames down. Binary frames pass through unchanged and the agent keeps the
  keyframe gating for its own socket. The socket rides the outbound agent
  channel as the `device` stream (#3273) when the host negotiated
  `channel-streams`, and the agent's advertised address otherwise; before
  #3273 a host reachable only over the channel could not serve it at all. A
  refusal is reported to the panel with the agent's own reason (the panel
  gate's message, `kind must be emulator or physical`, …) on either transport;
  an agent that predates the device socket answers `404`, which the panel
  reports as an agent that needs an update. The one thing the agent cannot
  see is this hop's backlog: when the _browser_ socket is backed up the proxy
  drops the frame, holds every delta until a keyframe has gone out, and sends
  the agent `{"type":"requestKeyframe"}` (an H.264 delta cannot be dropped the
  way a browser pane's JPEG can).

A host that is down does not fail the list: `GET /api/devices` marks its rows
`hostUnreachable: true` with `live: null` (Settings → Devices and the sidebar read
the flag: the row shows "unavailable — host unreachable" and its Start/Stop are
disabled), and a mutating call answers 503 (or 502 when the request may have
been delivered), like every other forwarded host call.

`GET /api/devices/hosts` lists the hosts that could hold a device (the primary
and each registered agent) as `{hostId, name, status, deviceKinds, platforms}`: `status` is
`ok`, `unsupported` (an agent that predates the kinds route) or `unreachable`
(it did not answer within 5 s, or answered with an error). Each agent is asked in parallel and its answer
is cached for 10 s; `features.deviceKinds` in `/api/server-info` still reports
only the primary's own kinds.

`GET /api/avds`, `GET /api/system-images`, `GET /api/device-profiles`, and
`POST /api/avds` accept an optional `hostId` (query for the GETs, body for
POST) and dispatch through `getAvdHost` (`src/services/avd-host.ts`) to the
agent's `/internal/avds`, `/internal/system-images`, and
`/internal/device-profiles` routes (`src/routes/internal-avds.ts`);
`POST /api/devices` (`kind: "emulator"`) validates `avdName` against the target
host's AVD list (local and remote) before inserting a row ([#3272](https://github.com/s3ntin3l8/mullion-session-manager/issues/3272), [#3968](https://github.com/s3ntin3l8/mullion-session-manager/issues/3968)).
`GET /api/system-images/available`, `GET /api/sdk-licenses/status`,
`/ws/system-image-install`, and `/ws/sdk-licenses` also accept an optional
`hostId` query parameter and dispatch/proxy to the agent's
`/internal/system-images/available`, `/internal/sdk-licenses/status`,
`/internal/ws/system-image-install`, and `/internal/ws/sdk-licenses` routes over
the inbound transport ([#3299](https://github.com/s3ntin3l8/mullion-session-manager/issues/3299)).

The emulator form (Settings → Devices and the sidebar's) passes its Host
picker's `hostId` to these routes, so the AVDs, system images and device
profiles it lists, and a new AVD it makes, are the picked host's own. Not
covered yet: Settings' SDK system image installer and its licences modal still
target the primary — their `?hostId=` support is API-only until that panel
gains a Host picker; and the panel's
socket to an agent reached only over the outbound channel needs a `device`
stream kind ([#3273](https://github.com/s3ntin3l8/mullion-session-manager/issues/3273)).

### Toolbar and gestures (issue #1419, #3204)

`DevicePane.tsx` carries a platform-aware toolbar (`role="toolbar"`,
`aria-label="iOS device controls"`, `"Android device controls"`, or
`"Device controls"` while the platform is unknown) above the video. The
platform comes from the device's row once the list is loaded, and until then
from the panel's own params: `openDevicePanel` puts `platform` in them, so it
is also saved with the workspace layout (#3540). A layout saved before that has
no `platform` param, so the panel waits for its row.

- **Unknown** (neither row nor params yet) — **Display** only (Download
  screenshot, Copy screenshot, Show/hide device frame): no platform buttons,
  and keyboard input is not routed at all rather than guessed as Android.
  Pointer, wheel and paste send platform-neutral messages and still work.

- **Android** — **Navigation** (Back sends `back`; Home and Recent apps send
  `keyEvent`s `KEYCODE_HOME`/`KEYCODE_APP_SWITCH`), **Device buttons** (Power,
  Volume down, Volume up, all `keyEvent`s), and **Display** (Rotate — sends
  `rotate`; Download screenshot; Copy screenshot to clipboard where supported;
  and Show/hide device frame).
- **iOS** — **Device buttons** (`Home` -> `{type:"button", button:"home"}`,
  `Lock` -> `{type:"button", button:"lock"}`) and **Display** (Download
  screenshot, Copy screenshot to clipboard where supported, and Show/hide
  device frame). Android-only Back, Recent apps, Power, Volume, and Rotate
  buttons are omitted.

The frame toggle is a purely client-side toggle with no live-device effect that
wraps the canvas in a phone-shaped chrome, persisted per browser via
`localStorage`. Every button except the frame toggle is disabled while the
socket isn't `open` or the device is stopped/removed — the frame toggle has no
live-device dependency, so it stays clickable regardless. Every button swallows
its own `pointerdown` so clicking it never also fires a canvas gesture
underneath it.

Pointer/touch input on the canvas itself sends a real drag, not just a
single tap: `pointerdown` starts a touch (`touchDown`), `pointermove` while
that same pointer is captured streams `touchMove`, and `pointerup`/
`pointercancel`/losing capture ends it with `touchUp`. Only one pointer is
tracked at a time (multi-touch/pinch isn't supported). The active pointer is
always released — sending a synthetic `touchUp` — on a video resize, a
window blur, a socket close, or an unmount, so a drag that was in progress
when the connection drops or the tab loses focus never leaves the device
thinking a finger is still down; a `touchUp` that can't send immediately
(socket not open yet) is queued and flushed the moment the reconnected
socket opens.

### Clipboard and screenshots in the panel

The panel syncs the clipboard with your browser in both directions, so text
copied in a Mullion terminal (or anywhere on your machine) pastes into the
device and vice versa.

- **Host → device.** Ctrl/Cmd+V in the focused panel reads the browser's
  `paste` event and sends a `{type:"clipboard", text}` WS message. On Android,
  the route calls scrcpy `SET_CLIPBOARD` with `paste: true` (sequence `0`, so
  it never waits for an ACK), which handles Unicode — unlike the `text` inject
  path. On iOS, the driver runs `xcrun simctl pbcopy <udid>` and sends a
  Cmd+V HID chord (`cmdVToHidEvents()`). Empty text and anything over the
  ~256 KiB limit (`CLIPBOARD_MAX_BYTES`) is dropped. Because it uses the `paste`
  event, it needs no clipboard permission and works over plain HTTP.
- **Device → host.** On Android, text the device copies arrives on scrcpy's
  clipboard stream, which `Device` drains for the life of the session (an
  undrained stream stalls scrcpy's device-message loop) and forwards to each
  attached panel as `{type:"clipboard", text}`. The focused panel writes it with
  `navigator.clipboard.writeText`; unfocused tabs ignore it, and failures are
  silent. It is live-only: a reconnecting or second panel is **never** sent
  the last value, since that would overwrite whatever you copied since.
- **Keyboard input (Android).** Ctrl/Cmd+C and +X send the device's
  `KEYCODE_COPY` / `KEYCODE_CUT` (no `metaState`). Any other single alphanumeric
  Ctrl/Cmd chord (Ctrl+A select-all, Ctrl+Z undo, Ctrl+Shift+Z redo,
  Ctrl+1..9, ...) maps to the AOSP `KEYCODE_*` for that letter/digit and
  forwards it with the Ctrl `metaState` bit set (both `ctrlKey` and
  `metaKey`/Cmd map to the same Android Ctrl bits — there's no separate "Cmd"
  concept on the device); a non-alphanumeric chord (e.g. Ctrl+/) is still
  swallowed rather than typed as a letter. AltGr characters (`@`, `{`, `€`, ...)
  still type normally. Arrow keys, Tab, Delete, Escape, Home and End are also
  forwarded as `keyEvent`s (not typed), each carrying Shift's `metaState` bit
  when held — so Shift+ArrowLeft/Right extends a selection alongside Ctrl+A.
  Backspace and Enter are forwarded the same way but deliberately never carry a
  Shift bit, since Shift+Enter means something different (newline vs. send) in
  many apps.
- **Keyboard input (iOS).** Ctrl/Cmd chords are swallowed (except Ctrl/Cmd+V,
  which leaves the native `paste` event intact). Printable keys that require
  Shift, CapsLock, Alt/Option, AltGraph, or have no unshifted HID usage go
  through `{type:"text", text: event.key}` (expanded via `textToHidEvents`).
  Unshifted hardware keys and non-printable keys (Enter, Escape, Backspace,
  Tab, arrows, ...) go through `{type:"hidKey", usage, action}`
  (`frontend/src/deviceHidKeyMap.ts`), wrapping Left Shift (`0xe1`) when Shift
  is held and releasing any active HID keys on `keyup`, blur, or unmount.
- **Toolbar.** The screenshot button downloads a PNG. The adjacent **Copy
  screenshot to clipboard** button puts the same PNG on the clipboard
  instead; it only appears in a secure context (HTTPS or localhost) with
  `ClipboardItem` support.

Not covered: clipboard sync for the streamed browser pane (still tracked
under #1422). A CLI/MCP clipboard verb for `device_action` is covered — see
§1 below — but its `get` only ever answers from a last-known cache populated
once scrcpy has attached this session; whatever was on the device's
clipboard **before** that (or before Mullion ever ran) is invisible to it,
tracked separately as issue #1476.

---

## 1. `mullion device` CLI

Every action verb takes the device's numeric row id (from `device list`) as
its first positional argument — no implicit "default device"/`ANDROID_SERIAL`
fallback (a deliberate v1 scope trim, tracked as a follow-up: with more than
one device attached, an implicit default is exactly the silent ambiguity this
CLI's own explicit-id convention avoids elsewhere).

```bash
mullion device list
mullion device create <avdName> [--project <id>] [--name <label>]
mullion device pair <pairingAddress> <code> [--host <hostId>]
mullion device pair-and-connect --discovery-id <id> --pairing-code <code> [--connect-address <addr>] [--name <label>] [--host <hostId>]
mullion device pair-and-connect --pairing-address <addr> --connect-address <addr> --pairing-code <code> [--name <label>] [--host <hostId>]
mullion device connect <address> [--project <id>] [--name <label>]
mullion device discovered [--host <hostId>]
mullion device start <id>
mullion device stop <id>
mullion device delete <id>
mullion device screenshot <id> [--out <path>]
mullion device tap <id> <x> <y>
mullion device swipe <id> <x1> <y1> <x2> <y2> [<durationMs>]
mullion device text <id> <text...>
mullion device key <id> <androidKeyCode>
mullion device button <id> <home|lock|side|siri>
mullion device logcat <id> [--lines <n>] [--filter <expr>]
mullion device clipboard get <id>
mullion device clipboard set <id> <text...> [--paste]
```

`pair`/`connect` are two separate steps because Android's Wireless debugging
screen shows two separate addresses — a one-time pairing address/code, and a
longer-lived connect address — and they're not the same port. `create` is
Android-only (`<avdName>` cannot start with `-` — the CLI catches `--` locally
and the API rejects any leading `-`; for iOS simulators, use
`POST /api/devices` or control-socket `device.create` with
`{ platform: "ios", udid }`). `pair` doesn't
create a device row (see the `devices` table bullet above); `connect` does,
and is the `kind: "physical"` counterpart to `create`. `pair-and-connect`
(added in issue #1378) collapses both steps into one CLI call and is the
text-equivalent of the Devices view's "Pair a phone" flow — supply `--discovery-id`
(use `mullion device discovered` to find one) to drive pair+connect from a
cached mDNS entry (`--connect-address` there is optional, only needed to
override the cached connect port when mDNS reached the wrong transport), or
`--pairing-address` to type both ports by hand (`--connect-address` is
required in that mode — there's no cached entry to fall back on).

`x`/`y` (and `x1 y1 x2 y2`) are in the device's native **screen pixels** —
the same space a `screenshot` comes back in, since `tap`/`swipe` run as
`adb shell input`. This is deliberately _not_ the live stream's video-pixel
space: the panel's stream is downscaled (see "Stream tuning" above), and
`DevicePane.tsx` rescales its own mouse events into that video space before
sending them over the WebSocket.

### Screenshots for agents

Over MCP (`use_device`/`device_action`) `screenshot` returns a real image
content block, not base64 text, plus a text block with the scale (for example
"Returned 672x1496 of native 1344x2992; multiply image coordinates by 2").
The optional `maxWidth` input (pixels) defaults to **720**: the image is
box-downscaled and JPEG-encoded (pure JS — `node:zlib` + `jpeg-js`, no native
module, so it builds on Linux, macOS and the Windows agent). `maxWidth: 0`, or
a value at least the native width, returns the native PNG. `tap`/`swipe` always
take **native** pixels, so multiply coordinates read off a downscaled image by
the reported factor. `POST /api/devices/:id/action` accepts the same
`maxWidth`; without it (the CLI, the dashboard buttons) the native PNG comes
back, with `mimeType`, `width`, `height`, `nativeWidth`, `nativeHeight` next to
the base64 `screenshot`. A PNG the decoder does not handle (16-bit, palette,
interlaced) falls back to native.

Without `maxWidth` the `screenshot` field is the native PNG (base64): anything `screencap` printed
before the PNG signature (the multi-display warning) is stripped, and output
with no complete PNG is a 502 carrying the head of that output. It is always
the device's _default_ display (`screencap` without `-d`), which on a
foldable may not be the screen the user is looking at.

`tap`/`swipe`/`key`/`screenshot`/`logcat` all run as plain `adb shell`
commands against the device's live adb connection
(`Device.adbConnection`) — they work independently of whether the device's
video panel is currently open anywhere, and do **not** go through the
scrcpy control channel the live panel uses. **`text` and `clipboard` are the
two exceptions**: `routes/devices.ts` routes `text` through
`AndroidDriver.text()` (`device.controller.injectText()`) — the same scrcpy
control channel the live WS panel's own "text" input message uses
(`AndroidDriver.input` in `services/device-drivers/android.ts`) — rather than `adb shell input text`, since `injectText`
needs no shell at all. Both 400 if no scrcpy controller exists yet (a narrow
window during boot, after adb comes up but before scrcpy does) rather than
falling back to the shell.

`clipboard set` similarly calls the new `Device.setClipboard()` (which wraps
`controller.setClipboard`) — the same method the live WS panel's own
clipboard paste now calls too, so both paths keep one shared last-known-
clipboard cache up to date. `clipboard get` reads that cache
(`Device.lastClipboard`) directly — it is **not** a live `GET_CLIPBOARD`
round-trip: scrcpy only replies to that control message when
`clipboardAutosync` is disabled, and Mullion runs with it enabled (the AVD
panel's own clipboard-sync feature, #1436, depends on it). The cache is
updated from two places — the device's own autosync clipboard stream (a
device-initiated copy) and `setClipboard()` itself (a host-initiated set,
which scrcpy does not echo back through that stream) — and is a **separate**
contract from `onClipboard()`'s live-only, no-replay panel subscription
described above (issue #1251): an explicit `get` query wants the last known
value, replay included, while a panel subscriber must never have a stale
value pushed at it. It cannot see anything copied on the device before this
scrcpy session attached (issue #1476).

## 2. `mullion mcp` tools

`list_devices`, `start_device`, `stop_device` and `use_device`/`device_action`
mirror the CLI 1:1 — see `src/mcp/tools-devices.mjs` (and `src/mcp/device-use.mjs` for
`use_device`/`device_action`). Unlike control-socket tools that stay full-scope
only (`list_projects`, `create_preview`, ...), these are reachable at **session
scope**, not just full scope: a device has no "belongs to this session"
relationship to pin a session-scoped connection to the way a browser pane's
project does, so `deviceId` is always explicit, at either scope, and a
session-scoped caller is not restricted to any particular device (see
`control-socket.ts`'s own comment on `device.action` for the full reasoning).
This is what actually closes the "verify your own UI change" loop the feature
exists for — an agent inside a normal session can call these with no elevated
credential. Stop is reachable there too: it's reversible, and an agent that can
stop a device can start it again.

Four things are **full scope only**, all gated on the same "bigger blast
radius than driving a device Mullion already manages" reasoning: `device.pair`
and `device.pair-and-connect` always — `wireless.connect()` lets the caller
dial an arbitrary address, an outbound-dial/internal-network-probe primitive
the emulator path never had — `device.create` when its body sets
`kind: "physical"` (session scope still works for an ordinary emulator
`device.create`), same reasoning (see `control-socket.ts`'s own comments on
all three) — and `delete_device`/`device delete`, which drops the row
and the id that identifies its systemd scope with no undo. MCP's device
surface is narrower than the CLI's: only `list_devices` (`device list`),
`use_device`/`device_action` (`device screenshot`/`tap`/`swipe`/`text`/
`key`/`button`/`logcat`/`clipboard`/`openurl`), `start_device` (`device start`), `stop_device`
(`device stop`), and `delete_device` (`device delete`) exist as MCP tools —
`device create`, `device pair`, `device pair-and-connect`, `device connect`,
and `device discovered` have no MCP counterpart; only the CLI and REST
expose them.

## 3. REST API

`src/routes/devices.ts` — `GET/POST /api/devices`, `GET /api/devices/hosts`,
`GET /api/simulators` (`?hostId=`), `GET /api/simulators/catalog` (`?hostId=`),
`POST /api/simulators` (create one), `POST /api/devices/pair`,
`POST /api/devices/pair-and-connect`, `GET /api/devices/discovered`,
`GET/PATCH/DELETE /api/devices/:id`, `POST /api/devices/:id/start`,
`POST /api/devices/:id/stop`, `POST /api/devices/:id/action` (body:
`{action: "screenshot"|"tap"|"swipe"|"text"|"key"|"button"|"logcat"|"clipboard"|"openurl", ...}`
— `button` takes `{button: "home"|"lock"|"side"|"siri"}` on iOS and answers
400 on Android; `clipboard` additionally carries `{op: "get"}` or
`{op: "set", text, paste?}` — same shape the CLI/MCP surface forwards;
`openurl` takes `{url}`, an http(s) URL, on iOS and Android).
Every device carries a `platform` (`"android"`, the default, or `"ios"`) and a
`udid` (an iOS Simulator's identifier, null for Android); `kind`, `avdName`,
`serial` and `port` stay Android-shaped. `POST /api/devices` takes each
platform's own fields only: a non-null `udid` is refused for an Android device, and
`kind: "physical"`, `avdName` and `address` are refused for an iOS one. For `platform: "android"` (`kind: "emulator"`), `POST /api/devices` rejects any
`avdName` starting with `-` before host lookup and checks that `avdName`
exists in the target host's AVD list (`getAvdHost(app, hostId).listAvds()`,
both local and remote). For
`platform: "ios"`, `POST /api/devices` checks that the target host reports
`"ios"` in its `platforms` (and that the `udid` exists in that host's
`/api/simulators` / `/internal/simulators` list), and rejects a duplicate
active row for the same `udid` with 409. Rows from before the columns existed
read back as `android`.
Lifecycle: `POST /:id/start` flips a stopped row
back to `active` and runs `getOrCreate()` so something is actually running
behind it. Errors: 400 when `getOrCreate()` throws — synchronously, so a
stopped row is reverted to `killed` and never left "active" with nothing
behind it; a physical row's adb connect failure is fire-and-forget inside
`getOrCreate()`, so like a physical `POST /api/devices` it surfaces on the
device's own live error instead of as a 400 here — 409 when
another **active** physical row already owns this row's address — the same
one-active-row-per-adb-address guard create, pair-and-connect and PATCH apply
(issue #1350) — and 404 for a row that no longer exists. Start also re-reads
the row after `getOrCreate()` resolves, because that call awaits and a whole
`DELETE` or `/stop` can land while it is in flight: the later write wins, and
the scope that was just made is torn back down with it (404 for the deleted
row, 409 "device was stopped while starting" for the stopped one), so neither
race can leave a scope running where no control can reach it. `POST /:id/stop`
flips the row to `killed` and tears the live process/scope down, **keeping
the row** — the reversible half; `DELETE /:id`
is the irreversible one, tearing the live thing down first and then **removing
the row** (two-phase: if teardown throws it returns 500 and keeps the row,
marked `killed`, so the deletion never reports success for something still
half-alive). `POST /api/devices` takes either
`{avdName, projectId?, name?}` (emulator) or `{kind: "physical", address,
projectId?, name?}` (physical); `POST /api/devices/pair` takes `{pairingAddress, pairingCode, hostId?}` and
creates no row.
`POST /api/devices/pair-and-connect` (issue #1378) takes either
`{discoveryId, pairingCode, connectAddress?, name?, hostId?}` (drives pair+connect
from the cached mDNS snapshot returned by `GET /api/devices/discovered` for that
same `hostId` — a `discoveryId` only resolves against the host it was listed from)
or `{pairingAddress, connectAddress, pairingCode, name?, hostId?}` (manual fallback
for networks where mDNS doesn't reach — both ports must be supplied). It
inserts the row first (sync collision guard → 409 if an active physical
row on that host already owns the same connect address), then awaits pair() — a wrong
code rolls the insert back and returns 400 so an immediate retry re-pairs
instead of hitting 409 — then kicks off connect fire-and-forget and
returns 201. Connect failures after that surface asynchronously via the
device's own `status`/`error`, not as a 400 from this endpoint. `GET /api/devices/discovered` (with optional `?hostId=`) returns the current mDNS snapshot
(an empty array when `DEVICE_DISCOVERY_ENABLED=false` or nothing has been
advertised; `400` for an unknown or outdated host and `503` when the target agent
is unreachable). `PATCH /api/devices/:id`
(issue #1347) takes `{address}` and is **physical-only** (an emulator's
`serial` is synthesized from its own `port` column, not user-supplied) — it
rewrites the row's `serial` in place (keeping `id`/`name`/`projectId`/
history) and reconnects at the new address, tearing down any existing live
`Device` first so a stale connection at the old address can't linger. It is
**physical-only, any status** — a stopped phone is exactly when Android has
rotated its connect port, so the address stays editable there, and editing a
stopped row persists the new `serial` without implicitly starting the device.
An active row whose new address is already owned by another active row is a 409. No CLI/MCP
counterpart: `wireless.connect()` on an arbitrary caller-supplied address is
the same "bigger blast radius" outbound-dial primitive `device.create`
(`kind: "physical"`) and `device.pair` are already gated `["full"]`-scope
only for (see `src/plugins/control-socket.ts`'s own comments on both) — a
control-socket `device.update` op would need that same gate plus its own
review, descoped here as a REST/Settings-only feature (issue #1347 named
Settings → Devices explicitly). The control-socket ops above are thin
wrappers over these same routes (`injectAndShape`), same "CLI/MCP piggyback
on the REST layer" pattern the browser automation ops use.

## 4. AVD provisioning

Gated by `DEVICE_ENABLED` like everything else above, plus two more
`DEVICE_*` config vars this half of the feature needs on top of it:
`DEVICE_AVDMANAGER_PATH` (the `avdmanager` binary from the SDK's
cmdline-tools) and `DEVICE_ANDROID_SDK_ROOT` (the SDK root, for scanning
installed system images). Both empty by default, same "not configured"
posture as `DEVICE_ADB_PATH`/`DEVICE_EMULATOR_PATH` — see
[`configuration.md`](configuration.md).

This is provisioning state on the host's **SDK install**, not a `devices`
DB row — `src/services/avd-manager.ts` is the counterpart to
`device-manager.ts`'s _running_ half, and deliberately lives in its own
route module, `src/routes/avds.ts` (the "one file per route module"
convention `devices.ts`'s own header documents). **Creating an AVD here
does not create a `devices` row** — a user still adds a device for it
afterward via `POST /api/devices {avdName}` (§3 above), the same way
`kind: "emulator"` has always worked. The four endpoints below accept an
optional `hostId` (`?hostId=` on the GETs, `hostId` in the `POST /api/avds`
body) and dispatch through `getAvdHost` (`src/services/avd-host.ts`) to the
agent's `/internal/avds`, `/internal/system-images`, and
`/internal/device-profiles` routes (`src/routes/internal-avds.ts`), forwarding
agent refusals via `forwardHostRequestError`, translating an old agent's 404
into a 400 that names the host, and answering 503 when the host is unreachable.

- **`GET /api/avds`** — `avdmanager list avd`, parsed from its `Name:` lines.
  This is what feeds the "Create an emulator" flow's "Virtual device"
  picker (and its "+ New AVD" sub-form for provisioning a fresh one).
- **`GET /api/device-profiles`** — `avdmanager list device`, parsed from its
  `id: N or "..."` lines (the token `-d` actually accepts, not the
  human-readable `Name:` line below it, which can contain spaces/parens
  `-d` doesn't take verbatim). The profile list comes from the
  `nexus.xml` bundled inside the installed cmdline-tools' own sdklib jar,
  so its freshness is bounded by **that** package's version — cmdline-tools
  12.0 tops out at Pixel 7, while cmdline-tools 22.0 and newer add the
  Pixel 8/9/10 family (`pixel_10a` arrives in 23.0). A host missing those
  profiles should upgrade in place: `sdkmanager "cmdline-tools;latest"`
  (with `--sdk_root=<root>` if your sdkmanager needs it), re-point
  `DEVICE_AVDMANAGER_PATH` / `DEVICE_SDKMANAGER_PATH` at
  `<root>/cmdline-tools/latest/bin/…` if they name a versioned bin dir,
  then restart Mullion.
- **`GET /api/system-images`** — lists system images **already installed**
  on this host, by scanning `<sdkRoot>/system-images/<api>/<tag>/<abi>/`
  directly on disk rather than shelling out to `avdmanager`/`sdkmanager` —
  measured empirically: `sdkmanager --list_installed` performs a remote
  repository fetch even for already-installed packages, and `--offline` is
  rejected alongside that flag, making it unusable for a route that just
  fills a dropdown. The three path segments under `system-images/` **are**
  the `-k`/`--package` value `avdmanager create avd` expects
  (`system-images;<api>;<tag>;<abi>`), so no separate package-id registry is
  needed; each leaf directory's `source.properties` is read for
  enrichment-only display fields (API level, tag, ABI) that fall back to
  `null` — never dropping the image — if that file is missing or corrupt.
- **`POST /api/avds`** — `{name, systemImage, deviceProfile, sdcardSize?, ramSize?, dataPartitionSize?}` →
  `avdmanager create avd -n <name> -k <systemImage> -d <deviceProfile>`
  and, when `sdcardSize` is set, `--sdcard <size>` (`-c` is the same flag; the long form is what we pass).
  `name` is allowlisted against avdmanager's own accepted charset
  (alphanumerics, `.`, `_`, `-`); `systemImage`/`deviceProfile` are
  allowlisted against what `GET /api/system-images`/`GET /api/device-profiles`
  themselves just reported for this host, not regex-validated — strictly
  stronger, and free, since that data is already being fetched to populate
  the picker that produced these values in the first place. Always passes
  `-d` (suppresses avdmanager's "create a custom hardware profile?" prompt)
  and closes the child's stdin immediately, so any _other_ prompt it might
  ask (e.g. re-creating an existing name without `--force`, which this route
  deliberately never passes) fails fast on EOF instead of hanging until the
  route's own timeout. A name collision therefore surfaces as a clear
  "already exists" error rather than silently overwriting an existing AVD.
  The three hardware fields are optional. Blank means avdmanager's own
  defaults. `sdcardSize` is a size with a unit (`512M`, `2G`; 16M–128G).
  `ramSize` is megabytes (`2048`, `2048M`, or `2G`; 128–16384) and is written
  to `hw.ramSize` in that AVD's `config.ini`. `dataPartitionSize` (`6G`,
  `800M`; 64M–512G) is written to `disk.dataPartition.size`. Those two keys
  are the only ini keys Mullion will write, and only into the `.avd`
  directory `avdmanager list avd` reports for this name. A bad size is
  rejected before `create` runs. If create succeeds but the ini cannot be
  patched, the response is still 201, with a `warning`: the AVD exists
  (with avdmanager's defaults for whatever was not written), so the UI
  selects it instead of inviting a retry that would hit "already exists".

### System image management (issue #1348)

Gated by `DEVICE_SDKMANAGER_PATH` (the `sdkmanager` binary from the SDK's
cmdline-tools), which follows the same "empty means not configured" posture
as the other `DEVICE_*_PATH` vars.

Settings → Devices → **SDK system images** is this layer's UI: four filters
AND together to narrow the list client-side (issue #1386) — an
installed-status segmented control ("All" / "Not installed" / "Installed"),
a variant dropdown, an API-level dropdown, and a free-text search box — and
each row offers Install/Uninstall. A license rejection from an install
attempt (the `{type: "error", code: "license"}` frame below) automatically
opens a licenses modal that drives the `/ws/sdk-licenses` acceptance flow
below for you, then retries the failed install once accepted.

- **`GET /api/system-images/available`** — runs `sdkmanager --list` against
  Google's repository, parses the tabular output into structured objects
  (`{packagePath, apiLevel, tag, tagDisplay, abi, installed}`), auto-filters
  by host ABI (`process.arch` → Android ABI mapping), and marks
  which are already installed locally. The parser accepts both stdout
  dialects: the classic Java sdkmanager (`Available Packages:` header,
  pipe-delimited columns, `system-images;…` semicolon paths) and the newer
  Android CLI under the sdkmanager deprecation shim (cmdline-tools ≥ ~23,
  lowercase `Available packages:`, space-aligned columns,
  `system-images/…` slash paths — normalized to semicolons at parse time).
  Results are cached in-memory for 5 minutes to avoid repeated network
  fetches. Returns 400 if `sdkmanager --list` times out (60s) or fails.
- **`/ws/system-image-install`** — WebSocket endpoint for install/uninstall
  operations. Accepts `{type: "install"|"uninstall", packagePath}` messages.
  Validates `packagePath` against the allowlist from `GET /api/system-images/available`
  before spawning the subprocess. Streams `{type: "progress", message}` lines
  from `sdkmanager --install`/`--uninstall` stdout, and `{type: "done"}` or
  `{type: "error", message, code?}` on completion. The optional `code` field
  is set to `"license"` when the failure is a license rejection — the frontend
  uses this to open the accept-licenses modal. Only one SDK operation at a time
  is allowed (concurrent requests get rejected with `{type: "error"}`).
- **`/ws/sdk-licenses`** — WebSocket endpoint for license acceptance.
  Accepts `{type: "accept-licenses"}` messages. Runs `yes | sdkmanager --licenses`
  on the host, streams progress lines, and reports done/error. Feeds stdin
  reactively (one `y\n` per `: ` prompt line, plus an initial `y\n` for the
  non-prompt "Review licenses" header) so it handles any number of pending
  licenses. Matches the exact stdout line `/^All SDK package licenses accepted\b/`
  for the success heuristic — not a loose `includes("accepted")` — and uses
  `armKillEscalation` (30 s) to prevent a hung process from latching the
  global SDK-operation lock.
- **`GET /api/sdk-licenses/status`** — returns `{pending: true}`. The license
  acceptance check is conservative: we can't know which hashes a fresh SDK
  requires without actually running `sdkmanager --licenses`, so the endpoint
  always reports licenses as potentially pending. The `acceptLicenses` call is
  idempotent — a fast no-op when licenses are already accepted.

All four endpoints accept an optional `?hostId=` query parameter (issue
#3299): for an agent host, the GET routes dispatch through `getAvdHost` and the
WebSockets proxy over `RemoteHostClient.avds` (outbound channel stream kinds
`system-image-install` and `sdk-licenses`) to the agent's install/license
handlers. The SDK-operation lock is per-host, and a closing browser socket does
not cancel an in-flight install on the agent (the lock is released when
`sdkmanager` exits).
