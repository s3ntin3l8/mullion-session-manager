import Fastify from "fastify";
import sensible from "@fastify/sensible";
import compress from "@fastify/compress";
import { envPlugin, loadDotenvOverrides } from "./plugins/env.js";
import { closeAfterResponsePlugin } from "./plugins/close-after-response.js";
import { loggingPlugin } from "./plugins/logging.js";
import { securityPlugin } from "./plugins/security.js";
import { dbPlugin } from "./plugins/db.js";
import { ptyPlugin } from "./plugins/pty.js";
import { browserPlugin } from "./plugins/browser.js";
import { runtimeSettingsPlugin } from "./plugins/runtime-settings.js";
import { devicePlugin } from "./plugins/device.js";
import { warmCapabilitiesOnReady } from "./services/host-capabilities.js";
import { withoutOpenReviewPoints } from "./services/task-store.js";
import { hooksPlugin } from "./plugins/hooks.js";
import { bundleSyncPlugin } from "./plugins/bundle-sync.js";
import { sshAgentPlugin } from "./plugins/ssh-agent.js";
import { controlRelayPlugin } from "./plugins/control-relay.js";
import { controlRelayFanoutPlugin } from "./plugins/control-relay-fanout.js";
import { suspendWatcherPlugin } from "./plugins/suspend-watcher.js";
import { hostLoadPlugin } from "./plugins/host-load.js";
import { resourceUsagePlugin } from "./plugins/resource-usage.js";
import { controlSocketPlugin } from "./plugins/control-socket.js";
import { githubPRPollerPlugin } from "./plugins/github-pr-poller.js";
import { taskUsagePlugin } from "./plugins/task-usage.js";
import { taskWatcherPlugin } from "./plugins/task-watcher.js";
import { cliAutomationPlugin } from "./plugins/cli-automation.js";
import { webhookReconcilerPlugin } from "./plugins/webhook-reconciler.js";
import { gitFetcherPlugin } from "./plugins/git-fetcher.js";
import { githubApiBasePlugin } from "./plugins/github-api-base.js";
import { githubRequestStatsPlugin } from "./plugins/github-request-stats.js";
import { githubRequestStatsRoute } from "./routes/github-request-stats.js";
import { sessionGithubRefresherPlugin } from "./plugins/session-github-refresher.js";
import { sessionWorktreeSweepPlugin } from "./plugins/session-worktree-sweep.js";
import { hostHeartbeatPlugin } from "./plugins/host-heartbeat.js";
import { agentEnrollmentPlugin } from "./plugins/agent-enrollment.js";
import { bridgeCleanupPlugin } from "./plugins/bridge-cleanup.js";
import { reviewMarkerSweepPlugin } from "./plugins/review-marker-sweep.js";
import { eventStorePlugin } from "./plugins/event-store.js";
import { pushPlugin } from "./plugins/push.js";
import { websocketPlugin } from "./plugins/websocket.js";
import { authPlugin } from "./plugins/auth.js";
import { isAuthEnabled } from "./services/auth.js";
import { isOidcConfigPartial, isOidcEnabled } from "./services/oidc.js";
import { staticPlugin } from "./plugins/static.js";
import { previewProxyPlugin } from "./plugins/preview-proxy.js";
import { rootRoute } from "./routes/root.js";
import { healthRoute } from "./routes/health.js";
import { authRoute } from "./routes/auth.js";
import { systemResourcesRoute } from "./routes/system-resources.js";
import { leftoverWorktreesRoute } from "./routes/leftover-worktrees.js";
import { terminalRoute } from "./routes/terminal.js";
import { browserRoute } from "./routes/browser.js";
import { deviceRoute } from "./routes/device.js";
import { devicesRoute } from "./routes/devices.js";
import { devicesQrPairingRoute } from "./routes/devices-qr-pairing.js";
import { avdsRoute } from "./routes/avds.js";
import { browserAutomationRoute } from "./routes/browser-automation.js";
import { eventsRoute } from "./routes/events.js";
import { projectsRoute } from "./routes/projects.js";
import { fsRoute } from "./routes/fs.js";
import { projectGitHubWritesRoute } from "./routes/project-github-writes.js";
import { sessionsRoute } from "./routes/sessions.js";
import { sessionsRestoreRoute } from "./routes/sessions-restore.js";
import { sessionsHandoffRoute } from "./routes/sessions-handoff.js";
import { sessionQueuedPromptsRoute } from "./routes/session-queued-prompts.js";
import { sessionHtmlItemsRoute } from "./routes/session-html-items.js";
import { workspacesRoute } from "./routes/workspaces.js";
import { groupsRoute } from "./routes/groups.js";
import { agentsRoute } from "./routes/agents.js";
import { bundleSyncRoute } from "./routes/bundle-sync.js";
import { actionsRoute } from "./routes/actions.js";
import { serverInfoRoute } from "./routes/server-info.js";
import { terminalPaletteRoute } from "./routes/terminal-palette.js";
import { updatesRoute } from "./routes/updates.js";
import { settingsRoute } from "./routes/settings.js";
import { workflowConventionsRoute } from "./routes/workflow-conventions.js";
import { opencodeModelsRoute } from "./routes/opencode-models.js";
import { issueLintRoute } from "./routes/issue-lint.js";
import { pushRoute } from "./routes/push.js";
import { internalRoutes } from "./routes/internal.js";
import { hostsRoute } from "./routes/hosts.js";
import { cliJobsRoute } from "./routes/cli-jobs.js";
import { agentLatestRoute } from "./routes/agent-latest.js";
import { hostAdoptionRoute } from "./routes/host-adoption.js";
import { enrollmentRoute } from "./routes/enrollment.js";
import { hostPairingRoute } from "./routes/host-pairing.js";
import { automationTokensRoute } from "./routes/automation-tokens.js";
import { agentBridgeRoute } from "./routes/agent-bridge.js";
import { agentChannelRoute } from "./routes/agent-channel.js";
import { agentChannelPlugin } from "./plugins/agent-channel.js";
import { agentChannelClientPlugin } from "./plugins/agent-channel-client.js";
import { agentBridgePlugin } from "./plugins/agent-bridge.js";
import { sshAgentFanoutPlugin } from "./plugins/ssh-agent-fanout.js";
import { integrationsRoute } from "./routes/integrations.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { githubWSRoute } from "./routes/ws-github.js";
import { tasksWSRoute } from "./routes/ws-tasks.js";
import { previewTargetsRoute } from "./routes/preview-targets.js";
import { previewsRoute } from "./routes/previews.js";
import { browserDestinationsRoute } from "./routes/browser-destinations.js";
import { projectUrlsRoute } from "./routes/project-urls.js";
import { agentRulesRoute } from "./routes/agent-rules.js";
import { projectFilesRoute } from "./routes/project-files.js";
import { projectToolingRoute } from "./routes/project-tooling.js";
import { reviewRequestRoute } from "./routes/review-relay.js";
import { taskPushRoute } from "./routes/task-push.js";
import { taskFeatureRoutes } from "./routes/task-feature.js";
import { taskPartsRoutes } from "./routes/task-parts.js";
import { taskProposalsRoute } from "./routes/task-proposals.js";
import { taskWorkflowRoute } from "./routes/task-workflow.js";
import { taskPlacementPreviewRoute } from "./routes/task-placement-preview.js";
import { reviewsRoute } from "./routes/reviews.js";
import { projectSetupRoute } from "./routes/project-setup.js";
import { dockConfigRoute } from "./routes/dock-config.js";
import { dockControlsRoute } from "./routes/dock-controls.js";
import { skillsRoute } from "./routes/skills.js";
import { browserCookiesRoute } from "./routes/browser-cookies.js";
import { browserUrlsRoute } from "./routes/browser-urls.js";
import { tasksRoute } from "./routes/tasks.js";
import { taskMergeRoute } from "./routes/task-merge.js";
import { taskCiRerunRoute } from "./routes/task-ci-rerun.js";
import { taskAdoptRemoteHeadRoute } from "./routes/task-adopt-remote-head.js";
import { taskBlockingAlertDismissRoute } from "./routes/task-blocking-alert-dismiss.js";
import { demoFixturesRoute } from "./routes/demo-fixtures.js";
import { closePinnedConnectors } from "./services/pinned-connect.js";
import { registerDispatchCleanup } from "./services/task-dispatch.js";
import { registerIssueStatusCleanup } from "./services/task-issue-status.js";
import {
  warnHostsNeedingRepairAtBoot,
  warnLegacyAgentTokenAtBoot,
  warnLegacyAllowTailnetHostsAtBoot,
  warnLegacyEnrollmentSecretAtBoot,
} from "./services/legacy-host-deprecation.js";
import { identityStatePath, loadAgentIdentity } from "./services/agent-identity.js";
import { ensureInstallJson } from "./host-cli/install-json.js";
import { dropSavedGitReads } from "./services/git-status.js";
import { openLogDestination } from "./services/log-destination.js";

// `git-health` and `git-lockfiles` are POSTs that only read; `git-fetch` on an
// agent is a GET that writes.
const CHECKOUT_WRITE_ROUTE =
  /^((PUT|POST|DELETE) \/api\/projects\/:id\/(git-(?!health)|files?($|\/))|POST \/api\/sessions\/:id\/uploads$|POST \/internal\/(uploads$|git-(?!health|lockfiles)|worktree-clear-stale|run-setup|write-files|project-files\/(write|mkdir|delete|rename|upload))|GET \/internal\/git-fetch$)/;

export async function buildApp() {
  // The config module's merged view of this process's environment:
  // process.env first, the parsed .env LAST — env-schema's own merge order
  // (see src/plugins/env.ts), which is what makes .env authoritative over an
  // inherited shell value.
  //
  // The logger's level has to be read HERE, before envPlugin registers (the
  // logger is configured at construction, so app.config does not exist yet).
  // Reading process.env alone would ignore a LOG_LEVEL set in .env, because
  // env.ts loads .env itself (dotenv: false) and deliberately never writes it
  // into process.env — so the value the logger ran at could differ from the
  // one app.config held.
  const dotenvOverrides = loadDotenvOverrides();
  const mergedEnv = { ...process.env, ...dotenvOverrides };

  // MULLION_LOG_FILE (set by the macOS launchd launcher) sends the log to a
  // size-rotated file instead of stdout, which launchd only ever appends to.
  const logStream = await openLogDestination(mergedEnv.MULLION_LOG_FILE);

  const app = Fastify({
    logger: {
      level: mergedEnv.LOG_LEVEL || "info",
      ...(logStream ? { stream: logStream } : {}),
    },
  });

  // Before every other onRequest hook, on both roles (see its own comment).
  await app.register(closeAfterResponsePlugin);

  // envPlugin first: everything below (including this role branch) reads
  // app.config.
  await app.register(envPlugin);
  await app.register(githubApiBasePlugin);
  // Before every route, so its preHandler hook covers them all.
  await app.register(githubRequestStatsPlugin);
  // Before the response leaves: the browser reads git again right after it.
  app.addHook("onSend", async (request, reply, payload) => {
    const route = `${request.method} ${request.routeOptions.url}`;
    if (reply.statusCode < 400 && CHECKOUT_WRITE_ROUTE.test(route)) dropSavedGitReads();
    return payload;
  });

  // Issue #3535 (follows #3476, #3477) — fleet-secret enrollment has been
  // removed; warn once at startup if MULLION_ENROLLMENT_SECRET is still set in
  // the environment so the operator knows why it is ignored and what replaces
  // it.
  warnLegacyEnrollmentSecretAtBoot(app, dotenvOverrides);
  // Issue #3618 — the static agent token is gone; a leftover line is ignored.
  warnLegacyAgentTokenAtBoot(app, dotenvOverrides);
  // Issue #3619 — the tailnet opt-in only widened the (removed) host URL check.
  warnLegacyAllowTailnetHostsAtBoot(app, dotenvOverrides);
  // Issue #3913 — an install self-updated from a pre-0.3.75 release has no
  // install.json; recreate it when absent. Never throws, never overwrites.
  await ensureInstallJson({
    home: app.config.MULLION_HOME,
    role: app.config.MULLION_ROLE,
    log: app.log,
  });

  // Multi-host support (issue #26). "primary" (default) is today's full
  // single-process app, unchanged below. "agent" is a lightweight, DB-less
  // process that runs PtyManager on a remote host and exposes only an
  // internal API (routes/internal.ts) to a primary. An agent must never boot
  // with no credential at all.
  //
  // Issue #3618: the agent's only credential is its machine identity — an
  // agent-identity.json redeemed once from a one-time pairing code (#3437),
  // used with MULLION_PRIMARY_URL to open the outbound channel the primary
  // reaches it over. The static agent-token path is gone (a leftover
  // line is ignored, see warnLegacyAgentTokenAtBoot above), as is the
  // MULLION_ENROLLMENT_TOKEN bootstrap (#3577).
  const hasPrimaryUrl = app.config.MULLION_PRIMARY_URL.trim() !== "";
  const hasStoredIdentity =
    hasPrimaryUrl && loadAgentIdentity(identityStatePath(app.config.SESSIONS_DIR)) !== null;
  if (app.config.MULLION_ROLE === "agent" && !hasStoredIdentity) {
    throw new Error(
      "MULLION_ROLE=agent requires MULLION_PRIMARY_URL with a stored agent-identity.json — " +
        "refusing to boot an agent with no credential at all. To pair this agent, run " +
        "install.sh with a one-time pairing code (MULLION_AGENT_PAIRING_CODE_STDIN=1; add " +
        "MULLION_AGENT_PAIRING_FORCE=1 on an existing install) — see deploy/README.md, " +
        '"Automating agent deploys".',
    );
  }

  // Optional in-process auth for the primary role (issue #19, src/plugins/auth.ts).
  // Either credential alone is a real invariant violation, not just a
  // misconfiguration to warn about and limp along with: without
  // MULLION_SESSION_SECRET, login would have nothing to sign a session
  // cookie with, so it would either crash on first login or (worse, if
  // implemented carelessly) issue an unsigned/forgeable one — silently
  // defeating the entire gate it's meant to add. Mirrors the agent-identity
  // check just above; unlike the credentials themselves (which are
  // legitimately optional — both empty means "auth off"), this combination
  // is never intentional.
  if (
    app.config.MULLION_ROLE === "primary" &&
    app.config.MULLION_SESSION_SECRET.trim() === "" &&
    (app.config.MULLION_AUTH_TOKEN.trim() !== "" || isOidcEnabled(app.config))
  ) {
    throw new Error(
      "MULLION_AUTH_TOKEN or MULLION_OIDC_* is set but MULLION_SESSION_SECRET is " +
        "empty — refusing to boot with in-process auth half-configured (see issues " +
        "#19 and #30).",
    );
  }

  const gatewayLogoutUrl = app.config.MULLION_GATEWAY_LOGOUT_URL.trim();
  if (app.config.MULLION_ROLE === "primary" && gatewayLogoutUrl !== "") {
    if (!app.config.MULLION_TRUST_GATEWAY) {
      throw new Error(
        "MULLION_GATEWAY_LOGOUT_URL requires MULLION_TRUST_GATEWAY=true — refusing to trust a gateway logout target when gateway trust is disabled.",
      );
    }
    const isRootRelative = gatewayLogoutUrl.startsWith("/") && !gatewayLogoutUrl.startsWith("//");
    let isAbsoluteHttp = false;
    try {
      const parsed = new URL(gatewayLogoutUrl);
      isAbsoluteHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      // Root-relative values intentionally do not parse without a base.
    }
    if (!isRootRelative && !isAbsoluteHttp) {
      throw new Error(
        "MULLION_GATEWAY_LOGOUT_URL must be a root-relative path or an absolute HTTP(S) URL.",
      );
    }
  }

  // A partial MULLION_OIDC_* set can't complete discovery or the code
  // exchange — refusing to boot beats failing confusingly on the first
  // login attempt (see isOidcConfigPartial's own doc comment).
  if (app.config.MULLION_ROLE === "primary" && isOidcConfigPartial(app.config)) {
    throw new Error(
      "MULLION_OIDC_* is partially configured — MULLION_OIDC_ISSUER, " +
        "MULLION_OIDC_CLIENT_ID, MULLION_OIDC_CLIENT_SECRET, and " +
        "MULLION_OIDC_REDIRECT_URI must all be set together, or all left empty " +
        "(see issue #30).",
    );
  }

  // A whitespace-only MULLION_AUTH_TOKEN (security audit finding AS2) —
  // e.g. a `.env` line with a trailing space — is exactly the "non-empty
  // but blank after trim" shape services/auth.ts's configuredToken() exists
  // to normalize everywhere at runtime. Refusing to boot on it beats
  // limping along on the inconsistency it used to cause: isAuthEnabled/
  // getAuthMethods (trimmed) reported auth as "disabled" while
  // isValidLoginToken/hasValidBearerToken (untrimmed) still accepted it as
  // a live credential — or, with no OIDC configured, made isAuthEnabled()
  // return false so authPlugin authenticated nothing, leaving
  // the whole dashboard open behind only a log.warn. Same "refuse to boot
  // rather than silently misbehave" posture as every other check in this
  // block.
  if (
    app.config.MULLION_ROLE === "primary" &&
    app.config.MULLION_AUTH_TOKEN !== "" &&
    app.config.MULLION_AUTH_TOKEN.trim() === ""
  ) {
    throw new Error(
      "MULLION_AUTH_TOKEN is set but blank after trimming whitespace — refusing to " +
        "boot with an ambiguous token credential (see security audit finding AS2).",
    );
  }

  // Completes the "every half-configured combination refuses to boot"
  // invariant this block already enforces (issue #603): every check above
  // and below reacts to auth being PARTIALLY set up. This one reacts to it
  // being not set up at all — isAuthEnabled(config) false, no MULLION_OIDC_*
  // either — which means authPlugin authenticates nothing (it only checks
  // the Origin) and every route is reachable with no
  // credential, behind nothing but a boot-time log.warn. That posture is
  // legitimate behind a reverse-proxy gateway (deploy/README.md's primary
  // deployment model), so this doesn't refuse it outright — it just requires
  // the operator to say so explicitly via MULLION_TRUST_GATEWAY, the same
  // "declare the half-configured state you actually want" posture as every
  // other check here.
  if (
    app.config.MULLION_ROLE === "primary" &&
    !isAuthEnabled(app.config) &&
    !app.config.MULLION_TRUST_GATEWAY
  ) {
    throw new Error(
      "no in-process auth is configured (MULLION_AUTH_TOKEN/MULLION_OIDC_*) and " +
        "MULLION_TRUST_GATEWAY is not set — refusing to boot with nothing gating " +
        "access to this process. If a reverse-proxy gateway (e.g. Traefik forwardAuth " +
        "-> Authentik, per deploy/README.md) already authenticates every request " +
        "before it reaches here, set MULLION_TRUST_GATEWAY=true in .env to acknowledge " +
        "that and boot anyway. Otherwise set MULLION_AUTH_TOKEN (issue #19) or " +
        "MULLION_OIDC_* (issue #30). See issue #603.",
    );
  }

  // DB_ENCRYPTION_KEY must decode to exactly 32 bytes — the AES-256-GCM key
  // length EncryptionService's constructor now enforces (security audit
  // finding AS3). Checked here too, not just left to that constructor's own
  // throw, so a bad key fails fast at boot with a clear message instead of
  // surfacing as a runtime 500 on the first encrypt (host token save,
  // GitHub PAT save, ...) — see EncryptionService's own doc comment for the
  // two concrete failure modes this closes (silent no-op key rotation via
  // subarray truncation, and a plain-passphrase value silently decoding to
  // a short key). Empty is fine — that's "encryption disabled", the
  // documented default (src/plugins/env.ts).
  if (app.config.MULLION_ROLE === "primary" && app.config.DB_ENCRYPTION_KEY !== "") {
    const decodedLength = Buffer.from(app.config.DB_ENCRYPTION_KEY, "base64url").length;
    if (decodedLength !== 32) {
      throw new Error(
        `DB_ENCRYPTION_KEY must decode to exactly 32 bytes (got ${decodedLength}) — ` +
          "refusing to boot with a key that would be silently truncated or fail on " +
          "first encrypt (see security audit finding AS3). Generate a valid one with: " +
          `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" ` +
          "(the same command .env.example already documents for this variable).",
      );
    }
  }

  // Preview-host auth token (issue #383, src/plugins/preview-proxy.ts).
  // Gated on MULLION_ROLE === "primary" since previewProxyPlugin never
  // registers on the "agent" role branch below — an agent has nothing for
  // this flag to gate, so it shouldn't refuse to boot over it.
  if (app.config.MULLION_ROLE === "primary" && app.config.PREVIEW_AUTH_REQUIRED) {
    // The bootstrap-token mint route (POST /api/previews/:slug/token, see
    // routes/previews.ts) sits behind authPlugin's own onRequest gate — but
    // that gate authenticates nothing when in-process auth isn't
    // configured (its own early return in src/plugins/auth.ts). Without
    // this check, PREVIEW_AUTH_REQUIRED=true plus no MULLION_AUTH_TOKEN/
    // MULLION_OIDC_* would mean *anyone* who can reach the dashboard origin
    // can mint their own valid bootstrap token and walk straight through
    // the preview gate this flag exists to add — a strictly worse posture
    // than the flag being off, dressed up as a security feature.
    if (!isAuthEnabled(app.config)) {
      throw new Error(
        "PREVIEW_AUTH_REQUIRED is set but no in-process auth (MULLION_AUTH_TOKEN or " +
          "MULLION_OIDC_*) is configured — refusing to boot, since the bootstrap-token " +
          "mint route this flag depends on would otherwise be reachable with no " +
          "credential at all (see issue #383).",
      );
    }
    // Same invariant as the in-process auth check above, for the same
    // reason: without MULLION_SESSION_SECRET there's nothing to sign the
    // bootstrap token/preview cookie with, so this would either crash the
    // first time a preview is opened or (worse) mint an unsigned/forgeable
    // one.
    if (app.config.MULLION_SESSION_SECRET.trim() === "") {
      throw new Error(
        "PREVIEW_AUTH_REQUIRED is set but MULLION_SESSION_SECRET is empty — refusing " +
          "to boot with preview-host auth half-configured (see issue #383).",
      );
    }
  }

  // Issue #1310 — PREVIEW_AUTH_DASHBOARD_URL is optional (unlike the checks
  // above, its absence doesn't leave anything half-configured — the 401
  // page just omits its link), but a value that isn't an absolute http(s)
  // URL can never resolve to anything useful from the preview subdomain's
  // own origin, so this fails fast at boot rather than shipping a dead
  // link an operator only discovers by clicking it.
  const previewAuthDashboardUrl = app.config.PREVIEW_AUTH_DASHBOARD_URL.trim();
  if (app.config.MULLION_ROLE === "primary" && previewAuthDashboardUrl !== "") {
    let isAbsoluteHttp = false;
    try {
      isAbsoluteHttp = ["http:", "https:"].includes(new URL(previewAuthDashboardUrl).protocol);
    } catch {
      // Falls through to the throw below.
    }
    if (!isAbsoluteHttp) {
      throw new Error(
        "PREVIEW_AUTH_DASHBOARD_URL must be an absolute http(s) URL (e.g. " +
          "https://mullion.example.com/) — refusing to boot with a value that can't " +
          "resolve to anything from a preview subdomain's own origin (see issue #1310).",
      );
    }
  }

  await app.register(loggingPlugin);
  await app.register(sensible);
  await app.register(securityPlugin);

  // Issue #1719 (roadmap 8.5) — decorates app.suspendWatcher, the one
  // process-wide watcher that reports "this host just came back from a
  // suspend". Registered for BOTH roles, and BEFORE ptyPlugin and
  // agentEnrollmentPlugin, which both subscribe to it: the keep-awake needs
  // to re-arm after a sleep, and an agent needs to revalidate its
  // credential (which may have been rotated while it slept).
  await app.register(suspendWatcherPlugin);
  // Both roles: every host samples its busy CPU cores.
  await app.register(hostLoadPlugin);

  // Issue #1006 — the frontend's global 429 gate (frontend/src/api/client.ts)
  // tells a global-bucket 429 apart from a per-route one by comparing the
  // response's x-ratelimit-limit header against the configured
  // RATE_LIMIT_MAX. That discriminator silently breaks if any per-route
  // limiter happens to share the same max: a single per-route 429 (e.g. the
  // 10/min login limiter) would then look global and freeze the whole
  // dashboard for the Retry-After window — worse than the bug it fixes.
  // test/plugins/security.test.ts only pins this against the schema
  // DEFAULT (300); an operator who tunes RATE_LIMIT_MAX to any value a
  // per-route limiter also uses (3/5/10/20/30/60/90/120/240/1000/6000, per
  // this repo's own routes/*.ts) needs the SAME guarantee at their own actual
  // value, which only a runtime check can give. Collected via onRoute
  // (registered right after securityPlugin so it sees every route,
  // including internalRoutes' below on the agent-role branch) and asserted
  // at both of this function's return points — see
  // assertNoRateLimitMaxCollision's own call sites. Unlike the
  // MULLION_TRUST_GATEWAY check above, this one necessarily runs AFTER
  // every route (and every resource-binding plugin ahead of them —
  // hooksPlugin's socket, ptyPlugin, ...) has already registered, since it
  // needs the full route table. `await app.close()` before throwing
  // releases those resources first — in production the process exits
  // right after anyway, but a test process reusing the same worker across
  // many `buildApp()` calls (test/setup.ts's per-worker SESSIONS_DIR) would
  // otherwise leak a bound hooks.sock that the next test's own buildApp()
  // then fails to (re)bind.
  const perRouteRateLimitMaxes: number[] = [];
  app.addHook("onRoute", (routeOptions) => {
    const max = (routeOptions.config as { rateLimit?: { max?: number } } | undefined)?.rateLimit
      ?.max;
    if (typeof max === "number") perRouteRateLimitMaxes.push(max);
  });
  async function assertNoRateLimitMaxCollision(): Promise<void> {
    if (perRouteRateLimitMaxes.includes(app.config.RATE_LIMIT_MAX)) {
      await app.close();
      throw new Error(
        `RATE_LIMIT_MAX=${app.config.RATE_LIMIT_MAX} collides with a per-route rate limiter's ` +
          "own max — this breaks the frontend's global-vs-per-route 429 discriminator " +
          "(frontend/src/api/client.ts, issue #1006), which relies on no per-route limiter ever " +
          "sharing the app-wide ceiling. Choose a different RATE_LIMIT_MAX.",
      );
    }
  }

  // `tasks.open_review_points` is the reconciler's own: a route answering with a
  // raw task row (top level or as `task`) must not carry it.
  app.addHook("preSerialization", async (_request, _reply, payload) =>
    withoutOpenReviewPoints(payload),
  );

  // The SSRF-pinning agents (issue #250) are lazily built module state shared
  // by every outbound caller, not a plugin — but they pool keep-alive sockets,
  // so they still need releasing on shutdown or a closed app can keep the
  // process (and, in the suite, the test worker) alive.
  app.addHook("onClose", async () => {
    await closePinnedConnectors();
  });

  if (app.config.MULLION_ROLE === "agent") {
    // No app.db/app.encryption on an agent — intent lives only on the
    // primary. dbPlugin, staticPlugin (there's no frontend to serve here),
    // and every DB-backed product route are deliberately skipped. ptyPlugin
    // still registers (an agent's whole job is running PtyManager locally),
    // but with no dbPlugin registered first, its reconciler gate (see
    // src/plugins/pty.ts) must never touch app.db. hooksPlugin registers
    // here too (issue #172): an agent spawns hook-emitting sessions exactly
    // like the primary does. hooksPlugin does read app.db now (issue #405's
    // agent-guide setting lookup), but only conditionally (`app.db ? ... :
    // DEFAULT_SETTINGS`) — it still has no hard role-specific gate, it just
    // falls back to defaults when there's no settings DB to read.
    // browserPlugin first: ptyPlugin/hooksPlugin read app.browserEnabled.
    await app.register(browserPlugin);
    await app.register(ptyPlugin);
    // How much CPU each background session and everything else use.
    await app.register(resourceUsagePlugin);
    // No ordering dependency beyond ptyPlugin having already registered
    // (device.ts calls the same pure ensureSessionsDir() pty.ts exports —
    // see that function's own comment). Stays inert unless DEVICE_ENABLED.
    await app.register(devicePlugin);
    await app.register(hooksPlugin);
    // Issue #941 — an agent host spawns sessions and owns a filesystem
    // exactly like the primary does, so it needs its own boot-time bundle
    // sync too (its `app.db` is absent). Issue #1089 — bundleSyncPlugin's own
    // readInjectMullionBundle no longer falls back to DEFAULT_SETTINGS
    // (unconditionally `true`) for that case: it consults this host's own
    // persisted flag instead (services/agent-bundle-state.ts), so a prior
    // `/api/bundle-sync/remove` fan-out actually stays removed across this
    // process's own restarts. hooksPlugin's own settings reads on this
    // branch are unrelated and still fall back to DEFAULT_SETTINGS (a
    // per-session, spawn-time default with an explicit-value override on
    // every current spawn path — see plugins/pty.ts's own comment).
    await app.register(bundleSyncPlugin);
    await app.register(websocketPlugin);
    // After ptyPlugin (reads app.pty.hookSocketPath to place the local
    // ssh-agent.sock next to hooks.sock). Before internalRoutes: decorates
    // app.sshAgentBridgeConnection, which its own `/internal/ws/ssh-agent`
    // route (registered inside internalRoutes) reads/writes.
    await app.register(sshAgentPlugin);
    // Before internalRoutes: decorates app.controlRelayConnection, which the
    // /internal/ws/control-relay route reads/writes (#1656).
    await app.register(controlRelayPlugin);
    await app.register(healthRoute);
    // Registers with the primary and keeps the machine credential renewed
    // (issue #245 / #2568). Inert without MULLION_PRIMARY_URL and a stored
    // agent-identity.json — which src/app.ts's boot check above requires.
    await app.register(agentEnrollmentPlugin);
    // Before internalRoutes: decorates app.agentChannelRequestToken, the only
    // credential internalRoutes' onRequest gate accepts (issue #3618).
    await app.register(agentChannelClientPlugin);
    await app.register(internalRoutes);
    await assertNoRateLimitMaxCollision();
    return app;
  }

  // dbPlugin must register before ptyPlugin: ptyPlugin's reconciler reads
  // app.db (via getStoredSettings) as soon as it's registered.
  await app.register(dbPlugin);
  // Issue #3619 — warn once per process if any host row has no machine
  // identity and so cannot connect until it is re-paired.
  warnHostsNeedingRepairAtBoot(app);
  await app.register(runtimeSettingsPlugin);
  // browserPlugin before ptyPlugin/hooksPlugin: they read app.browserEnabled,
  // resolved once at boot from the env default + the stored Settings override.
  await app.register(browserPlugin);
  await app.register(ptyPlugin);
  // How much CPU each background session and everything else use.
  await app.register(resourceUsagePlugin);
  // Must register after BOTH dbPlugin (needs app.db) and ptyPlugin (needs
  // app.pty.onEvent() to subscribe to) — same ordering logic as the
  // dbPlugin-before-ptyPlugin comment just above. See its own doc comment
  // for the cross-host capture scope and the agent-role no-op guard.
  await app.register(eventStorePlugin);
  // Same ordering requirement as eventStorePlugin just above (needs both
  // app.db and app.pty.onEvent) — see plugins/push.ts's own doc comment.
  await app.register(pushPlugin);
  // #4176 — same ordering requirement as eventStorePlugin (app.db, app.pty).
  await app.register(taskUsagePlugin);
  // Same posture as browserPlugin just above — see the agent-role branch's
  // own comment on devicePlugin for its ordering requirement.
  await app.register(devicePlugin);
  // #3511 — the primary is its own local host: warm its capability cache at
  // boot (an agent does so from its probe routes), so the first device or
  // server-info request on a Mac does not wait out a cold Xcode probe.
  warmCapabilitiesOnReady(app);
  // hooksPlugin must register after ptyPlugin: it reads app.pty.hookSocketPath
  // and app.pty.resolveToken(), both only available once ptyPlugin has
  // decorated app.pty.
  await app.register(hooksPlugin);
  // Issue #941 — boot-time host-local bundle sync, primary branch. See
  // bundleSyncPlugin's own doc comment for the fire-and-forget onReady
  // idiom and the test-isolation guard. No ordering dependency on dbPlugin/
  // ptyPlugin beyond needing `app.db` to exist if it's going to be read at
  // all (readInjectMullionBundle falls back to DEFAULT_SETTINGS otherwise).
  await app.register(bundleSyncPlugin);
  // Post-ship audit follow-up (#873, PR5e) — the primary's own local
  // sessions get a bridge-backed SSH_AUTH_SOCK too now, same as an agent
  // host. Needs app.pty.hookSocketPath (ptyPlugin, above) for its socket
  // directory; its openChannel closure reads app.connectedBridges lazily
  // at call time, not here, so it doesn't need agentBridgePlugin (much
  // later in this function) to have registered first — see sshAgentPlugin's
  // own doc comment.
  await app.register(sshAgentPlugin);
  await app.register(githubPRPollerPlugin);
  await app.register(taskWatcherPlugin);
  await app.register(cliAutomationPlugin);
  // Must run before the app starts (see registerDispatchCleanup's own doc
  // comment — `app.addHook` throws once Fastify considers the instance
  // "started", which happens on the very first request/inject) — not a
  // plugin itself, just the eager `onClose` registration task-dispatch.ts's
  // opportunistic sweep needs to track and cancel its own pending timers.
  registerDispatchCleanup(app);
  registerIssueStatusCleanup(app);
  await app.register(webhookReconcilerPlugin);
  await app.register(gitFetcherPlugin);
  await app.register(sessionGithubRefresherPlugin);
  await app.register(sessionWorktreeSweepPlugin);
  await app.register(hostHeartbeatPlugin);
  // Issue #1052 — primary-only periodic cleanup of expired `bridges` rows
  // (issuePairingCode creates a new row per Settings interaction; rows
  // past their pairing TTL or, post-redeem, past their session TTL + buffer
  // accumulate otherwise). Inert on the agent role (no `bridges` table to
  // sweep). No ordering dependency — only needs app.db, which dbPlugin
  // above has already registered.
  await app.register(bridgeCleanupPlugin);
  await app.register(reviewMarkerSweepPlugin);
  await app.register(websocketPlugin);
  // authPlugin must register before previewProxyPlugin: both install a
  // global onRequest hook, and onRequest hooks run in registration order —
  // this is what lets authPlugin's hook reject an unauthenticated
  // preview-host HTTP request before previewProxyPlugin's own onRequest
  // hook gets a chance to proxy it. (Not before websocketPlugin for any
  // functional reason — see src/plugins/auth.ts's own comment on why it
  // doesn't gate the preview-host WS upgrade path at all.)
  await app.register(authPlugin);
  // previewProxyPlugin must register *after* websocketPlugin, not just
  // after dbPlugin (its other hard dependency, for app.db): it needs
  // @fastify/websocket's own 'upgrade' listener to already be attached to
  // app.server so it can capture and wrap it (see its own comment) — Node's
  // EventEmitter has no stopPropagation, so the only reliable way to make
  // sure a preview-host upgrade is handled by exactly one of "this plugin"
  // or "@fastify/websocket's normal routing" is to own the single
  // dispatcher and explicitly choose which one runs, rather than relying on
  // registration-order racing (an earlier version tried registering ahead
  // of websocketPlugin instead — this phase's own test suite caught the
  // result: both handlers wrote to the same socket, corrupting the
  // WebSocket frame stream).
  // Perf audit finding A4/A6 — no compression at all today (a 1.39 MB JS
  // bundle and a 443 KB /api/sessions payload both go over the wire raw).
  // @fastify/compress wires itself in via an `onRoute` hook (fired once per
  // registered route, at registration time, not a request-time global
  // onSend) — so it only ever needs to be registered BEFORE the routes it
  // should cover: staticPlugin (its own docs call this out explicitly) and
  // every API route below. That `onRoute` mechanism is also why
  // previewProxyPlugin's relayed responses are NOT covered by this,
  // registration order notwithstanding: that plugin intercepts requests via
  // a bare `onRequest` hook (see its own comment on why — it needs to own
  // the single dispatcher for a preview-host request/WS-upgrade), never
  // registering an actual Fastify route for the proxied path, so
  // @fastify/compress's onRoute hook never fires for it. Left uncompressed
  // deliberately rather than plumbing a manual reply.compress() call
  // through relayFetchResponse (services/http-proxy.ts) — out of scope for
  // this change, which only ever measured/promised static assets (A4) and
  // JSON API responses (A6).
  //
  // globalDecompression is explicitly off: this plugin's default also
  // installs a REQUEST-decompression preParsing hook app-wide, which sits
  // in front of a raw-body signature path — webhooks.ts's GitHub HMAC
  // verification — which needs the exact bytes the client sent, not a
  // transparently-decompressed body. Nothing
  // sends a compressed request today (no caller sets Content-Encoding), so
  // this is currently a no-op either way, but response compression is all
  // A4/A6 asked for — leaving request decompression on would be an
  // unrelated, unreviewed expansion of what sits in front of those two
  // signature checks.
  await app.register(compress, { globalDecompression: false });
  await app.register(previewProxyPlugin);
  await app.register(staticPlugin);

  await app.register(rootRoute);
  await app.register(healthRoute);
  await app.register(authRoute);
  await app.register(projectsRoute);
  await app.register(fsRoute);
  await app.register(projectGitHubWritesRoute);
  await app.register(sessionsRoute);
  await app.register(sessionsRestoreRoute);
  await app.register(sessionsHandoffRoute);
  await app.register(sessionQueuedPromptsRoute);
  await app.register(sessionHtmlItemsRoute);
  await app.register(workspacesRoute);
  await app.register(groupsRoute);
  await app.register(agentsRoute);
  // Issue #944/#945 — host-local bundle-sync status/resync/remove, primary
  // role only (see bundle-sync.ts's own module comment for why no
  // per-project/per-host branching is needed here). Registered near
  // agentsRoute/projectSetupRoute, the other host-local-only routes.
  await app.register(bundleSyncRoute);
  await app.register(actionsRoute);
  await app.register(serverInfoRoute);
  await app.register(terminalPaletteRoute);
  await app.register(systemResourcesRoute);
  await app.register(leftoverWorktreesRoute);
  await app.register(githubRequestStatsRoute);
  await app.register(updatesRoute);
  await app.register(settingsRoute);
  await app.register(workflowConventionsRoute);
  await app.register(opencodeModelsRoute);
  await app.register(pushRoute);
  await app.register(hostsRoute);
  await app.register(agentLatestRoute);
  await app.register(cliJobsRoute);
  await app.register(hostAdoptionRoute);
  await app.register(enrollmentRoute);
  await app.register(hostPairingRoute);
  await app.register(automationTokensRoute);
  // agentBridgePlugin decorates app.connectedBridges — must register
  // before agentBridgeRoute, which reads/writes it (see the plugin's own
  // comment on why this needs fastify-plugin at all). sshAgentFanoutPlugin
  // must register between the two: after agentBridgePlugin (reads
  // app.connectedBridges inside its own reconcile logic) and before
  // agentBridgeRoute (calls the app.reconfigureSshAgentFanout() decoration
  // it provides, on every bridge connect/disconnect).
  await app.register(agentBridgePlugin);
  await app.register(sshAgentFanoutPlugin);
  await app.register(controlRelayFanoutPlugin);
  await app.register(agentBridgeRoute);
  await app.register(agentChannelPlugin);
  await app.register(agentChannelRoute);
  await app.register(integrationsRoute);
  await app.register(webhookRoutes);
  await app.register(previewTargetsRoute);
  await app.register(previewsRoute);
  await app.register(browserDestinationsRoute);
  await app.register(projectUrlsRoute);
  await app.register(agentRulesRoute);
  await app.register(projectFilesRoute);
  await app.register(projectToolingRoute);
  await app.register(reviewRequestRoute);
  await app.register(taskPushRoute);
  await app.register(taskFeatureRoutes);
  await app.register(taskPartsRoutes);
  await app.register(taskProposalsRoute);
  await app.register(taskWorkflowRoute);
  await app.register(taskPlacementPreviewRoute);
  await app.register(reviewsRoute);
  await app.register(projectSetupRoute);
  await app.register(dockConfigRoute);
  await app.register(dockControlsRoute);
  await app.register(skillsRoute);
  await app.register(browserCookiesRoute);
  await app.register(browserUrlsRoute);
  await app.register(tasksRoute);
  await app.register(issueLintRoute);
  await app.register(taskMergeRoute);
  await app.register(taskCiRerunRoute);
  await app.register(taskAdoptRemoteHeadRoute);
  await app.register(taskBlockingAlertDismissRoute);
  await app.register(demoFixturesRoute);
  await app.register(terminalRoute);
  await app.register(githubWSRoute);
  await app.register(tasksWSRoute);
  await app.register(browserRoute);
  await app.register(deviceRoute);
  await app.register(devicesRoute);
  await app.register(devicesQrPairingRoute);
  await app.register(avdsRoute);
  await app.register(browserAutomationRoute);
  await app.register(eventsRoute);

  // Registered last: it dispatches by re-entering the routes above via
  // app.inject() (see its own doc comment), so it has no functional
  // ordering dependency on any of them — placed here only to keep this
  // meta/transport layer visually grouped after the full route surface it
  // sits on top of. Its one real dependency, app.pty.controlSocketPath, is
  // satisfied by ptyPlugin above; it no-ops for the "agent" role internally.
  await app.register(controlSocketPlugin);

  await assertNoRateLimitMaxCollision();
  return app;
}
