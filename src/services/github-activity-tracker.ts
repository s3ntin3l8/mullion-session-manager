type RepoState = "active" | "quiet" | "stalled";

interface RepoActivity {
  state: RepoState;
  // null = no webhook since this process started.
  lastWebhookAt: number | null;
  lastActiveAt: number | null;
  firstSeenAt: number;
  hasOpenPrs: boolean;
}

// Tracks per-repo activity for the adaptive poller, which asks it how long to
// wait before refreshing each repo. A repo is "active" while it has open PRs or
// saw activity within activeTimeoutMs, "quiet" otherwise, and "stalled" when it
// is active but no webhook has arrived for staleThresholdMs. Silence alone never
// makes a quiet repo faster. Repo keys are case-insensitive, as on GitHub.
export class ActivityTracker {
  private repos = new Map<string, RepoActivity>();
  private activeIntervalMs: number;
  private quietIntervalMs: number;
  private quietWebhookIntervalMs: number;
  private readonly activeTimeoutMs: number;
  private staleThresholdMs: number;
  // Repos whose cached PR status a webhook (or Mullion's own write) has made
  // out of date, and the poller's hook to refresh them soon (see markDirty).
  private dirty = new Set<string>();
  private pullForward: ((repoKey: string) => void) | null = null;
  private retuned: (() => void) | null = null;

  constructor(
    opts: {
      activeIntervalMs?: number;
      quietIntervalMs?: number;
      quietWebhookIntervalMs?: number;
      activeTimeoutMs?: number;
      staleThresholdMs?: number;
    } = {},
  ) {
    this.activeIntervalMs = opts.activeIntervalMs ?? 15_000;
    this.quietIntervalMs = opts.quietIntervalMs ?? 60_000;
    this.quietWebhookIntervalMs = opts.quietWebhookIntervalMs ?? 300_000;
    this.activeTimeoutMs = opts.activeTimeoutMs ?? 120_000;
    this.staleThresholdMs = opts.staleThresholdMs ?? 300_000;
  }

  // Live retune from Settings → Integrations; the poller re-times what it has
  // already scheduled (onRetune).
  setIntervals(opts: {
    activeIntervalMs: number;
    quietIntervalMs: number;
    quietWebhookIntervalMs?: number;
    staleThresholdMs: number;
  }): void {
    this.activeIntervalMs = opts.activeIntervalMs;
    this.quietIntervalMs = opts.quietIntervalMs;
    this.quietWebhookIntervalMs = opts.quietWebhookIntervalMs ?? this.quietWebhookIntervalMs;
    this.staleThresholdMs = opts.staleThresholdMs;
    this.retuned?.();
  }

  get quietInterval(): number {
    return this.quietIntervalMs;
  }

  getIntervalFor(repoKey: string): number {
    const activity = this.repos.get(repoKey.toLowerCase());
    if (!activity) return this.quietIntervalMs;

    const now = Date.now();
    const active =
      activity.hasOpenPrs ||
      (activity.lastActiveAt !== null && now - activity.lastActiveAt <= this.activeTimeoutMs);

    if (!active) {
      activity.state = "quiet";
      return activity.lastWebhookAt === null ? this.quietIntervalMs : this.quietWebhookIntervalMs;
    }
    if (now - (activity.lastWebhookAt ?? activity.firstSeenAt) > this.staleThresholdMs) {
      activity.state = "stalled";
      return this.activeIntervalMs * 2;
    }
    activity.state = "active";
    return this.activeIntervalMs;
  }

  private entry(repoKey: string): RepoActivity {
    const key = repoKey.toLowerCase();
    let activity = this.repos.get(key);
    if (!activity) {
      activity = {
        state: "quiet",
        lastWebhookAt: null,
        lastActiveAt: null,
        firstSeenAt: Date.now(),
        hasOpenPrs: false,
      };
      this.repos.set(key, activity);
    }
    return activity;
  }

  recordWebhook(repoKey: string): void {
    const activity = this.entry(repoKey);
    activity.lastWebhookAt = Date.now();
    activity.lastActiveAt = activity.lastWebhookAt;
    this.getIntervalFor(repoKey);
  }

  recordPollResult(repoKey: string, hasOpenPrs: boolean): void {
    const activity = this.entry(repoKey);
    activity.hasOpenPrs = hasOpenPrs;
    if (hasOpenPrs) activity.lastActiveAt = Date.now();
    this.getIntervalFor(repoKey);
  }

  /** The poller registers how to bring one repo's refresh forward. */
  onPullForward(fn: ((repoKey: string) => void) | null): void {
    this.pullForward = fn;
  }

  /** The poller registers how to re-time its schedule after a settings change. */
  onRetune(fn: (() => void) | null): void {
    this.retuned = fn;
  }

  /**
   * This repo's PR/CI state changed: remember it and ask the poller to refresh
   * it soon. The cache is NOT cleared — readers keep serving the last answer
   * (stale) until that refresh replaces it.
   */
  markDirty(repoKey: string): void {
    const key = repoKey.toLowerCase();
    this.dirty.add(key);
    this.pullForward?.(key);
  }

  isDirty(repoKey: string): boolean {
    return this.dirty.has(repoKey.toLowerCase());
  }

  hasDirty(): boolean {
    return this.dirty.size > 0;
  }

  /**
   * A refresh of this repo is starting (or nothing can refresh it). A webhook
   * landing mid-refresh re-dirties it. No argument clears everything.
   */
  clearDirty(repoKey?: string): void {
    if (repoKey === undefined) this.dirty.clear();
    else this.dirty.delete(repoKey.toLowerCase());
  }

  /** Test-only introspection. */
  getStateForTests(repoKey: string): RepoState | undefined {
    return this.repos.get(repoKey.toLowerCase())?.state;
  }

  clearForTests(): void {
    this.repos.clear();
    this.dirty.clear();
  }
}

declare module "fastify" {
  interface FastifyInstance {
    githubActivityTracker?: ActivityTracker;
  }
}
