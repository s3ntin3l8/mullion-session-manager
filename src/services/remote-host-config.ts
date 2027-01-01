import type { TerminalPalette } from "./terminal-query-reply.js";
import type { HostCapacityReport } from "./host-capacity.js";
import type { DiscoveredCandidate, Launcher, DockControl } from "./project-config.js";
import type { AgentRuleTarget } from "./agent-rules.js";
import type { DockConfigReadResult } from "./dock-config.js";
import type { SkillInfo, SkillAgent } from "./skills.js";
import type { DetectedAgent } from "./agent-detect.js";
import type { UpdateStatus, ApplyUpdateBody } from "./update-apply.js";
import type { AgentConfig } from "./remote-host-client-types.js";
import { HostRequestError } from "./remote-host-errors.js";
import {
  AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
  AGENT_QUICK_WRITE_TIMEOUT_MS,
  CLI_CHANGE_TIMEOUT_MS,
} from "./remote-host-budgets.js";
import type { CliAction, CliChange } from "../shared/types.js";
import type { ComposeService } from "./docker-service-detect.js";

// RemoteHostClient config facet (issue #3289 / #3624; convention in
// remote-host-devices.ts): the agent's own config, project-roots override,
// capacity and updates, project discovery, launchers, the dock (its controls,
// config file, port probe, Docker services, dev-server port/status and the
// branch-preview port), agent rules, skills, the terminal palette and the
// agent bundle. It absorbs the former remote-host-dock.ts (#3426) and
// remote-host-docker.ts (#3427) request builders.

// A cold /internal/agents read waits for the interactive PATH resolve, one
// batched path probe, and up to ceil(KNOWN_AGENTS.length / 2) waves of version
// and sign-in probes. The budget test checks headroom above the default resolve deadline
// plus those probe deadlines. A longer SESSION_ENV_RESOLVE_TIMEOUT_MS can
// still outlast the request, in which case the primary retains its answer.
export const AGENTS_REQUEST_TIMEOUT_MS = 40_000;

// Past the agent's own 10s cap on a CLI's model list.
const MODELS_REQUEST_TIMEOUT_MS = 15_000;

// A forced read can wait out one already running on the agent, then does all of
// the above again.
export const AGENTS_REFRESH_REQUEST_TIMEOUT_MS = 2 * AGENTS_REQUEST_TIMEOUT_MS;

// The command's own limit, plus a forced detection before and after it.
const CLI_CHANGE_REQUEST_TIMEOUT_MS = CLI_CHANGE_TIMEOUT_MS + 2 * AGENTS_REFRESH_REQUEST_TIMEOUT_MS;

// Issue #1951 follow-up — the agent validates every root with a few stat/realpath
// calls on its own disk; a network share or a sleeping disk makes that slower
// than the default 5 s, and a timeout here would read as "host unreachable"
// for a save that may in fact have been applied.
const PROJECTS_ROOTS_REQUEST_TIMEOUT_MS = 15_000;

// The agent waits for `systemctl set-property` before answering.
const BACKGROUND_POOL_REQUEST_TIMEOUT_MS = 15_000;

/** What the agent's port probe answers for a conflict (null = none). */
interface DockPortCheckAnswer {
  port: number;
  /** The agent-side session whose output announced the port; its pty id is the
   * primary's session id. */
  holderSessionId?: number;
}

/** A loopback bind probe plus a scan of live sessions: well under a second. */
const DOCK_PORT_CHECK_TIMEOUT_MS = 10_000;

// spawnSelfUpdate only launches the updater: on macOS launchctl shares a 10 s
// budget (update-apply.ts's LAUNCHCTL_TIMEOUT_MS), after a few local checks.
const UPDATE_APPLY_REQUEST_TIMEOUT_MS = 30_000;

interface RemoteDockerServices {
  /** `docker compose` availability on the agent host (it picks the logs command). */
  composeAvailable: boolean;
  /** Every Compose service whose working directory is inside the asked cwd.
   * Empty on a host with no Docker. */
  services: ComposeService[];
}

type DockerComposeAction = "restart" | "stop" | "start" | "check-update" | "will-recreate";

// `check-update` pulls an image: well beyond the client's 5 s default, and
// still under the agent's own compose timeouts.
const DOCKER_ACTION_TIMEOUT_MS = 180_000;

// The agent's discovery on a cold cache runs `docker compose ps`, one `compose
// config` per stack and `compose version` (5 s budget each), so it must be
// allowed well past the client's 5 s default or the primary aborts first and
// the dock silently loses its Docker monitors.
const DOCKER_DISCOVERY_TIMEOUT_MS = 30_000;

/** The client's `request`, bound. An omitted timeout means the client default. */
export type ConfigRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number) => Promise<T>;

export interface ConfigClientDeps {
  request: ConfigRequest;
  /** The capacity call's own budget, read per call: the core owns it, and its
   * test override (overrideDefaultRequestTimeoutForTests) widens it. */
  capacityTimeoutMs: () => number;
}

function jsonBody(method: "PUT" | "POST", body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function createConfigClient({ request, capacityTimeoutMs }: ConfigClientDeps) {
  const q = (cwd: string) => `?cwd=${encodeURIComponent(cwd)}`;
  return {
    discover(): Promise<DiscoveredCandidate[]> {
      return request("/internal/discover");
    },

    /**
     * Issue #1951 follow-up — saves (or, with `null`, removes) this agent's
     * project-roots override. The agent answers a refusal (locked, an unsafe or
     * missing directory) as HTTP 422 `{status, error}`; an agent build too old
     * to have the route answers 404.
     */
    setProjectsRoots(roots: string[] | null): Promise<AgentConfig> {
      return request(
        "/internal/projects-roots",
        jsonBody("PUT", { roots }),
        PROJECTS_ROOTS_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #4205 — mirrors PUT /internal/background-pool. The agent answers
     * once systemd has applied it; an older build answers 404. */
    async setBackgroundPool(share: {
      cpuPercent: number;
      memoryPercent: number;
      borrowPercent?: number;
    }): Promise<void> {
      await request<void>(
        "/internal/background-pool",
        jsonBody("PUT", share),
        BACKGROUND_POOL_REQUEST_TIMEOUT_MS,
      );
    },

    // Issue #247 / roadmap 7.4 — see internal.ts's GET /internal/config for
    // what's (and isn't — no idle timeout, no DB-backed anything) included.
    read(): Promise<AgentConfig> {
      return request("/internal/config");
    },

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
    async capacity(): Promise<HostCapacityReport | null> {
      try {
        return await request<HostCapacityReport>(
          "/internal/capacity",
          undefined,
          capacityTimeoutMs(),
        );
      } catch (err) {
        if (err instanceof HostRequestError && err.statusCode === 404) return null;
        throw err;
      }
    },

    // Issue #647 / roadmap 7.8 — mirrors GET /internal/updates/status; see
    // that route's own comment for why it lives under /internal/ rather than
    // the primary's /api/updates/* path.
    updateStatus(): Promise<UpdateStatus> {
      return request("/internal/updates/status");
    },

    applyUpdate(body: ApplyUpdateBody): Promise<{ phase: string; version: string }> {
      return request(
        "/internal/updates/apply",
        jsonBody("POST", body),
        UPDATE_APPLY_REQUEST_TIMEOUT_MS,
      );
    },

    actions(cwd: string): Promise<Launcher[]> {
      return request(`/internal/actions${q(cwd)}`);
    },

    dock(cwd: string): Promise<DockControl[]> {
      return request(`/internal/dock${q(cwd)}`);
    },

    // U4 — the client half of the dock-config write triple; see
    // routes/internal.ts's /internal/dock-config for the agent-side
    // resolveWithinRoots containment these two rely on. Deliberately a
    // separate pair from dock() above, not a rename/reuse of it: that
    // route returns the MERGED view (global default + Docker-discovered
    // controls), the wrong shape for an editor to read back or write through
    // (see dock-config.ts's readDockConfig doc comment).
    dockConfig(cwd: string): Promise<DockConfigReadResult> {
      return request(`/internal/dock-config${q(cwd)}`);
    },

    writeDockConfig(
      cwd: string,
      controls: DockControl[],
      expectedMtimeMs?: number | null,
    ): Promise<DockConfigReadResult> {
      return request(
        `/internal/dock-config${q(cwd)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ controls, expectedMtimeMs }),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    /** Issue #3426 — mirrors POST /internal/dock-port-check (read-only). */
    dockPortCheck(body: {
      cwd: string;
      command: string;
      devServerUrl: string | null;
    }): Promise<DockPortCheckAnswer | null> {
      return request(
        "/internal/dock-port-check",
        jsonBody("POST", body),
        DOCK_PORT_CHECK_TIMEOUT_MS,
      );
    },

    /** Issue #3427 — mirrors GET /internal/docker-services. */
    dockerServices(cwd: string): Promise<RemoteDockerServices> {
      return request(`/internal/docker-services${q(cwd)}`, undefined, DOCKER_DISCOVERY_TIMEOUT_MS);
    },

    /** Issue #3427 — mirrors POST /internal/docker-compose-action (mutating). */
    dockerComposeAction<T>(
      cwd: string,
      service: Pick<ComposeService, "composeProject" | "service">,
      action: DockerComposeAction,
    ): Promise<T> {
      return request<T>(
        "/internal/docker-compose-action",
        jsonBody("POST", {
          cwd,
          composeProject: service.composeProject,
          service: service.service,
          action,
        }),
        DOCKER_ACTION_TIMEOUT_MS,
      );
    },

    /** Issue #3427 — mirrors GET /internal/dev-server-port: the dev-server port
     * announced by the first of `sessionIds` (agent-side sessions, whose ids
     * are the primary's session ids) that has one, or null. */
    devServerPort(sessionIds: string[]): Promise<{ port: string | null }> {
      return request(
        `/internal/dev-server-port?sessionIds=${encodeURIComponent(sessionIds.join(","))}`,
      );
    },

    devServerStatus(port: number, scheme: "http" | "https"): Promise<{ online: boolean }> {
      return request<{ online: boolean }>(
        `/internal/dev-server-status?port=${port}&scheme=${scheme}`,
        { method: "GET" },
      );
    },

    /** Issue #3428 — a free loopback port on this agent for a branch preview's
     * dev server, outside `taken` — mirrors /internal/preview-port's
     * `{taken}` -> `{port}` (null: none free). Read-only. */
    async allocatePreviewPort(taken: Iterable<number>): Promise<number | null> {
      const result = await request<{ port: number | null }>(
        "/internal/preview-port",
        jsonBody("POST", { taken: [...taken] }),
      );
      return result.port;
    },

    // Issue #431 — the client half of the agent-rules triple; see
    // routes/internal.ts's /internal/agent-rules for the agent-side
    // containment (resolveWithinRoots) these three all rely on.
    agentRules(cwd: string): Promise<AgentRuleTarget[]> {
      return request(`/internal/agent-rules${q(cwd)}`);
    },

    // Issue #431, Hermes review on PR #458 — a names-only counterpart for the
    // sidebar's per-project indicator, so GET /api/projects's ruleFiles field
    // doesn't pull full file content (up to 512KB x 12 targets) for a remote
    // project on every poll — see /internal/agent-rules/exists's own comment.
    existingRuleFileNames(cwd: string): Promise<string[]> {
      return request(`/internal/agent-rules/exists${q(cwd)}`);
    },

    writeAgentRule(
      cwd: string,
      target: string,
      content: string,
      expectedMtimeMs?: number | null,
    ): Promise<AgentRuleTarget> {
      return request(
        `/internal/agent-rules/${encodeURIComponent(target)}${q(cwd)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content, expectedMtimeMs }),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    deleteAgentRule(cwd: string, target: string): Promise<void> {
      return request(
        `/internal/agent-rules/${encodeURIComponent(target)}${q(cwd)}`,
        {
          method: "DELETE",
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    agents(): Promise<DetectedAgent[]> {
      return request("/internal/agents", undefined, AGENTS_REQUEST_TIMEOUT_MS);
    },

    refreshAgents(): Promise<DetectedAgent[]> {
      return request(
        "/internal/agents/refresh",
        { method: "POST" },
        AGENTS_REFRESH_REQUEST_TIMEOUT_MS,
      );
    },

    /** Issue #4994. Only the CLI's binary and the action are sent: the command
     * comes from the agent's own table. */
    changeCli(cli: string, action: CliAction): Promise<CliChange> {
      return request(
        `/internal/agents/${encodeURIComponent(cli)}/${action}`,
        { method: "POST" },
        CLI_CHANGE_REQUEST_TIMEOUT_MS,
      );
    },

    models(cli: string): Promise<string[]> {
      return request(
        `/internal/models/${encodeURIComponent(cli)}`,
        undefined,
        MODELS_REQUEST_TIMEOUT_MS,
      );
    },

    // Issue #432 — the client half of the skills-discovery triple; see
    // routes/internal.ts's /internal/skills for the agent-side resolveWithinRoots
    // containment this relies on, same as agentRules above.
    skills(cwd: string): Promise<SkillInfo[]> {
      return request(`/internal/skills${q(cwd)}`);
    },

    // Issue #463 — the client half of the skills enable/disable triple; see
    // routes/internal.ts's PUT /internal/skills. Same body-only
    // {agent, name, enabled} contract as writeAgentRule above.
    writeSkillEnabled(
      cwd: string,
      agent: SkillAgent,
      name: string,
      enabled: boolean,
    ): Promise<SkillInfo> {
      return request(
        `/internal/skills${q(cwd)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent, name, enabled }),
        },
        // Two skill-tree scans around the write, 2 s per read and no overall limit.
        AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
      );
    },

    // Forwards the dashboard's resolved terminal palette so this agent can answer
    // its sessions' startup color queries (see terminal-query-reply.ts).
    async setTerminalPalette(palette: TerminalPalette): Promise<void> {
      await request<void>(
        "/internal/terminal/palette",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(palette),
        },
        AGENT_QUICK_WRITE_TIMEOUT_MS,
      );
    },

    /** Reads this agent's own persisted "bundle disabled" flag (#1089) —
     * mirrors /internal/bundle-sync/status' `{disabled}` shape. A single
     * local JSON-file read on the agent side, so the default timeout is
     * fine. Named distinctly from bundle-sync.ts's own (unrelated, local-only)
     * `getBundleSyncStatus` to avoid confusion between the two. */
    async agentBundleState(): Promise<{ disabled: boolean }> {
      return request("/internal/bundle-sync/status");
    },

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
     * comment implied. Local-disk-only with no limit of its own, hence the
     * filesystem budget; past it the agent still completes the install (see
     * plugins/bundle-sync.ts's reenableAgentBundles for how that log-only
     * symptom is handled). */
    async removeAgentBundle(disabled = true): Promise<{ removed: number; legacySwept: number }> {
      return request(
        "/internal/bundle-sync/remove",
        jsonBody("POST", { disabled }),
        AGENT_FILESYSTEM_WRITE_TIMEOUT_MS,
      );
    },
  };
}

export type ConfigClient = ReturnType<typeof createConfigClient>;
