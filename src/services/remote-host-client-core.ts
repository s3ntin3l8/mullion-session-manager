import type { AgentProtocolInfo } from "../shared/agent-protocol.js";
import type { TerminalPalette } from "./terminal-query-reply.js";
import type { GitIdentity } from "./git-env.js";
import type { WorktreeIncludeOpts } from "./worktree-include.js";
import type { FastifyInstance } from "fastify";
import type { WebSocket as NodeWebSocket } from "ws";
import type { HostCapacityReport } from "./host-capacity.js";
import type { CloneResult } from "./git-clone.js";
import type { DiscoveredCandidate, Launcher, DockControl } from "./project-config.js";
import type { AgentRuleTarget } from "./agent-rules.js";
import type { DockConfigReadResult } from "./dock-config.js";
import type { SkillInfo, SkillAgent } from "./skills.js";
import type { DetectedAgent } from "./agent-detect.js";
import type { GitHubRepoRef } from "./git-remote.js";
import type { GitStatusResult } from "./git-status.js";
import type { GitBranchInfo, GitWorktreeInfo } from "./git-refs.js";
import type { GitDiffStats } from "./git-diff.js";
import type { CommitDetail, CommitLogEntry } from "./git-log.js";
import type { UpdateStatus, ApplyUpdateBody } from "./update-apply.js";
import type { HostTransport } from "./agent-channel-tunnel.js";
import { openStreamOnTransport } from "./agent-channel-streams.js";
import {
  AGENT_CHANNEL_SLOT_WAIT_GRACE_MS,
  AGENT_CHANNEL_SLOT_WAIT_MS,
  AGENT_CHANNEL_STREAMS_OPERATION,
  type AgentChannelStreamKind,
} from "../shared/agent-channel.js";
import { HostRequestError, isHostBusyError } from "./remote-host-errors.js";
import * as git from "./remote-host-git.js";
import * as dock from "./remote-host-dock.js";
import * as docker from "./remote-host-docker.js";
import { createBrowserClient, type BrowserClient } from "./remote-host-browser.js";
import { createAvdsClient, type AvdsClient } from "./remote-host-avds.js";
import { createDevicesClient, type DevicesClient } from "./remote-host-devices.js";
import { createStreamsClient, type StreamsClient } from "./remote-host-streams.js";
import { createPreviewsClient, type PreviewsClient } from "./remote-host-previews.js";
import { createFilesClient, type FilesClient } from "./remote-host-files.js";
import { createSessionsClient, type SessionsClient } from "./remote-host-sessions.js";

export {
  HostOutcomeUnknownError,
  HostRequestError,
  HostUnreachableError,
} from "./remote-host-errors.js";
import type { AgentConfig } from "./remote-host-client-types.js";
import { RemoteHostTransport } from "./remote-host-transport.js";
import type {
  CheckoutWorktreeResult,
  ClearOrphanedTaskWorktreeResult,
  ClearStalePreviewWorktreeResult,
  CommitWipChangesResult,
  ResyncStaleWorktreeResult,
  CreateWorktreeResult,
  PruneWorktreesResult,
  RemoveIfCleanResult,
  RemoveListedWorktreeResult,
} from "./git-worktree.js";
import type { DeleteBranchResult } from "./git-branch-delete.js";
import type { GitPullResult } from "./git-pull.js";
import type { GitBranchOpResult } from "./git-branch-ops.js";
import type { CloneHealth, RepairOutcome, RepairPlan } from "./git-doctor.js";
import type { PushResult } from "./git-push.js";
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

// Issue #3524 — the agent-list call's own budget. On a cold cache the agent's
// `/internal/agents` first waits on the interactive-PATH resolve
// (user-shell-env.ts: 10 s by default, plus its 2 s kill escalation) and then
// on the login-shell probes (login-shell.ts: 5 s each, run in parallel), so
// the 5 s default would time the primary out of exactly the read that
// recovers a slow rc. An agent configured with a longer
// SESSION_ENV_RESOLVE_TIMEOUT_MS can still outlast this; the read then keeps
// its previous answer and the next one hits the warm cache.
export const AGENTS_REQUEST_TIMEOUT_MS = 20_000;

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

// Issue #2991 — the dashboard's git-status / git-diff batches ask the agent for
// the same (cwd[, base]) once per session and once per open tab. A successful
// read is shared for this long, and concurrent misses join one request. Kept
// under the dashboard's 4 s live-refresh tick so a single tab still sees a new
// read every tick; `fresh` reads (the push / workflow gates) bypass it.
const GIT_READ_CACHE_TTL_MS = 3_000;

// The preview forward's own budget (PREVIEW_REQUEST_TIMEOUT_MS) lives with
// the previews facet, in remote-host-previews.ts.

// #484 — the four new task-git proxy calls each wrap an agent-side git
// shell-out with its own timeout (git-push.ts/git-refs.ts/git-status.ts/
// git-worktree.ts), every one of which is already well above
// REQUEST_TIMEOUT_MS's 5s. Without an override here, this client would
// raise HostUnreachableError while the agent's own git call is still
// running — e.g. reporting push-failed on a branch that actually landed.
// Each constant below is the agent-side budget plus headroom, following the
// same "real, non-error delay this proxy must not preempt" reasoning as
// the previews facet's PREVIEW_REQUEST_TIMEOUT_MS (remote-host-previews.ts)
// and the sessions facet's UPLOAD_REQUEST_TIMEOUT_MS (remote-host-sessions.ts).
/** git-push.ts's GIT_TIMEOUT_MS is 120s (one `git push`, raised from 30s so
 * `--no-verify` doesn't have to also budget for a target repo's own
 * pre-push hook — see that file's header comment). Kept in lockstep with
 * that constant on purpose: falling behind it here is exactly the failure
 * mode this whole block's own comment warns against — reporting
 * push-failed/host-unreachable on a remote push that's still legitimately
 * running. */
const GIT_PUSH_REQUEST_TIMEOUT_MS = 140_000;
/** git-refs.ts's GIT_TIMEOUT_MS is 10s, and resolveDefaultBaseRef can run up
 * to 4 sequential git calls (fetch, symbolic-ref, 2x rev-parse candidates)
 * before this route's own resolveCommitSha adds a 5th. */
const GIT_BASE_REF_REQUEST_TIMEOUT_MS = 60_000;

// Issue #345 — a dock-preview worktree's checkout/force-remove/sync
// (`git worktree add`/`remove --force`/`reset --hard`) can take longer than
// REQUEST_TIMEOUT_MS's 5s on a large repo — the agent's own runGit already
// allows 15s (GIT_TIMEOUT_MS, git-worktree.ts) per invocation before it
// gives up. checkoutBranchWorktree (prune, then add) and removeWorktree
// (remove, then prune) each run TWO sequential runGit calls agent-side —
// worst case 2×15s = 30s BEFORE the agent even replies, so this timeout
// needs real headroom beyond that, not just beyond a single 15s call
// (Hermes review, this PR — the original 30s left zero headroom and could
// abort a request the instant before the agent's response arrived,
// orphaning a real worktree the primary never tracked: an unrecoverable
// leak, same class as the accepted restart-leak limitation). 45s gives 15s
// of margin for network RTT on top of the 30s agent-side worst case.
// Distinct from the previews facet's PREVIEW_REQUEST_TIMEOUT_MS (that one
// covers the browser dev-server proxy, an unrelated "preview" — dock-preview
// worktrees are a different feature despite the name collision).
const GIT_WORKTREE_REQUEST_TIMEOUT_MS = 45_000;

// Issue #3428 — ensure-branch runs check-ref-format, rev-parse and a `git
// fetch` from origin (git-worktree.ts's runGit allows 15 s each): a slow
// remote needs more than the default, so the same budget as a branch op.
const GIT_ENSURE_BRANCH_REQUEST_TIMEOUT_MS = 60_000;

// Issue #1951 follow-up — the agent validates every root with a few stat/realpath
// calls on its own disk; a network share or a sleeping disk makes that slower
// than the default 5 s, and a timeout here would read as "host unreachable"
// for a save that may in fact have been applied.
const PROJECTS_ROOTS_REQUEST_TIMEOUT_MS = 15_000;

export class RemoteHostClient {
  // Addressing, signing, SSRF pinning and the credential state (token / session
  // secret) live in the transport (remote-host-transport.ts); every fetch site
  // below takes its dispatcher and signature headers from it.
  private readonly transport: RemoteHostTransport;
  private readonly hostId: string;
  // The app, for opening streams over the outbound channel (#2571).
  private readonly channelApp?: FastifyInstance;

  // Issue #2991: shared git-status / git-diff reads, keyed by call + cwd[+ base].
  private gitReadCache = new Map<string, { ts: number; result: unknown }>();
  private gitReadInFlight = new Map<string, Promise<unknown>>();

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
    return this.transport.request<T>(path, init, timeoutMs);
  }

  // `request`, bound, for the facet modules (remote-host-git.ts, remote-host-devices.ts, remote-host-browser.ts, remote-host-streams.ts, remote-host-files.ts, remote-host-sessions.ts).
  private readonly boundRequest: git.GitRequest = (path, init, timeoutMs) =>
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

  discover(): Promise<DiscoveredCandidate[]> {
    return this.request("/internal/discover");
  }

  /**
   * Issue #1951 follow-up — saves (or, with `null`, removes) this agent's
   * project-roots override. The agent answers a refusal (locked, an unsafe or
   * missing directory) as HTTP 422 `{status, error}`; an agent build too old
   * to have the route answers 404.
   */
  resolveSetProjectsRoots(roots: string[] | null): Promise<AgentConfig> {
    return this.request(
      "/internal/projects-roots",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roots }),
      },
      PROJECTS_ROOTS_REQUEST_TIMEOUT_MS,
    );
  }

  // Issue #247 / roadmap 7.4 — see internal.ts's GET /internal/config for
  // what's (and isn't — no idle timeout, no DB-backed anything) included.
  resolveConfig(): Promise<AgentConfig> {
    return this.request("/internal/config");
  }

  /**
   * Issue #1721 / roadmap 8.7 — this agent's own capacity report.
   *
   * Returns null — NOT an error — when the agent answers 404, which is what
   * an agent build that predates the route does. "This build does not
   * report capacity" and "this host is broken" are different facts, and
   * only the second one may ever affect a health verdict (see
   * host-heartbeat.ts's sweep). Every other failure (timeout, unreachable,
   * 5xx) propagates to the caller, which decides what to do with it.
   */
  async resolveCapacity(): Promise<HostCapacityReport | null> {
    try {
      return await this.request<HostCapacityReport>(
        "/internal/capacity",
        undefined,
        capacityRequestTimeoutMs,
      );
    } catch (err) {
      if (err instanceof HostRequestError && err.statusCode === 404) return null;
      throw err;
    }
  }

  // Issue #647 / roadmap 7.8 — mirrors GET /internal/updates/status; see
  // that route's own comment for why it lives under /internal/ rather than
  // the primary's /api/updates/* path.
  getUpdateStatus(): Promise<UpdateStatus> {
    return this.request("/internal/updates/status");
  }

  applyUpdate(body: ApplyUpdateBody): Promise<{ phase: string; version: string }> {
    return this.request("/internal/updates/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  resolveActions(cwd: string): Promise<Launcher[]> {
    return this.request(`/internal/actions?cwd=${encodeURIComponent(cwd)}`);
  }

  resolveDock(cwd: string): Promise<DockControl[]> {
    return this.request(`/internal/dock?cwd=${encodeURIComponent(cwd)}`);
  }

  // U4 — the client half of the dock-config write triple; see
  // routes/internal.ts's /internal/dock-config for the agent-side
  // resolveWithinRoots containment these two rely on. Deliberately a
  // separate pair from resolveDock above, not a rename/reuse of it: that
  // route returns the MERGED view (global default + Docker-discovered
  // controls), the wrong shape for an editor to read back or write through
  // (see dock-config.ts's readDockConfig doc comment).
  resolveDockConfig(cwd: string): Promise<DockConfigReadResult> {
    return this.request(`/internal/dock-config?cwd=${encodeURIComponent(cwd)}`);
  }

  writeDockConfig(cwd: string, controls: DockControl[]): Promise<DockConfigReadResult> {
    return this.request(`/internal/dock-config?cwd=${encodeURIComponent(cwd)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ controls }),
    });
  }

  // Issue #431 — the client half of the agent-rules triple; see
  // routes/internal.ts's /internal/agent-rules for the agent-side
  // containment (resolveWithinRoots) these three all rely on.
  resolveAgentRules(cwd: string): Promise<AgentRuleTarget[]> {
    return this.request(`/internal/agent-rules?cwd=${encodeURIComponent(cwd)}`);
  }

  // Issue #431, Hermes review on PR #458 — a names-only counterpart for the
  // sidebar's per-project indicator, so GET /api/projects's ruleFiles field
  // doesn't pull full file content (up to 512KB x 12 targets) for a remote
  // project on every poll — see /internal/agent-rules/exists's own comment.
  resolveExistingRuleFileNames(cwd: string): Promise<string[]> {
    return this.request(`/internal/agent-rules/exists?cwd=${encodeURIComponent(cwd)}`);
  }

  writeAgentRule(cwd: string, target: string, content: string): Promise<AgentRuleTarget> {
    return this.request(
      `/internal/agent-rules/${encodeURIComponent(target)}?cwd=${encodeURIComponent(cwd)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      },
    );
  }

  deleteAgentRule(cwd: string, target: string): Promise<void> {
    return this.request(
      `/internal/agent-rules/${encodeURIComponent(target)}?cwd=${encodeURIComponent(cwd)}`,
      { method: "DELETE" },
    );
  }

  detectAgents(): Promise<DetectedAgent[]> {
    return this.request("/internal/agents", undefined, AGENTS_REQUEST_TIMEOUT_MS);
  }

  // Issue #2306 — an agent build without the route answers 404 (unknown).
  detectCapabilities = (): Promise<{ capabilities: string[] }> =>
    this.request("/internal/capabilities", undefined, CAPABILITIES_REQUEST_TIMEOUT_MS);

  // Issue #3156 — the session environment summary; 404 on an older agent.
  detectSessionEnv = (): Promise<SessionEnvInfo> => this.request("/internal/session-env");

  // Issue #2248 — the protocol handshake; an agent build without it answers 404.
  detectProtocol = (): Promise<AgentProtocolInfo> => this.request("/internal/protocol");

  // Issue #432 — the client half of the skills-discovery triple; see
  // routes/internal.ts's /internal/skills for the agent-side resolveWithinRoots
  // containment this relies on, same as resolveAgentRules above.
  resolveSkills(cwd: string): Promise<SkillInfo[]> {
    return this.request(`/internal/skills?cwd=${encodeURIComponent(cwd)}`);
  }

  // Forwards the dashboard's resolved terminal palette so this agent can answer
  // its sessions' startup color queries (see terminal-query-reply.ts).
  async setTerminalPalette(palette: TerminalPalette): Promise<void> {
    await this.request<void>("/internal/terminal/palette", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(palette),
    });
  }

  // Issue #463 — the client half of the skills enable/disable triple; see
  // routes/internal.ts's PUT /internal/skills. Same body-only
  // {agent, name, enabled} contract as writeAgentRule above.
  writeSkillEnabled(
    cwd: string,
    agent: SkillAgent,
    name: string,
    enabled: boolean,
  ): Promise<SkillInfo> {
    return this.request(`/internal/skills?cwd=${encodeURIComponent(cwd)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent, name, enabled }),
    });
  }

  resolveGitHubRepo(cwd: string): Promise<GitHubRepoRef | null> {
    return git.resolveGitHubRepo(this.boundRequest, cwd);
  }

  /** Issue #3426 — mirrors POST /internal/dock-port-check (read-only). */
  resolveDockPortCheck(body: {
    cwd: string;
    command: string;
    devServerUrl: string | null;
  }): Promise<dock.DockPortCheckAnswer | null> {
    return dock.resolveDockPortCheck(this.boundRequest, body);
  }

  /** Issue #3427 — mirrors GET /internal/docker-services. */
  resolveDockerServices(cwd: string): Promise<docker.RemoteDockerServices> {
    return docker.resolveDockerServices(this.boundRequest, cwd);
  }

  /** Issue #3427 — mirrors POST /internal/docker-compose-action (mutating). */
  runDockerComposeAction<T>(
    cwd: string,
    service: { composeProject: string; service: string },
    action: docker.DockerComposeAction,
  ): Promise<T> {
    return docker.runDockerComposeAction<T>(this.boundRequest, cwd, service, action);
  }

  /** Issue #3427 — mirrors GET /internal/dev-server-port. */
  resolveDevServerPort(sessionIds: string[]): Promise<{ port: string | null }> {
    return docker.resolveDevServerPort(this.boundRequest, sessionIds);
  }

  resolveGitBranch(cwd: string): Promise<string | null> {
    return git.resolveGitBranch(this.boundRequest, cwd);
  }

  /** Mirrors `/internal/git-status`'s `{ isRepo, status }` shape exactly (see
   * that route's own comment) — `isRepo: false` is durable "not a repo",
   * `isRepo: true, status: null` is a transient `git status` failure on the
   * agent side. Callers must not collapse these back into a single
   * `GitStatus | null` — that's the exact ambiguity this shape exists to
   * avoid. `opts.fresh` (#484) requests the same cache-bypassing read
   * task-promote.ts's local dirty-tree gate already uses — a stale "clean"
   * result could let a push silently exclude work committed moments ago
   * (see the route's own comment). Every existing caller (sidebar
   * polls) omits it and keeps the cached read, at the default timeout. */
  resolveGitStatus(cwd: string, opts?: { fresh?: boolean }): Promise<GitStatusResult> {
    return this.sharedGitRead(`status\0${cwd}`, opts?.fresh === true, () =>
      git.resolveGitStatus(this.boundRequest, cwd, opts),
    );
  }

  /** Issue #2991: shares one agent round trip between callers asking for the
   * same read — concurrent misses join the in-flight request, and a success is
   * reused for GIT_READ_CACHE_TTL_MS. Failures are never cached. A `fresh`
   * read always goes to the agent and never joins another request or serves
   * from the cache, so the dirty-tree and workflow gates can never see a
   * shared or stale result; its success is still written, so it also refreshes
   * what the next cached caller sees (the local getGitStatus does the same). */
  private sharedGitRead<T>(key: string, fresh: boolean, fetch: () => Promise<T>): Promise<T> {
    const remember = (result: T): T => {
      const ts = Date.now();
      for (const [k, v] of this.gitReadCache) {
        if (ts - v.ts >= GIT_READ_CACHE_TTL_MS) this.gitReadCache.delete(k);
      }
      this.gitReadCache.set(key, { ts, result });
      return result;
    };
    if (fresh) return fetch().then(remember);
    const hit = this.gitReadCache.get(key);
    if (hit && Date.now() - hit.ts < GIT_READ_CACHE_TTL_MS) {
      return Promise.resolve(hit.result as T);
    }
    const inFlight = this.gitReadInFlight.get(key);
    if (inFlight) return inFlight as Promise<T>;
    const run = fetch()
      .then(remember)
      .finally(() => {
        this.gitReadInFlight.delete(key);
      });
    this.gitReadInFlight.set(key, run);
    return run;
  }

  /** Local branches + worktrees (issue #162), plus remote-tracking branches
   * (issue #271's base-ref picker) for a remote-hosted project's Source Control —
   * same reasoning as resolveGitStatus above. `detail` (issue #442) mirrors
   * the public route's `?detail=1` — omitted (not `&detail=0`) when falsy,
   * matching every other optional query param in this file. */
  resolveGitBranches(
    cwd: string,
    detail?: boolean,
  ): Promise<{
    branches: GitBranchInfo[];
    worktrees: GitWorktreeInfo[];
    remoteBranches: string[];
    // Issue #271 follow-up — absent on an older agent build that predates
    // this field (same degradation convention as the rest of this file's
    // optional response fields); `null` when the agent resolved it and
    // found no usable default. Both cases mean "the caller should fall
    // back to the current branch."
    defaultBranch?: string | null;
  } | null> {
    return git.resolveGitBranches(this.boundRequest, cwd, detail);
  }

  /** Creates a worktree on this agent's own filesystem (issue #271's
   * launcher-toggle/promote flows) — mirrors /internal/git-worktree's
   * `{cwd, baseRef, seed, branchName?}` -> `CreateWorktreeResult` shape
   * (issue #677: `{created, path?, branch?, reason?, detail?}`, not a bare
   * `{path, branch} | null`). Unlike the read-only git methods above, a
   * `created: false` result here isn't folded into an empty/absent value by
   * the caller — it means creation genuinely failed and the caller
   * (session-lifecycle.ts) must not proceed to spawn a session against a
   * worktree that doesn't exist. Passes GIT_WORKTREE_REQUEST_TIMEOUT_MS
   * explicitly (Hermes-style fix found during #677's research) — this was
   * previously the only worktree-creating RPC on this client left at the
   * 5s REQUEST_TIMEOUT_MS default, unlike its local-host counterpart
   * (createWorktree's own GIT_TIMEOUT_MS = 15s) and its sibling
   * resolveCheckoutBranchWorktree below (already on this same 45s budget),
   * so a slow-but-legitimate remote `git worktree add` could time out here
   * well before the git call itself would have. */
  resolveCreateWorktree(
    cwd: string,
    baseRef: string,
    seed: string,
    branchName?: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CreateWorktreeResult> {
    return this.request(
      "/internal/git-worktree",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // An agent that predates copyWorktreeInclude strips it (ajv's
        // removeAdditional) and cuts the worktree without the copy.
        body: JSON.stringify({ cwd, baseRef, seed, branchName, ...opts }),
      },
      GIT_WORKTREE_REQUEST_TIMEOUT_MS,
    );
  }

  /** Removes a task worktree on this agent's own filesystem — only when
   * clean (issue #283). Mirrors /internal/git-worktree/remove's
   * `{worktreePath, parentCwd?}` -> `RemoveIfCleanResult` shape. */
  resolveRemoveWorktreeIfClean(
    worktreePath: string,
    parentCwd?: string,
  ): Promise<RemoveIfCleanResult> {
    return this.request("/internal/git-worktree/remove", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ worktreePath, parentCwd }),
    });
  }

  /** Checks out an EXISTING branch into a fresh detached-HEAD worktree on
   * this agent's own filesystem — the dock-preview flow (issue #345).
   * Mirrors /internal/git-worktree/checkout's `{cwd, branch}` ->
   * `{path, branch} | null` shape. Distinct from resolveCreateWorktree
   * above (a NEW branch from a baseRef). */
  resolveCheckoutBranchWorktree(
    cwd: string,
    branch: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CheckoutWorktreeResult> {
    return this.request(
      "/internal/git-worktree/checkout",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // Issue #3620 — `reportFailure` asks for git's stderr instead of a
        // bare null. An agent that predates it strips the field (ajv's
        // removeAdditional) and keeps answering null, which callers still
        // read as a detail-less failure.
        body: JSON.stringify({ cwd, branch, ...opts, reportFailure: true }),
      },
      GIT_WORKTREE_REQUEST_TIMEOUT_MS,
    );
  }

  /** Force-removes a dock-preview worktree on this agent's own filesystem
   * (issue #345) — mirrors /internal/git-worktree/force-remove's
   * `{worktreePath, parentCwd?}` -> `{removed: boolean}` shape. Distinct
   * from resolveRemoveWorktreeIfClean above (never `--force`). */
  async resolveRemoveWorktree(worktreePath: string, parentCwd?: string): Promise<boolean> {
    const result = await this.request<{ removed: boolean }>(
      "/internal/git-worktree/force-remove",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreePath, parentCwd }),
      },
      GIT_WORKTREE_REQUEST_TIMEOUT_MS,
    );
    return result.removed;
  }

  /** Resets a dock-preview worktree on this agent's own filesystem to the
   * current tip of a LOCAL branch ref (issue #345's worktreeRefresh
   * live-sync tick) — mirrors /internal/git-worktree/sync's
   * `{worktreePath, branch}` -> `{synced: boolean}` shape. */
  async resolveSyncWorktree(worktreePath: string, branch: string): Promise<boolean> {
    const result = await this.request<{ synced: boolean }>(
      "/internal/git-worktree/sync",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worktreePath, branch }),
      },
      GIT_WORKTREE_REQUEST_TIMEOUT_MS,
    );
    return result.synced;
  }

  /** Removes the explicitly-named orphan task worktrees in `orphanPaths` on
   * this agent's own filesystem (issue #283) — mirrors
   * /internal/git-worktree/prune's `{cwd, orphanPaths}` ->
   * `PruneWorktreesResult` shape. See git-worktree.ts's pruneWorktrees doc
   * comment for why this takes an explicit delete list rather than
   * figuring out orphans on the agent side. */
  resolvePruneWorktrees(cwd: string, orphanPaths: string[]): Promise<PruneWorktreesResult> {
    return this.request("/internal/git-worktree/prune", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, orphanPaths }),
    });
  }

  /** task-claim.ts's pre-claim orphan clearing on this agent's own
   * filesystem (issue #283) — mirrors
   * /internal/git-worktree/clear-orphan's `{cwd, worktreePath, branchName}`
   * -> `ClearOrphanedTaskWorktreeResult` shape.
   *
   * Issue #3229 — `abandonedBranchNames` names the branches the task row
   * records as abandoned (a "Start fresh" left them on this host, with the
   * worker's commits); the agent never deletes one of them. An agent that
   * predates the field simply ignores it — the primary's own branch-name
   * derivation is what keeps the two apart in the first place. */
  resolveClearOrphanedTaskWorktree(
    cwd: string,
    worktreePath: string,
    branchName: string,
    abandonedBranchNames?: readonly string[],
  ): Promise<ClearOrphanedTaskWorktreeResult> {
    return this.request("/internal/git-worktree/clear-orphan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cwd,
        worktreePath,
        branchName,
        ...(abandonedBranchNames && abandonedBranchNames.length > 0
          ? { abandonedBranchNames }
          : {}),
      }),
    });
  }

  /** Deletes a local branch on this agent's own filesystem (issue #442) —
   * mirrors /internal/git-branch-delete's `{cwd, name, force?}` ->
   * `DeleteBranchResult` shape. Always 200 with a reason envelope, never a
   * 5xx for a git-level refusal (see that route's own comment). */
  resolveDeleteBranch(cwd: string, name: string, force?: boolean): Promise<DeleteBranchResult> {
    return this.request("/internal/git-branch-delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, name, force }),
    });
  }

  /** Removes any worktree `git worktree list` itself reports on this
   * agent's own filesystem (issue #442) — mirrors
   * /internal/git-worktree/remove-listed's `{cwd, worktreePath, force?}` ->
   * `RemoveListedWorktreeResult` shape. Unlike resolveRemoveWorktreeIfClean
   * above, not scoped to task worktrees — see git-worktree.ts's
   * removeListedWorktree doc comment. */
  resolveRemoveListedWorktree(
    cwd: string,
    worktreePath: string,
    force?: boolean,
  ): Promise<RemoveListedWorktreeResult> {
    return this.request("/internal/git-worktree/remove-listed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, worktreePath, force }),
    });
  }

  /** Clears stale worktree administrative metadata (`git worktree prune`)
   * on this agent's own filesystem (issue #442) — mirrors
   * /internal/git-worktree/prune-metadata's `{cwd}` -> `{pruned: boolean}`
   * shape. Never removes a worktree that still exists on disk. */
  resolvePruneWorktreeMetadata(cwd: string): Promise<{ pruned: boolean }> {
    return this.request("/internal/git-worktree/prune-metadata", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
  }

  /** Diff stats (issue #202) for a session's effective cwd on a remote host
   * — mirrors resolveGitStatus's `{ isRepo, stats }` shape for the same
   * "durable not-a-repo vs. transient git failure" reason. Passes an
   * optional `baseRef` (e.g. `origin/main`) so the diff is computed against
   * the merge-base of that ref instead of just HEAD (issue #262 follow-up). */
  resolveGitDiffStats(
    cwd: string,
    baseRef?: string,
    opts: { fresh?: boolean } = {},
  ): Promise<{ isRepo: boolean; stats: GitDiffStats | null; baseResolved?: boolean }> {
    return this.sharedGitRead(`diff\0${cwd}\0${baseRef ?? ""}`, opts.fresh === true, () =>
      git.resolveGitDiffStats(this.boundRequest, cwd, baseRef, opts),
    );
  }

  /** Per-file unified diff (issue #262) for a remote-hosted session's cwd —
   * runs `git diff [base]...HEAD -- <path>` on this agent's filesystem.
   * Returns `{ patch }` where `patch` is the raw unified diff text or null. */
  resolveGitFileDiff(
    cwd: string,
    filePath: string,
    baseRef?: string,
  ): Promise<{ patch: string | null }> {
    return git.resolveGitFileDiff(this.boundRequest, cwd, filePath, baseRef);
  }

  /** Commit history (issue #1969) for a remote-hosted project's Git view —
   * mirrors /internal/git-log. `worktree` scopes it to one of the project's
   * worktrees; the agent answers `forbidden: true` when it isn't one. */
  resolveGitLog(
    cwd: string,
    opts: { worktree?: string; skip: number; limit: number; scope: "all" | "head" },
  ): Promise<{ commits: CommitLogEntry[] | null; forbidden?: boolean }> {
    return git.resolveGitLog(this.boundRequest, cwd, opts);
  }

  /** One commit's message and changed files — mirrors /internal/git-commit. */
  resolveGitCommit(
    cwd: string,
    sha: string,
    worktree?: string,
  ): Promise<{ detail: CommitDetail | null; forbidden?: boolean }> {
    return git.resolveGitCommit(this.boundRequest, cwd, sha, worktree);
  }

  /** One file's patch within a commit — mirrors /internal/git-commit-file. */
  resolveGitCommitFile(
    cwd: string,
    sha: string,
    filePath: string,
    worktree?: string,
  ): Promise<{ patch: string | null; forbidden?: boolean }> {
    return git.resolveGitCommitFile(this.boundRequest, cwd, sha, filePath, worktree);
  }

  /** Runs `git fetch origin` on this agent's filesystem (issue #369 —
   * background auto-fetch and manual fetch button). Returns
   * `{ success, error? }` so the caller can distinguish a git-level failure
   * from a host-reachability 5xx.
   *
   * `skipped: true` means the clone was busy — a repair was working on it
   * (issue #1896) — so the fetch did not run. That is not a failure, and the
   * caller must not report it as one. */
  resolveGitFetch(
    cwd: string,
    token?: string,
  ): Promise<{ success: boolean; error?: string; skipped?: boolean }> {
    return git.resolveGitFetch(this.boundRequest, cwd, token);
  }

  /** Issue #1851 — the READ-ONLY clone health check on this agent's
   * filesystem. Returns the doctor's CloneHealth shape.
   *
   * Its own timeout: the agent-side check runs `git fsck`, which has a 30s
   * budget of its own — see GIT_HEALTH_REQUEST_TIMEOUT_MS above. */
  resolveGitHealth(cwd: string): Promise<CloneHealth> {
    return git.resolveGitHealth(this.boundRequest, cwd);
  }

  /** Issue #1896 — the clone REPAIR on this agent's filesystem, and the
   * read-only PLAN of what it would do.
   *
   * Without `confirm` the agent returns the plan (computed from reads only —
   * nothing is touched); with `confirm: true` it runs the repair and returns
   * what it actually did.
   *
   * Its own timeout: the repair does more than the check — quarantine, a
   * `git fetch origin --prune`, the index rebuild and a second `git fsck` —
   * and the doctor's per-git-call budget is 30s, so the worst case is several
   * calls' worth. The default 5s would abandon the request and report a
   * healthy host as unreachable — see GIT_REPAIR_REQUEST_TIMEOUT_MS above. */
  resolveGitRepair(
    cwd: string,
    opts: { confirm?: boolean } = {},
  ): Promise<RepairPlan | RepairOutcome> {
    return git.resolveGitRepair(this.boundRequest, cwd, opts);
  }

  /** Runs a fast-forward `git pull` on this agent's filesystem (issue #745).
   * Returns `{ pulled: boolean, reason?, detail? }` matching runGitPull's
   * GitPullResult shape. */
  resolveGitPull(cwd: string): Promise<GitPullResult> {
    return git.resolveGitPull(this.boundRequest, cwd);
  }

  /** The guarded checkout / create / rebase on this agent's filesystem
   * (issue #1672) — mirror /internal/git-checkout, /internal/git-branch-create
   * and /internal/git-rebase, each returning git-branch-ops.ts's
   * GitBranchOpResult. */
  resolveGitCheckout(cwd: string, branch: string): Promise<GitBranchOpResult> {
    return git.resolveGitCheckout(this.boundRequest, cwd, branch);
  }

  resolveGitBranchCreate(
    cwd: string,
    name: string,
    startPoint: string,
    checkout?: boolean,
  ): Promise<GitBranchOpResult> {
    return git.resolveGitBranchCreate(this.boundRequest, cwd, name, startPoint, checkout);
  }

  resolveGitRebase(cwd: string, onto?: string): Promise<GitBranchOpResult> {
    return git.resolveGitRebase(this.boundRequest, cwd, onto);
  }

  /** Issue #3068 — mirrors /internal/git-branch-pull (git-branch-ops.ts's
   * pullBranch). An agent that predates it answers 404. */
  resolveGitBranchPull(
    cwd: string,
    branch: string,
    expectedWorktree: string | null,
  ): Promise<GitBranchOpResult> {
    return git.resolveGitBranchPull(this.boundRequest, cwd, branch, expectedWorktree);
  }

  /** Resolves this agent's default base ref (and its pinned commit SHA) on
   * its own filesystem (#484) — mirrors /internal/git-base-ref's
   * `{ baseRef, sha }` shape. `resolveDefaultBaseRef` runs `git fetch
   * origin` first, hence the raised timeout — see the constant's own
   * comment. Never throws for a git-level failure: a non-repo cwd resolves
   * `{ baseRef: "HEAD", sha: null }`, the same last-resort fallback the
   * local path produces. */
  resolveHostBaseRef(
    cwd: string,
  ): Promise<{ baseRef: string; sha: string | null; fetched?: boolean }> {
    return this.request(
      `/internal/git-base-ref?cwd=${encodeURIComponent(cwd)}`,
      undefined,
      GIT_BASE_REF_REQUEST_TIMEOUT_MS,
    );
  }

  /** Pushes a task's branch to `origin` on this agent's own filesystem
   * (#484) — mirrors /internal/git-push's `PushResult` shape. `cwd` must be
   * the task's worktree path, not the bare project root — see that route's
   * own comment. The token crosses once, over this already-signed,
   * IP-pinned channel; never logged by this method or the route it calls. */
  resolvePushBranch(cwd: string, branch: string, token: string): Promise<PushResult> {
    return this.request(
      "/internal/git-push",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, branch, token }),
      },
      GIT_PUSH_REQUEST_TIMEOUT_MS,
    );
  }

  /** Clones `url` into the first PROJECTS_ROOTS entry of this agent's
   * filesystem as `<root>/<name>` — mirrors /internal/git-clone's
   * `CloneResult` shape. The optional read token crosses once, over this
   * already-signed, IP-pinned channel; never logged by this method or the
   * route it calls. */
  resolveGitClone(url: string, name: string, token?: string): Promise<CloneResult> {
    return git.resolveGitClone(this.boundRequest, url, name, token);
  }

  /** Reads this agent's own persisted "bundle disabled" flag (#1089) —
   * mirrors /internal/bundle-sync/status' `{disabled}` shape. A single
   * local JSON-file read on the agent side, so the default timeout is
   * fine. Named distinctly from bundle-sync.ts's own (unrelated, local-only)
   * `getBundleSyncStatus` to avoid confusion between the two. */
  async getAgentBundleState(): Promise<{ disabled: boolean }> {
    return this.request("/internal/bundle-sync/status");
  }

  /** Disables (or re-enables) bundle sync on this agent's own filesystem
   * and, when disabling, removes previously-installed bundle content
   * (#1089) — mirrors /internal/bundle-sync/remove's `{disabled}` ->
   * `{removed, legacySwept}` shape. See agent-bundle-state.ts's
   * removeHostBundle for the caller-side dispatch this backs.
   *
   * Cost differs by direction (Hermes review, PR #1151 — this comment
   * used to call both branches uniformly "fast/cheap"): `disabled: true`
   * is a JSON-file write plus a manifest-driven filesystem sweep, cheap by
   * construction. `disabled: false` (issue #1128) now also runs a full
   * `runBundleSyncExclusive(true)` reinstall across all four CLI roots
   * plus content hashing — real work, not the trivial write the old
   * comment implied. Still synchronous, local-disk-only (no network, no
   * subprocess), so it comfortably clears the default timeout in the
   * ordinary case; a host with an unusually large bundle or a genuinely
   * slow disk could in principle push closer to it, at which point this
   * client sees a spurious "unreachable" even though the agent completes
   * the install anyway (see plugins/bundle-sync.ts's reenableAgentBundles
   * for how that log-only symptom is handled). */
  async removeAgentBundle(disabled = true): Promise<{ removed: number; legacySwept: number }> {
    return this.request("/internal/bundle-sync/remove", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disabled }),
    });
  }

  /** Salvages uncommitted work in `cwd` on this agent's own filesystem into
   * a single commit (#895) — mirrors /internal/git-commit-wip's `{cwd,
   * message?}` -> `CommitWipChangesResult` shape. See git-worktree.ts's
   * commitWipChanges doc comment for the staging/no-op/never-throws
   * contract this preserves over the wire. */
  resolveCommitWipChanges(
    cwd: string,
    message?: string,
    gitIdentity?: GitIdentity,
  ): Promise<CommitWipChangesResult> {
    return this.request("/internal/git-commit-wip", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, message, gitIdentity }),
    });
  }

  /** Resyncs a stale task worktree on this agent's filesystem — mirrors
   * /internal/git-resync-stale's `{cwd, branch}` -> `ResyncStaleWorktreeResult`.
   * See git-worktree.ts's resyncStaleWorktree for the safety condition. */
  resolveResyncStaleWorktree(cwd: string, branch: string): Promise<ResyncStaleWorktreeResult> {
    return this.request("/internal/git-resync-stale", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, branch }),
    });
  }

  /** Issue #3428 — makes `branch` exist locally in `cwd` on this agent's
   * checkout, fetching it from origin when needed — mirrors
   * /internal/git-ensure-branch's `{cwd, branch, fastForward?}` -> `{ok}`.
   * A fetch: the branch-op timeout, not the 5 s default. */
  async ensureGitBranch(
    cwd: string,
    branch: string,
    opts: { fastForward?: boolean } = {},
  ): Promise<boolean> {
    const result = await this.request<{ ok: boolean }>(
      "/internal/git-ensure-branch",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, branch, fastForward: opts.fastForward === true }),
      },
      GIT_ENSURE_BRANCH_REQUEST_TIMEOUT_MS,
    );
    return result.ok;
  }

  /** Issue #3428 — clears a branch preview's leftover dock-preview worktree
   * on this agent's checkout — mirrors /internal/worktree-clear-stale's
   * `{cwd, path}` -> ClearStalePreviewWorktreeResult. A force-remove (two
   * git calls): the dock-preview worktree timeout. */
  resolveClearStalePreviewWorktree(
    cwd: string,
    worktreePath: string,
  ): Promise<ClearStalePreviewWorktreeResult> {
    return this.request(
      "/internal/worktree-clear-stale",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, path: worktreePath }),
      },
      GIT_WORKTREE_REQUEST_TIMEOUT_MS,
    );
  }

  /** Issue #3428 — a free loopback port on this agent for a branch preview's
   * dev server, outside `taken` — mirrors /internal/preview-port's
   * `{taken}` -> `{port}` (null: none free). Read-only. */
  async allocatePreviewPort(taken: Iterable<number>): Promise<number | null> {
    const result = await this.request<{ port: number | null }>("/internal/preview-port", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taken: [...taken] }),
    });
    return result.port;
  }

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

  getDevServerStatus(port: number, scheme: "http" | "https"): Promise<{ online: boolean }> {
    return this.request<{ online: boolean }>(
      `/internal/dev-server-status?port=${port}&scheme=${scheme}`,
      { method: "GET" },
    );
  }
}
