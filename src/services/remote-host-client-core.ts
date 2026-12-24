import type { AgentProtocolInfo } from "../shared/agent-protocol.js";
import type { FastifyInstance } from "fastify";
import type { WebSocket as NodeWebSocket } from "ws";
import type { HostTransport } from "./agent-channel-tunnel.js";
import { openStreamOnTransport } from "./agent-channel-streams.js";
import {
  AGENT_CHANNEL_SLOT_WAIT_GRACE_MS,
  AGENT_CHANNEL_SLOT_WAIT_MS,
  AGENT_CHANNEL_STREAMS_OPERATION,
  type AgentChannelStreamKind,
} from "../shared/agent-channel.js";
import { trackHostRequest } from "./host-holds.js";
import { isHostBusyError } from "./remote-host-errors.js";
import { createGitClient, type GitClient, type GitRequest } from "./remote-host-git.js";
import { createBrowserClient, type BrowserClient } from "./remote-host-browser.js";
import { createAvdsClient, type AvdsClient } from "./remote-host-avds.js";
import { createDevicesClient, type DevicesClient } from "./remote-host-devices.js";
import { createStreamsClient, type StreamsClient } from "./remote-host-streams.js";
import { createPreviewsClient, type PreviewsClient } from "./remote-host-previews.js";
import { createFilesClient, type FilesClient } from "./remote-host-files.js";
import { createSessionsClient, type SessionsClient } from "./remote-host-sessions.js";
import { createConfigClient, type ConfigClient } from "./remote-host-config.js";

export {
  HostOutcomeUnknownError,
  HostRequestError,
  HostUnreachableError,
} from "./remote-host-errors.js";
import { RemoteHostTransport } from "./remote-host-transport.js";
import type { SessionEnvInfo } from "./user-shell-env.js";
import { XCODE_PROBE_WORST_CASE_MS } from "./xcode-probe-budget.js";

export type {
  AgentConfig,
  OpenAttachOptions,
  RemoteWaitOutputResult,
  SessionTarget,
  SpawnResult,
  SpawnSessionOptions,
} from "./remote-host-client-types.js";

// One HTTP+WS client per remote "agent" host (issue #26), talking to its
// token-gated /internal/* API (src/routes/internal.ts). Every request sets
// `Authorization: Bearer <token>`; a bearer WS header (not a query-string
// token) is only settable via the `ws` package's client, not the global
// WebSocket — see test/helpers/internal-routes.ts (`waitForNodeWsOutcome`).

// A network blip must never read as "the agent said no sessions are alive"
// (landmine #1 — an unreachable host's sessions must be skipped, not
// flipped to exited) — every call below throws HostUnreachableError rather
// than returning a default/empty payload on network failure or timeout.
const REQUEST_TIMEOUT_MS = 5_000;

// Issue #1721 / roadmap 8.7 — the CAPACITY call's own budget, shorter
// than the default on purpose. Capacity is ADVISORY input to a placement
// policy, while the health ping next to it decides a verdict; the sweep
// awaits the capacity call after the ping, so a hung capacity route would
// otherwise add its own timeout to this host's turn and, with the sweep's
// per-host reentrancy guard, push this host's NEXT health update out. Two seconds is generous for a reading of four numbers on
// the far end of a LAN.
const CAPACITY_REQUEST_TIMEOUT_MS = 2_000;

// Issue #3511 — the capabilities call's own budget: the agent's Xcode probe
// may legitimately take its worst case (every step timing out, retried once)
// before it answers, and a cold cache on a loaded Mac is slower than the 5 s
// default by definition. host-agents.ts reads it off the critical path, so a
// long wait does not hold up the agent list or the protocol handshake.
export const CAPABILITIES_REQUEST_TIMEOUT_MS = XCODE_PROBE_WORST_CASE_MS + 10_000;

// Test-only knob (issue #1634): a full local `make test` runs hundreds of real
// Fastify servers in parallel, and the multi-host integration tests make REAL
// loopback round trips whose 5s budget the resulting event-loop lag can blow
// through. This widens only the DEFAULT budget (not any call's own explicit
// one) and returns a restore function; production code never calls it, so
// the user-facing "how long before an unreachable host is reported as such"
// value stays REQUEST_TIMEOUT_MS.
let defaultRequestTimeoutMs = REQUEST_TIMEOUT_MS;
// The capacity call's own budget (see CAPACITY_REQUEST_TIMEOUT_MS). Kept as
// its own variable so the test override below can widen it too: the knob
// exists because this host's parallel suite blows real budgets, and a test
// that exercises a slow capacity route needs the SAME escape hatch every
// other call site has.
let capacityRequestTimeoutMs = CAPACITY_REQUEST_TIMEOUT_MS;
export function overrideDefaultRequestTimeoutForTests(ms: number): () => void {
  // AbortSignal.timeout throws on NaN/negative and a value above 2^31-1 only
  // warns and clamps to 1ms (every request would abort instantly) — refuse
  // both rather than invert the intent.
  if (!Number.isFinite(ms) || ms <= 0 || ms > 2 ** 31 - 1) {
    throw new RangeError(`request timeout override must be in (0, 2^31-1] ms, got ${ms}`);
  }
  const previous = defaultRequestTimeoutMs;
  const previousCapacity = capacityRequestTimeoutMs;
  defaultRequestTimeoutMs = ms;
  // The capacity call has its own (shorter) budget, so it needs the same
  // escape hatch — otherwise a test that needs a slow capacity route to
  // answer would have no way to say so.
  capacityRequestTimeoutMs = ms;
  return () => {
    defaultRequestTimeoutMs = previous;
    capacityRequestTimeoutMs = previousCapacity;
  };
}

// Issue #3515 — the heartbeat's hard bound on one host's probe and capacity
// read. Each call already has its own timeout, but a channel request does not
// charge the wait for a free slot to it, and a call that never settles (a bug,
// not a slow host) must not be able to stall the sweep: the bound is the
// call's own budget plus the slot wait plus a margin, so it only fires when
// the call's own bounds failed. Derived from the live budgets so the test
// override that widens them widens these too.
const HEARTBEAT_DEADLINE_MARGIN_MS = 5_000;
export function heartbeatProbeDeadlineMs(): number {
  return (
    defaultRequestTimeoutMs +
    AGENT_CHANNEL_SLOT_WAIT_MS +
    AGENT_CHANNEL_SLOT_WAIT_GRACE_MS +
    HEARTBEAT_DEADLINE_MARGIN_MS
  );
}
export function heartbeatCapacityDeadlineMs(): number {
  return (
    capacityRequestTimeoutMs +
    AGENT_CHANNEL_SLOT_WAIT_MS +
    AGENT_CHANNEL_SLOT_WAIT_GRACE_MS +
    HEARTBEAT_DEADLINE_MARGIN_MS
  );
}

// The preview forward's own budget (PREVIEW_REQUEST_TIMEOUT_MS) lives with
// the previews facet, in remote-host-previews.ts; the git and worktree calls'
// budgets live with the git facet, in remote-host-git.ts.

export class RemoteHostClient {
  // Addressing, signing, SSRF pinning and the credential state (token / session
  // secret) live in the transport (remote-host-transport.ts); every fetch site
  // below takes its dispatcher and signature headers from it.
  private readonly transport: RemoteHostTransport;
  private readonly hostId: string;
  // The app, for opening streams over the outbound channel (#2571).
  private readonly channelApp?: FastifyInstance;

  constructor(opts: {
    hostId: string;
    resolveTransport?: (operation?: string) => HostTransport;
    isApproved?: () => boolean;
    channelApp?: FastifyInstance;
  }) {
    this.hostId = opts.hostId;
    this.transport = new RemoteHostTransport(opts);
    this.channelApp = opts.channelApp;
    this.avds = createAvdsClient({
      request: this.boundRequest,
      openChannel: (kind, identity, query) => this.channelStream(kind, identity, query),
    });
    this.browser = createBrowserClient({
      request: this.boundRequest,
      openChannel: (kind, identity, query) => this.channelStream(kind, identity, query),
    });
    this.previews = createPreviewsClient({
      transport: this.transport,
      openChannel: (kind, identity, query) => this.channelStream(kind, identity, query),
    });
    this.files = createFilesClient({
      request: this.boundRequest,
      hostId: this.hostId,
      requestTransport: () => this.requestTransport(),
    });
    this.git = createGitClient({
      request: this.boundRequest,
      hostId: this.hostId,
      requestTransport: () => this.requestTransport(),
    });
  }

  /**
   * How this host is reached for a request/response exchange (#2451, #2620);
   * see RemoteHostTransport.requestTransport.
   */
  private requestTransport(): HostTransport {
    return this.transport.requestTransport();
  }

  private request<T>(
    path: string,
    init?: RequestInit,
    timeoutMs: number = defaultRequestTimeoutMs,
  ): Promise<T> {
    // Issue #4351 — the one place changing requests are counted and held back.
    return trackHostRequest(this.hostId, init?.method ?? "GET", path, init?.body, () =>
      this.transport.request<T>(path, init, timeoutMs),
    );
  }

  // `request`, bound, for the facet modules (remote-host-git.ts, remote-host-devices.ts, remote-host-browser.ts, remote-host-streams.ts, remote-host-files.ts, remote-host-sessions.ts, remote-host-config.ts).
  private readonly boundRequest: GitRequest = (path, init, timeoutMs) =>
    this.request(path, init, timeoutMs);

  readonly avds: AvdsClient;

  readonly devices: DevicesClient = createDevicesClient({
    request: this.boundRequest,
    openChannel: (kind, identity, query) => this.channelStream(kind, identity, query),
  });

  readonly browser: BrowserClient;

  readonly streams: StreamsClient = createStreamsClient({
    openChannel: (kind, identity, query) => this.channelStream(kind, identity, query),
  });

  /**
   * The previews facet (issue #3289 / #3304): the preview HTTP forward and
   * the two preview WebSocket kinds. Built in the constructor rather than in
   * a field initializer because it takes the transport itself — its bearer
   * token, its signature headers and its SSRF pinning — and the transport is
   * built there; a field initializer would run before it exists.
   */
  readonly previews: PreviewsClient;

  /**
   * The files facet (issue #3289 / #3622): the project file editor, the
   * streamed upload/download, the scaffold's bulk read/write/scan and the
   * folder picker's directory listing. Built in the constructor because the
   * streamed transfers take the host id, which is set there.
   */
  readonly files: FilesClient;

  /**
   * The sessions facet (issue #3289 / #3623): spawn, live status, liveness
   * and terminate, the calls into a live session (prompt, output wait,
   * scrollback, transcript, uploads, gates), and Task Master's agent-side
   * calls (task worktrees, task files, generation turns, setup recipes). It
   * owns the bulk live-status cache and the host-down cooldown.
   */
  readonly sessions: SessionsClient = createSessionsClient({ request: this.boundRequest });

  /**
   * The config facet (issue #3289 / #3624): the agent's config, project-roots
   * override, capacity and updates, discovery, launchers, the dock (controls,
   * config file, port probe, Docker services, dev-server port/status, branch
   * preview port), agent rules, skills, the terminal palette and the agent
   * bundle. The capacity budget is read per call, so the test override still
   * widens it.
   */
  readonly config: ConfigClient = createConfigClient({
    request: this.boundRequest,
    capacityTimeoutMs: () => capacityRequestTimeoutMs,
  });

  /**
   * The git facet (issue #3289 / #3625): git reads, branch ops, worktrees,
   * task git (base ref, push, WIP commit, stale resync) and clone. It owns
   * the shared git-status / git-diff read cache (#2991), one per client.
   */
  readonly git: GitClient;

  // Issue #2306 — an agent build without the route answers 404 (unknown).
  detectCapabilities = (): Promise<{ capabilities: string[] }> =>
    this.request("/internal/capabilities", undefined, CAPABILITIES_REQUEST_TIMEOUT_MS);

  // Issue #3156 — the session environment summary; 404 on an older agent.
  detectSessionEnv = (): Promise<SessionEnvInfo> => this.request("/internal/session-env");

  // Issue #2248 — the protocol handshake; an agent build without it answers 404.
  detectProtocol = (): Promise<AgentProtocolInfo> => this.request("/internal/protocol");

  /** Issue #2571 — a stream over the outbound channel (see openStreamOnTransport). */
  private channelStream(
    kind: AgentChannelStreamKind,
    identity: string,
    query?: Record<string, string>,
  ): NodeWebSocket {
    this.transport.assertApproved();
    const transport = this.transport.resolveTransport?.(AGENT_CHANNEL_STREAMS_OPERATION);
    return openStreamOnTransport(this.channelApp, transport, kind, identity, query);
  }

  /** Best-effort reachability probe for the Settings hosts panel's "test
   * connection" action. */
  async ping(): Promise<boolean> {
    return (await this.probe()) !== "down";
  }

  /** ping() with "busy" (channel up, saturated) kept apart for the heartbeat. */
  async probe(): Promise<"ok" | "busy" | "down"> {
    const transport = this.requestTransport();
    // Issue #3441 — an unapproved host receives no /internal/* requests, but
    // its channel connection still keeps its row online while pending.
    if (!this.transport.isHostApproved()) {
      return transport.kind === "channel" ? "ok" : "down";
    }
    if (transport.kind !== "channel") return "down";
    // Saturated (transfers/previews hold slots) is busy, not down; the
    // heartbeat bounds how long that may last.
    return this.request("/internal/protocol", { method: "GET" }, defaultRequestTimeoutMs).then(
      () => "ok",
      (err: unknown) => (isHostBusyError(err) ? "busy" : "down"),
    );
  }

  // Cookie profiles are primary-only state (see routes/browser-cookies.ts's
  // own comment) — there is no list/import/upload/delete dispatch to an
  // agent at all, so this class carries no methods for them (issue #522;
  // the agent-side routes these used to call always 500'd, since an agent
  // has no app.db to satisfy them).
}
