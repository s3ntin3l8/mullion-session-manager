import { describe, it, expect } from "vitest";
import {
  deepMerge,
  sanitizeSettings,
  sanitizeExternalReadRoots,
  mergeSettings,
  DEFAULT_SETTINGS,
} from "../../src/services/settings.js";
import { sanitizeOptInIds } from "../../src/services/cleanup-opt-ins.js";
import { SESSION_STATUSES } from "../../src/services/session-status.js";

describe("deepMerge", () => {
  it("never writes a property name sourced from the patch, so __proto__ can't pollute", () => {
    // JSON.parse builds "__proto__" as an ordinary own-enumerable key
    // (it bypasses the accessor), so a PATCH body reaching deepMerge is an
    // attacker-controlled source — this is the shape a prototype-pollution
    // payload takes. deepMerge only ever writes keys drawn from `base`, so
    // "__proto__" (absent from base) is never touched.
    const patch = JSON.parse('{"__proto__":{"polluted":"yes"},"theme":"light"}') as unknown;

    const result = deepMerge({ theme: "dark" }, patch) as Record<string, unknown>;

    expect(result.theme).toBe("light");
    expect(Object.prototype as Record<string, unknown>).not.toHaveProperty("polluted");
  });

  it("silently drops patch keys that aren't part of base's known shape", () => {
    const base = { theme: "dark" };
    const result = deepMerge(base, { theme: "light", bogusUnknownField: "x" });
    expect(result).toEqual({ theme: "light" });
  });

  it("merges nested plain objects while leaving unrelated sibling keys untouched", () => {
    const base = { a: { x: 1, y: 2 }, b: "unchanged" };
    const result = deepMerge(base, { a: { x: 9 } });
    expect(result).toEqual({ a: { x: 9, y: 2 }, b: "unchanged" });
  });

  it("replaces arrays outright rather than merging element-wise", () => {
    const base = { list: [1, 2, 3] };
    const result = deepMerge(base, { list: [] });
    expect(result.list).toEqual([]);
  });

  it("ignores a type-mismatched leaf value instead of persisting it", () => {
    // A string where the base has a number (e.g. Settings.tsx's fontSize
    // slider paired with a hand-crafted PATCH body) must not corrupt the
    // field — getStoredSettings re-merges the same stored blob over
    // DEFAULT_SETTINGS on every read, so a wrong-typed value, once written,
    // would otherwise never self-heal.
    const base = { fontSize: 14 };
    const result = deepMerge(base, { fontSize: "huge" });
    expect(result.fontSize).toBe(14);
  });

  it("ignores a wrong-shape subtree instead of collapsing it to a scalar", () => {
    const base = { terminal: { fontSize: 14 } };
    const result = deepMerge(base, { terminal: 5 });
    expect(result).toEqual({ terminal: { fontSize: 14 } });
  });

  it("ignores a null patch value for a field that is never null", () => {
    const base = { terminal: { fontSize: 14 } };
    const result = deepMerge(base, { terminal: null });
    expect(result).toEqual({ terminal: { fontSize: 14 } });
  });

  // Regression (issue #957/#958): opencode.implementerModel and friends are
  // this schema's first fields whose default is `null`. Before the
  // `defaults` param existed, `sameType(base, value)` unconditionally
  // rejected the patch whenever EITHER side was null — so a null-defaulted
  // field could never receive its first value (null -> string) NOR be
  // cleared back to null once set (string -> null). A value picked in
  // Settings -> Models would silently never persist through
  // PATCH /api/settings. These mirror frontend/src/settingsMerge.test.ts's
  // identical cases for the frontend copy.
  describe("a field whose declared default is null", () => {
    it("accepts a first-ever value (null -> string)", () => {
      const defaults = { model: null as string | null };
      const base = { model: null as string | null };
      const result = deepMerge(base, { model: "anthropic/claude-sonnet-4-5" }, defaults);
      expect(result.model).toBe("anthropic/claude-sonnet-4-5");
    });

    it("accepts clearing an already-set value back to null (string -> null)", () => {
      const defaults = { model: null as string | null };
      const base = { model: "anthropic/claude-sonnet-4-5" as string | null };
      const result = deepMerge(base, { model: null }, defaults);
      expect(result.model).toBeNull();
    });

    it("still rejects a non-scalar patch (object) for a null-defaulted field", () => {
      const defaults = { model: null as unknown };
      const base = { model: null as unknown };
      const result = deepMerge(base, { model: { nested: true } }, defaults);
      expect(result.model).toBeNull();
    });

    // Code review on the first version of this fix caught that a
    // null-defaulted field accepted ANY scalar type (string/number/boolean),
    // not just the field's actual `string | null` type — a
    // `{opencode:{implementerModel: 42}}` PATCH would have silently
    // corrupted a string field (sanitizeSettings doesn't touch
    // settings.opencode, so nothing would repair it). `defaultValue === null`
    // proves nullability but nothing about the non-null type, so the check
    // is narrowed to `string` specifically (every current null-defaulted
    // field's real type), not "any JSON scalar."
    it("rejects a number or boolean patch for a null-defaulted (string-typed) field", () => {
      const defaults = { model: null as unknown };
      const base = { model: null as unknown };
      expect(deepMerge(base, { model: 42 }, defaults).model).toBeNull();
      expect(deepMerge(base, { model: true }, defaults).model).toBeNull();
    });
  });

  it("a field whose default is non-null still rejects null (no unintended relaxation)", () => {
    const defaults = { theme: "dark" };
    const base = { theme: "dark" };
    const result = deepMerge(base, { theme: null }, defaults);
    expect(result.theme).toBe("dark");
  });
});

describe("sanitizeExternalReadRoots", () => {
  it("keeps absolute and ~/ directories, trims trailing slashes and collapses duplicates", () => {
    expect(
      sanitizeExternalReadRoots([
        "~/.claude/plans/",
        "~/.claude/plans",
        "  /opt/plans//  ",
        "/srv/a",
      ]),
    ).toEqual(["~/.claude/plans", "/opt/plans", "/srv/a"]);
  });

  it("drops the too-broad, relative, traversing, NUL and non-string entries", () => {
    expect(
      sanitizeExternalReadRoots([
        "~",
        "/",
        "///",
        "",
        "   ",
        "relative/dir",
        "~user/x",
        "~/a/../b",
        "/a/../etc",
        "/ok\0bad",
        42,
        null,
      ]),
    ).toEqual([]);
  });

  it("returns [] for a non-array and handles a long run of slashes", () => {
    expect(sanitizeExternalReadRoots("~/x")).toEqual([]);
    expect(sanitizeExternalReadRoots([`/a${"/".repeat(100_000)}`])).toEqual(["/a"]);
  });
});

describe("sanitizeSettings — the Runway provider map (issue #29)", () => {
  it("keeps a __proto__ key as an ordinary own property, leaving Object.prototype untouched", () => {
    // The provider id is operator-supplied and becomes a property NAME, so
    // the naive `out[key] = value` would hand `__proto__` to the prototype
    // setter. The map is built with a null-prototype object and
    // `Object.defineProperty` instead, so the key is just an own property
    // that nothing looks up. This pins that against a future simplification
    // back to the assignment form.
    // sanitizeSettings is called directly, not through mergeSettings: the
    // merge path drops "__proto__" on the way in (deepMerge only ever
    // writes keys drawn from the base), so going through it would test
    // deepMerge rather than the sanitiser.
    //
    // JSON.parse builds "__proto__" as an ordinary own-enumerable key (it
    // bypasses the accessor), so the name really does reach the sanitiser
    // as operator-supplied input.
    const providerMap = JSON.parse('{"__proto__":"claude","anthropic":"claude"}') as Record<
      string,
      string
    >;

    const result = sanitizeSettings({
      ...DEFAULT_SETTINGS,
      runway: { ...DEFAULT_SETTINGS.runway, providerMap },
    });

    expect(Object.prototype as Record<string, unknown>).not.toHaveProperty("claude");
    expect(result.runway.providerMap["__proto__"]).toBe("claude");
    expect(result.runway.providerMap.anthropic).toBe("claude");
  });

  it("keeps an operator-added mapping and honours a removed default (#1841)", () => {
    // deepMerge only carries keys the base already has, so without the raw
    // map taking over, `chatgpt` would vanish and `opencode` would return.
    const loaded = mergeSettings({
      runway: { providerMap: { anthropic: "claude", chatgpt: "codex" } },
    });
    expect({ ...loaded.runway.providerMap }).toEqual({ anthropic: "claude", chatgpt: "codex" });
  });

  it("defaults to the verified provider → agent map (#1841)", () => {
    expect(mergeSettings({}).runway.providerMap).toEqual({
      anthropic: "claude",
      opencode: "opencode/opencode-go",
      chatgpt: "codex",
      antigravity: "agy",
      minimax: "mcode",
    });
  });

  it("accepts a list of targets and cleans it (#2054)", () => {
    const loaded = mergeSettings({
      runway: {
        providerMap: {
          minimax: [" mcode ", "opencode/minimax-coding-plan", "mcode", "", 7],
          empty: [],
          junk: 3,
        },
      },
    });
    expect({ ...loaded.runway.providerMap }).toEqual({
      minimax: ["mcode", "opencode/minimax-coding-plan"],
    });
  });

  it("drops an empty provider id or agent name", () => {
    const result = sanitizeSettings({
      ...DEFAULT_SETTINGS,
      runway: {
        ...DEFAULT_SETTINGS.runway,
        providerMap: { "": "claude", anthropic: "" },
      },
    });
    expect(Object.keys(result.runway.providerMap)).toEqual([]);
  });
});

describe("sanitizeSettings", () => {
  it("keeps only allowlisted ~/.cache ids in diskCleanup.cacheDirs (#1606)", () => {
    const dirty = mergeSettings({
      diskCleanup: { cacheDirs: ["pip", "../../.ssh", "pip", "go-build", 3] },
    });
    expect(sanitizeSettings(dirty).diskCleanup.cacheDirs).toEqual(["pip", "go-build"]);
    expect(sanitizeSettings(mergeSettings({})).diskCleanup.cacheDirs).toEqual([]);
  });

  it("keeps diskCleanup.turboMaxAgeDays a whole number of days from 0 to 365", () => {
    const age = (v: unknown) =>
      sanitizeSettings(mergeSettings({ diskCleanup: { turboMaxAgeDays: v } })).diskCleanup
        .turboMaxAgeDays;
    expect(age(undefined)).toBe(7);
    expect(age(0)).toBe(0);
    expect(age(3.9)).toBe(3);
    expect(age(-1)).toBe(7);
    expect(age(9999)).toBe(7);
    expect(age("2")).toBe(7);
  });

  it("keeps only allowlisted ids in diskCleanup.optIns", () => {
    const dirty = mergeSettings({
      diskCleanup: { optIns: ["docker-volumes", "rm -rf", "docker-volumes", 7] },
    });
    expect(sanitizeSettings(dirty).diskCleanup.optIns).toEqual(["docker-volumes"]);
    expect(sanitizeSettings(mergeSettings({})).diskCleanup.optIns).toEqual([]);
    expect(sanitizeOptInIds("docker-volumes")).toEqual([]);
    expect(sanitizeOptInIds(undefined)).toEqual([]);
  });

  it("clamps out-of-range and non-finite numeric fields to their defaults", () => {
    const dirty = mergeSettings({
      terminal: { fontSize: 999, padding: -1, scrollback: -1, reconnect: { maxAttempts: 0 } },
      notifications: { idleThresholdSeconds: 0 },
      sessions: { reconcileIntervalSeconds: 0 },
    });

    expect(dirty.terminal.fontSize).toBe(DEFAULT_SETTINGS.terminal.fontSize);
    expect(dirty.terminal.padding).toBe(DEFAULT_SETTINGS.terminal.padding);
    expect(dirty.terminal.scrollback).toBe(DEFAULT_SETTINGS.terminal.scrollback);
    expect(dirty.terminal.reconnect.maxAttempts).toBe(
      DEFAULT_SETTINGS.terminal.reconnect.maxAttempts,
    );
    expect(dirty.notifications.idleThresholdSeconds).toBe(
      DEFAULT_SETTINGS.notifications.idleThresholdSeconds,
    );
    expect(dirty.sessions.reconcileIntervalSeconds).toBe(
      DEFAULT_SETTINGS.sessions.reconcileIntervalSeconds,
    );
  });

  it("passes in-range numeric fields through untouched", () => {
    const result = mergeSettings({
      terminal: { fontSize: 18, padding: 8 },
      sessions: { reconcileIntervalSeconds: 120 },
    });
    expect(result.terminal.fontSize).toBe(18);
    expect(result.terminal.padding).toBe(8);
    expect(result.sessions.reconcileIntervalSeconds).toBe(120);
  });

  it("clamps an out-of-range staleErrorSeconds to its default (fix: transient status clearing)", () => {
    const dirty = mergeSettings({ sessions: { staleErrorSeconds: 0 } });
    expect(dirty.sessions.staleErrorSeconds).toBe(DEFAULT_SETTINGS.sessions.staleErrorSeconds);
  });

  it("passes an in-range staleErrorSeconds through untouched", () => {
    const result = mergeSettings({ sessions: { staleErrorSeconds: 300 } });
    expect(result.sessions.staleErrorSeconds).toBe(300);
  });

  it("clamps an out-of-range staleBusySeconds to its default (issue #320 follow-up)", () => {
    const dirty = mergeSettings({ sessions: { staleBusySeconds: 0 } });
    expect(dirty.sessions.staleBusySeconds).toBe(DEFAULT_SETTINGS.sessions.staleBusySeconds);
  });

  it("passes an in-range staleBusySeconds through untouched", () => {
    const result = mergeSettings({ sessions: { staleBusySeconds: 3600 } });
    expect(result.sessions.staleBusySeconds).toBe(3600);
  });

  it("issue #213: eventPersistence defaults off and eventRetentionDays defaults to 30", () => {
    expect(DEFAULT_SETTINGS.sessions.eventPersistence).toBe(false);
    expect(DEFAULT_SETTINGS.sessions.eventRetentionDays).toBe(30);
  });

  it("issue #213: clamps a negative eventRetentionDays to its default", () => {
    const dirty = mergeSettings({ sessions: { eventRetentionDays: -5 } });
    expect(dirty.sessions.eventRetentionDays).toBe(DEFAULT_SETTINGS.sessions.eventRetentionDays);
  });

  it("issue #213: passes 0 (unlimited/no sweep) through untouched, not as an out-of-range value", () => {
    const result = mergeSettings({ sessions: { eventRetentionDays: 0 } });
    expect(result.sessions.eventRetentionDays).toBe(0);
  });

  it("issue #213: passes an in-range eventRetentionDays through untouched", () => {
    const result = mergeSettings({ sessions: { eventRetentionDays: 90 } });
    expect(result.sessions.eventRetentionDays).toBe(90);
  });

  it("issue #213: clamps an out-of-range (>3650) eventRetentionDays to its default", () => {
    const dirty = mergeSettings({ sessions: { eventRetentionDays: 999_999 } });
    expect(dirty.sessions.eventRetentionDays).toBe(DEFAULT_SETTINGS.sessions.eventRetentionDays);
  });

  it("issue #213: eventPersistence toggles via deepMerge like any other boolean setting", () => {
    const result = mergeSettings({ sessions: { eventPersistence: true } });
    expect(result.sessions.eventPersistence).toBe(true);
  });

  it("issue #213: eventRetentionPerSession defaults to 0 (unlimited)", () => {
    expect(DEFAULT_SETTINGS.sessions.eventRetentionPerSession).toBe(0);
  });

  it("issue #213: clamps a negative eventRetentionPerSession to its default", () => {
    const dirty = mergeSettings({ sessions: { eventRetentionPerSession: -5 } });
    expect(dirty.sessions.eventRetentionPerSession).toBe(
      DEFAULT_SETTINGS.sessions.eventRetentionPerSession,
    );
  });

  it("issue #213: passes 0 (unlimited/no cap) through untouched, not as an out-of-range value", () => {
    const result = mergeSettings({ sessions: { eventRetentionPerSession: 0 } });
    expect(result.sessions.eventRetentionPerSession).toBe(0);
  });

  it("issue #213: passes an in-range eventRetentionPerSession through untouched", () => {
    const result = mergeSettings({ sessions: { eventRetentionPerSession: 500 } });
    expect(result.sessions.eventRetentionPerSession).toBe(500);
  });

  // Hermes review, PR #563 (round 4) — deliberately NOT the same behavior
  // as eventRetentionDays' own out-of-range-high test above: that field's
  // fallback (30) is still a bounded value, but this field's fallback (0)
  // IS "unlimited" — falling back on a too-high value here would silently
  // disable the cap instead of honoring the operator's clear "I want a
  // large cap" intent. Clamps to the bound instead (safeSentinelNumber,
  // same reasoning as maxConcurrent's own clamp-to-bound elsewhere in this
  // file).
  it("issue #213: clamps an out-of-range (>100_000) eventRetentionPerSession to 100_000, not to its default", () => {
    const dirty = mergeSettings({ sessions: { eventRetentionPerSession: 999_999_999 } });
    expect(dirty.sessions.eventRetentionPerSession).toBe(100_000);
  });

  it("issue #213: a fractional eventRetentionPerSession is NOT rounded/truncated by sanitizeSettings — sweepSessionEventCap truncates it instead", () => {
    // safeSentinelNumber validates range/finiteness but not integer-ness
    // (same gap safeNumber has) — this is intentionally documenting, not
    // asserting a fix belongs here. The actual defense is
    // sweepSessionEventCap's own Math.trunc (event-history.ts).
    const result = mergeSettings({ sessions: { eventRetentionPerSession: 2.9 } });
    expect(result.sessions.eventRetentionPerSession).toBe(2.9);
  });

  it("directly rejects a non-finite value passed straight to sanitizeSettings", () => {
    const dirty = { ...DEFAULT_SETTINGS, sessions: { ...DEFAULT_SETTINGS.sessions } };
    // Simulates a value that bypassed deepMerge's type guard entirely.
    dirty.sessions.reconcileIntervalSeconds = NaN;
    const result = sanitizeSettings(dirty);
    expect(result.sessions.reconcileIntervalSeconds).toBe(
      DEFAULT_SETTINGS.sessions.reconcileIntervalSeconds,
    );
  });

  // Task Master Settings UI follow-up — settings.taskMaster's four
  // overridable fields each use a same-typed sentinel (-1 / "inherit") to
  // mean "no override, fall through to the env default" (see
  // settings.ts's doc comment on the taskMaster field for the full
  // rationale). sanitizeSettings must repair a NaN/non-numeric value back
  // to the sentinel, must never let the sentinel collide with a legitimate
  // real value, and — per Hermes review, PR #480 — must CLAMP a merely
  // out-of-range-HIGH value to the nearest bound rather than discarding it
  // to the sentinel (silently reverting to a completely different
  // env-derived number is worse than honoring "I typed a big number" by
  // capping it). Only a genuinely dangerous LOW value (0-or-below for
  // maxConcurrent specifically — env.ts's own "0 caps 429s every claim
  // forever" reasoning) still repairs to the sentinel instead of clamping.
  describe("taskMaster", () => {
    it("a {taskMaster:{maxConcurrent:5}} patch survives deepMerge end to end (the failure mode that would ship a silently-no-op Settings UI)", () => {
      const result = mergeSettings({ taskMaster: { maxConcurrent: 5 } });
      expect(result.taskMaster.maxConcurrent).toBe(5);
    });

    it("passes the -1 inherit sentinel through untouched for every numeric field", () => {
      const result = mergeSettings({
        taskMaster: { maxConcurrent: -1, budgetMinutes: -1, progressCommentMinutes: -1 },
      });
      expect(result.taskMaster.maxConcurrent).toBe(-1);
      expect(result.taskMaster.budgetMinutes).toBe(-1);
      expect(result.taskMaster.progressCommentMinutes).toBe(-1);
    });

    it("repairs maxConcurrent's 0 (or any negative value) to the inherit sentinel — 0 has no 'unlimited' reading here (a 0 cap 429s every claim forever)", () => {
      expect(mergeSettings({ taskMaster: { maxConcurrent: 0 } }).taskMaster.maxConcurrent).toBe(-1);
      expect(mergeSettings({ taskMaster: { maxConcurrent: -5 } }).taskMaster.maxConcurrent).toBe(
        -1,
      );
    });

    it("clamps an out-of-range-HIGH maxConcurrent to its max, rather than discarding it to the inherit sentinel (Hermes review, PR #480)", () => {
      expect(mergeSettings({ taskMaster: { maxConcurrent: 999 } }).taskMaster.maxConcurrent).toBe(
        20,
      );
    });

    it("passes budgetMinutes' 0 through as a real 'unlimited' value, not the inherit sentinel", () => {
      const result = mergeSettings({ taskMaster: { budgetMinutes: 0 } });
      expect(result.taskMaster.budgetMinutes).toBe(0);
    });

    it("passes progressCommentMinutes' 0 through as a real 'no throttle' value, not the inherit sentinel", () => {
      const result = mergeSettings({ taskMaster: { progressCommentMinutes: 0 } });
      expect(result.taskMaster.progressCommentMinutes).toBe(0);
    });

    it("clamps an out-of-range budgetMinutes/progressCommentMinutes to the nearest bound — neither field has a dangerous floor to guard, unlike maxConcurrent", () => {
      const result = mergeSettings({
        taskMaster: { budgetMinutes: 999_999, progressCommentMinutes: -5 },
      });
      expect(result.taskMaster.budgetMinutes).toBe(10080);
      expect(result.taskMaster.progressCommentMinutes).toBe(0);
    });

    it("defaults maxAutoReturnRounds to 10 and passes 0 through as a real 'unlimited' value", () => {
      expect(DEFAULT_SETTINGS.taskMaster.maxAutoReturnRounds).toBe(10);
      expect(
        mergeSettings({ taskMaster: { maxAutoReturnRounds: 0 } }).taskMaster.maxAutoReturnRounds,
      ).toBe(0);
      expect(
        mergeSettings({ taskMaster: { maxAutoReturnRounds: 4 } }).taskMaster.maxAutoReturnRounds,
      ).toBe(4);
    });

    it("repairs an out-of-range or non-numeric maxAutoReturnRounds to the default", () => {
      for (const bad of [9999, -3]) {
        expect(
          mergeSettings({ taskMaster: { maxAutoReturnRounds: bad } }).taskMaster
            .maxAutoReturnRounds,
        ).toBe(10);
      }
      const dirty = { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } };
      dirty.taskMaster.maxAutoReturnRounds = NaN;
      expect(sanitizeSettings(dirty).taskMaster.maxAutoReturnRounds).toBe(10);
    });

    it("repairs a non-numeric or NaN taskMaster field to the inherit sentinel", () => {
      const dirty = { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } };
      dirty.taskMaster.maxConcurrent = NaN;
      expect(sanitizeSettings(dirty).taskMaster.maxConcurrent).toBe(-1);
    });

    it("accepts on/off/inherit for enabled and repairs an unknown string to the default", () => {
      expect(mergeSettings({ taskMaster: { enabled: "on" } }).taskMaster.enabled).toBe("on");
      expect(mergeSettings({ taskMaster: { enabled: "off" } }).taskMaster.enabled).toBe("off");
      expect(mergeSettings({ taskMaster: { enabled: "inherit" } }).taskMaster.enabled).toBe(
        "inherit",
      );
      const dirty = { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } };
      // Simulates a value that bypassed deepMerge's own type guard (which
      // only proves "a string", not "a known union member") — e.g. a
      // hand-crafted request body or a value from a future release rolled
      // back to this one.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately invalid union member
      (dirty.taskMaster as any).enabled = "bogus";
      expect(sanitizeSettings(dirty).taskMaster.enabled).toBe(DEFAULT_SETTINGS.taskMaster.enabled);
    });

    it("autoClaimPaused merges like any other boolean, with no sentinel involved", () => {
      const result = mergeSettings({ taskMaster: { autoClaimPaused: true } });
      expect(result.taskMaster.autoClaimPaused).toBe(true);
    });

    it("claim pacing merges field by field and repairs out-of-range values (#4159)", () => {
      const merged = mergeSettings({ taskMaster: { pacing: { maxLoadPerCore: 1.5 } } });
      expect(merged.taskMaster.pacing).toEqual({
        maxLoadPerCore: 1.5,
        quotaSlowdownPercent: 80,
        rateLimitParkThreshold: 2,
      });
      const dirty = mergeSettings({
        taskMaster: {
          pacing: { maxLoadPerCore: 0, quotaSlowdownPercent: 101, rateLimitParkThreshold: 0 },
        },
      });
      expect(sanitizeSettings(dirty).taskMaster.pacing).toEqual(DEFAULT_SETTINGS.taskMaster.pacing);
    });

    // #741 — the two Task Master agent defaults are plain strings with no
    // sentinel semantics (they have no env counterpart to inherit), so they
    // must survive deepMerge end to end like any other string leaf.
    it("defaultAgent/defaultReviewAgent merge like any other string, with no sentinel involved", () => {
      const result = mergeSettings({
        taskMaster: { defaultAgent: "codex", defaultReviewAgent: "agy" },
      });
      expect(result.taskMaster.providers).toEqual(["codex"]);
      expect(result.taskMaster.defaultReviewAgent).toBe("agy");
    });

    it("keeps only non-empty string entries in trustedLogins and repairs a non-array", () => {
      expect(
        mergeSettings({ taskMaster: { trustedLogins: ["octocat", "  ", "bot"] } }).taskMaster
          .trustedLogins,
      ).toEqual(["octocat", "bot"]);
      const dirty = { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately invalid shape
      (dirty.taskMaster as any).trustedLogins = "octocat";
      expect(sanitizeSettings(dirty).taskMaster.trustedLogins).toEqual([]);
    });

    // skipPermissions (Task Master unattended-spawn fix) mirrors `enabled`'s
    // own "inherit"/"on"/"off" sentinel shape, not a numeric -1 — same
    // coverage pattern as the `enabled` tests above.
    it("accepts on/off/inherit for skipPermissions and repairs an unknown string to the default", () => {
      expect(
        mergeSettings({ taskMaster: { skipPermissions: "on" } }).taskMaster.skipPermissions,
      ).toBe("on");
      expect(
        mergeSettings({ taskMaster: { skipPermissions: "off" } }).taskMaster.skipPermissions,
      ).toBe("off");
      expect(
        mergeSettings({ taskMaster: { skipPermissions: "inherit" } }).taskMaster.skipPermissions,
      ).toBe("inherit");
      const dirty = { ...DEFAULT_SETTINGS, taskMaster: { ...DEFAULT_SETTINGS.taskMaster } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately invalid union member
      (dirty.taskMaster as any).skipPermissions = "bogus";
      expect(sanitizeSettings(dirty).taskMaster.skipPermissions).toBe(
        DEFAULT_SETTINGS.taskMaster.skipPermissions,
      );
    });
  });
});

// Issue #405 — gates the SessionStart auto-inject pointer to the per-session
// agent guide copy (src/plugins/hooks.ts); default true (see
// DEFAULT_SETTINGS.sessions.injectAgentGuide's own doc comment for the
// "cheap and the point is discovery" rationale).
describe("DEFAULT_SETTINGS.sessions.injectAgentGuide (issue #405)", () => {
  it("defaults to true", () => {
    expect(DEFAULT_SETTINGS.sessions.injectAgentGuide).toBe(true);
  });

  it("can be overridden to false via mergeSettings", () => {
    const result = mergeSettings({ sessions: { injectAgentGuide: false } });
    expect(result.sessions.injectAgentGuide).toBe(false);
  });

  it("ignores a type-mismatched patch value instead of corrupting the field", () => {
    const result = mergeSettings({ sessions: { injectAgentGuide: "nope" } });
    expect(result.sessions.injectAgentGuide).toBe(true);
  });
});

// agent-briefing follow-up to #405 — gates the SessionStart injection of a
// PROJECT's own briefing, independently of injectAgentGuide above (see
// DEFAULT_SETTINGS.sessions.injectProjectBriefing's own doc comment for why
// it's a separate key rather than reusing injectAgentGuide). Same
// default-true / mergeSettings / type-mismatch coverage shape as the block
// above, deliberately kept as its own describe rather than parameterized
// together — the two settings are independent and a shared test helper
// would obscure that.
describe("DEFAULT_SETTINGS.sessions.injectProjectBriefing (agent-briefing follow-up to #405)", () => {
  it("defaults to true", () => {
    expect(DEFAULT_SETTINGS.sessions.injectProjectBriefing).toBe(true);
  });

  it("can be overridden to false via mergeSettings", () => {
    const result = mergeSettings({ sessions: { injectProjectBriefing: false } });
    expect(result.sessions.injectProjectBriefing).toBe(false);
  });

  it("ignores a type-mismatched patch value instead of corrupting the field", () => {
    const result = mergeSettings({ sessions: { injectProjectBriefing: "nope" } });
    expect(result.sessions.injectProjectBriefing).toBe(true);
  });

  it("is independent of injectAgentGuide — overriding one leaves the other at its default", () => {
    const result = mergeSettings({ sessions: { injectAgentGuide: false } });
    expect(result.sessions.injectAgentGuide).toBe(false);
    expect(result.sessions.injectProjectBriefing).toBe(true);
  });
});

// Issue: gates whether Claude Code's launch command gets --plugin-dir
// pointed at Mullion's own tooling bundle (src/bundle/) — a different
// mechanism from injectAgentGuide/injectProjectBriefing above, but the same
// default-true / mergeSettings / type-mismatch / independence coverage
// shape, for the same reasons those two settings each get their own block.
describe("DEFAULT_SETTINGS.sessions.injectMullionBundle", () => {
  it("defaults to true", () => {
    expect(DEFAULT_SETTINGS.sessions.injectMullionBundle).toBe(true);
  });

  it("can be overridden to false via mergeSettings", () => {
    const result = mergeSettings({ sessions: { injectMullionBundle: false } });
    expect(result.sessions.injectMullionBundle).toBe(false);
  });

  it("ignores a type-mismatched patch value instead of corrupting the field", () => {
    const result = mergeSettings({ sessions: { injectMullionBundle: "nope" } });
    expect(result.sessions.injectMullionBundle).toBe(true);
  });

  it("is independent of injectAgentGuide/injectProjectBriefing — overriding one leaves the others at their default", () => {
    const result = mergeSettings({ sessions: { injectMullionBundle: false } });
    expect(result.sessions.injectMullionBundle).toBe(false);
    expect(result.sessions.injectAgentGuide).toBe(true);
    expect(result.sessions.injectProjectBriefing).toBe(true);
  });
});

// Phase 5 (Track B, issue #193 5.3b) — hard cap on live children per parent
// enforced by createSessionRecord (services/session-lifecycle.ts), not just described
// here; this is the sanitizeSettings clamp half of that guardrail.
describe("DEFAULT_SETTINGS.sessions.maxChildSessionsPerParent", () => {
  it("defaults to 5", () => {
    expect(DEFAULT_SETTINGS.sessions.maxChildSessionsPerParent).toBe(5);
  });

  it("can be overridden via mergeSettings", () => {
    const result = mergeSettings({ sessions: { maxChildSessionsPerParent: 10 } });
    expect(result.sessions.maxChildSessionsPerParent).toBe(10);
  });

  it("floors a 0 (or negative) value to its default — a cap of 0 would silently disable spawn_child entirely, not intentionally block it", () => {
    const dirty = mergeSettings({ sessions: { maxChildSessionsPerParent: 0 } });
    expect(dirty.sessions.maxChildSessionsPerParent).toBe(
      DEFAULT_SETTINGS.sessions.maxChildSessionsPerParent,
    );
  });

  it("clamps an out-of-range (>50) value to its default", () => {
    const dirty = mergeSettings({ sessions: { maxChildSessionsPerParent: 999 } });
    expect(dirty.sessions.maxChildSessionsPerParent).toBe(
      DEFAULT_SETTINGS.sessions.maxChildSessionsPerParent,
    );
  });
});

// Issue #4202 — the spawn_child quota warning's threshold.
describe("DEFAULT_SETTINGS.sessions.fanOutQuotaWarnPercent", () => {
  const merged = (value: number) =>
    mergeSettings({ sessions: { fanOutQuotaWarnPercent: value } }).sessions.fanOutQuotaWarnPercent;

  it("defaults to 70 and accepts 0 (off) through 100", () => {
    expect(DEFAULT_SETTINGS.sessions.fanOutQuotaWarnPercent).toBe(70);
    expect([0, 55, 100].map(merged)).toEqual([0, 55, 100]);
  });

  it("falls back to the default outside 0-100", () => {
    expect([-1, 101, Number.NaN].map(merged)).toEqual([70, 70, 70]);
  });
});

// Phase 5 (Track B, issue #194 5.4) — gates ONLY whether a spawned child's
// dockview panel auto-opens (App.tsx); the child itself always shows in the
// sidebar regardless. Default false since this is the codebase's first
// backend-state-driven panel add.
describe("DEFAULT_SETTINGS.sessions.autoOpenChildPanels", () => {
  it("defaults to false", () => {
    expect(DEFAULT_SETTINGS.sessions.autoOpenChildPanels).toBe(false);
  });

  it("can be overridden to true via mergeSettings", () => {
    const result = mergeSettings({ sessions: { autoOpenChildPanels: true } });
    expect(result.sessions.autoOpenChildPanels).toBe(true);
  });

  it("ignores a type-mismatched patch value instead of corrupting the field", () => {
    const result = mergeSettings({ sessions: { autoOpenChildPanels: "yes" } });
    expect(result.sessions.autoOpenChildPanels).toBe(false);
  });
});

// Issue #3971 — wake a parent when a child finishes; on unless the user turns it off.
describe("DEFAULT_SETTINGS.sessions.notifyParentOnChildFinish", () => {
  it("defaults to true", () => {
    expect(DEFAULT_SETTINGS.sessions.notifyParentOnChildFinish).toBe(true);
  });

  it("can be turned off via mergeSettings", () => {
    expect(
      mergeSettings({ sessions: { notifyParentOnChildFinish: false } }).sessions
        .notifyParentOnChildFinish,
    ).toBe(false);
  });

  it("ignores a type-mismatched patch value", () => {
    expect(
      mergeSettings({ sessions: { notifyParentOnChildFinish: "no" } }).sessions
        .notifyParentOnChildFinish,
    ).toBe(true);
  });
});

// MCP elicitation confirm for destructive Mullion tools: default on, and a
// stored row that predates the key reads as on (deep-merged with defaults).
describe("DEFAULT_SETTINGS.sessions.confirmDestructiveMcpTools", () => {
  it("defaults to true, including for a stored row without the key", () => {
    expect(DEFAULT_SETTINGS.sessions.confirmDestructiveMcpTools).toBe(true);
    expect(
      mergeSettings({ sessions: { namePattern: "x" } }).sessions.confirmDestructiveMcpTools,
    ).toBe(true);
  });

  it("can be turned off, and ignores a type-mismatched value", () => {
    expect(
      mergeSettings({ sessions: { confirmDestructiveMcpTools: false } }).sessions
        .confirmDestructiveMcpTools,
    ).toBe(false);
    expect(
      mergeSettings({ sessions: { confirmDestructiveMcpTools: "no" } }).sessions
        .confirmDestructiveMcpTools,
    ).toBe(true);
  });
});

describe("DEFAULT_SETTINGS.sessions.claudeNoChrome", () => {
  it("defaults to false, can be turned on, and ignores a type-mismatched value", () => {
    expect(DEFAULT_SETTINGS.sessions.claudeNoChrome).toBe(false);
    expect(mergeSettings({ sessions: { claudeNoChrome: true } }).sessions.claudeNoChrome).toBe(
      true,
    );
    expect(mergeSettings({ sessions: { claudeNoChrome: "yes" } }).sessions.claudeNoChrome).toBe(
      false,
    );
  });
});

describe("DEFAULT_SETTINGS.taskMaster.leanLaunch", () => {
  it("defaults to true, can be turned off, and ignores a type-mismatched value", () => {
    expect(DEFAULT_SETTINGS.taskMaster.leanLaunch).toBe(true);
    expect(mergeSettings({ taskMaster: { leanLaunch: false } }).taskMaster.leanLaunch).toBe(false);
    expect(mergeSettings({ taskMaster: { leanLaunch: "no" } }).taskMaster.leanLaunch).toBe(true);
  });
});

describe("DEFAULT_SETTINGS.taskMaster.signCommits", () => {
  it("defaults to false, can be turned on, and ignores a type-mismatched value", () => {
    expect(DEFAULT_SETTINGS.taskMaster.signCommits).toBe(false);
    expect(mergeSettings({ taskMaster: { signCommits: true } }).taskMaster.signCommits).toBe(true);
    expect(mergeSettings({ taskMaster: { signCommits: "yes" } }).taskMaster.signCommits).toBe(
      false,
    );
  });
});

describe("DEFAULT_SETTINGS.notifications.notificationMatrix", () => {
  // Issue #428 added "background", bringing this from 14 to 15.
  // "awaiting_question" was missing entirely until issue #95's push-delivery
  // work found it (no default meant no channel — browser, sound, or push —
  // could ever be enabled for it), bringing this to the full 16-member
  // SessionStatus union.
  // Issue #1727 added "suspended" (the host did not answer) → 17. This
  // matrix is the BACKEND's copy of the vocabulary, and it is typed
  // `Record<string, ...>` — so nothing but this assertion kept it in step
  // with the union. That is exactly the drift the frontend's
  // exhaustiveness-checked mirror does catch.
  //
  // Asserted against the STATUS LIST rather than a count: a count says
  // "there are seventeen of them" without saying WHICH seventeen, so a
  // matrix that dropped one status and gained another would still pass.
  // The set equality says every status has an entry and no entry is
  // invented — so the NEXT status added to the union fails this test until
  // it gets one.
  it("has one entry per SessionStatus — no more, no fewer", () => {
    const matrix = DEFAULT_SETTINGS.notifications.notificationMatrix;
    expect(Object.keys(matrix).sort()).toEqual([...SESSION_STATUSES].sort());
  });

  it("notificationMatrix defaults have correct notify values matching STATUS_PRESENTATION.defaultNotify", () => {
    // STATUS_PRESENTATION is a frontend-only file, so we inline the expected
    // defaultNotify truth table here. Notify=true for statuses that should fire
    // by default: api_error, tool_failure, awaiting_permission, awaiting_plan,
    // awaiting_review_gate, awaiting_promote, awaiting_elicitation,
    // awaiting_question, needs_input. Notify=false for the rest.
    const shouldNotify = [
      "api_error",
      "tool_failure",
      "awaiting_permission",
      "awaiting_plan",
      "awaiting_review_gate",
      "awaiting_promote",
      "awaiting_elicitation",
      "awaiting_question",
      "needs_input",
    ];
    const shouldNotNotify = [
      "exited",
      // Issue #1727 — "suspended" (the host did not answer) does not
      // notify: a laptop that fell asleep is not an event.
      "suspended",
      "finished",
      "compacting",
      "subagent",
      "background",
      "working",
      "idle",
    ];

    const matrix = DEFAULT_SETTINGS.notifications.notificationMatrix;
    for (const status of shouldNotify) {
      expect(matrix[status]?.notify).toBe(true);
    }
    for (const status of shouldNotNotify) {
      expect(matrix[status]?.notify).toBe(false);
    }
  });

  it("all entries start with sound=false and autoFocus=false", () => {
    const matrix = DEFAULT_SETTINGS.notifications.notificationMatrix;
    for (const entry of Object.values(matrix)) {
      expect(entry.sound).toBe(false);
      expect(entry.autoFocus).toBe(false);
    }
  });
});

// Tablet tier plan (PR 4) — layoutMode mirrors taskMaster.enabled's own
// explicit-membership sanitization shape (see that describe block above);
describe("DEFAULT_SETTINGS.layoutMode (tablet tier)", () => {
  it("defaults to auto", () => {
    expect(DEFAULT_SETTINGS.layoutMode).toBe("auto");
  });

  it("accepts auto/phone/tablet/desktop for layoutMode and repairs an unknown string to the default", () => {
    expect(mergeSettings({ layoutMode: "phone" }).layoutMode).toBe("phone");
    expect(mergeSettings({ layoutMode: "tablet" }).layoutMode).toBe("tablet");
    expect(mergeSettings({ layoutMode: "desktop" }).layoutMode).toBe("desktop");
    expect(mergeSettings({ layoutMode: "auto" }).layoutMode).toBe("auto");

    const dirty = { ...DEFAULT_SETTINGS };
    // Simulates a value that bypassed deepMerge's own type guard (which only
    // proves "a string", not "a known union member").
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately invalid union member
    (dirty as any).layoutMode = "bogus";
    expect(sanitizeSettings(dirty).layoutMode).toBe(DEFAULT_SETTINGS.layoutMode);
  });

  // #3016 — the tablet pane cap setting was removed with the two-halves
  // layout (#3010). A value an older version stored, or an older cached client
  // still PATCHes, is accepted and dropped rather than rejected or kept.
  it("drops a stored or patched tabletPaneCap from an older version", () => {
    const merged = mergeSettings({ layoutMode: "tablet", tabletPaneCap: 3 });
    expect(merged.layoutMode).toBe("tablet");
    expect(merged).not.toHaveProperty("tabletPaneCap");
    const patched = deepMerge(merged, { tabletPaneCap: 2 }, DEFAULT_SETTINGS);
    expect(patched).not.toHaveProperty("tabletPaneCap");
  });
});

describe("DEFAULT_SETTINGS.balancePanesOnDrop", () => {
  it("defaults on, accepts a boolean, and ignores a non-boolean patch", () => {
    expect(DEFAULT_SETTINGS.balancePanesOnDrop).toBe(true);
    expect(mergeSettings({ balancePanesOnDrop: false }).balancePanesOnDrop).toBe(false);
    expect(mergeSettings({ balancePanesOnDrop: "no" }).balancePanesOnDrop).toBe(true);
  });
});

describe("sanitizeSettings: runtime env overrides", () => {
  it("defaults every runtime override to its inherit sentinel", () => {
    const s = mergeSettings({});
    expect(s.github).toEqual({
      pollActiveSeconds: -1,
      pollQuietSeconds: -1,
      pollQuietWebhookSeconds: -1,
      pollStaleThresholdSeconds: -1,
    });
    expect(s.hosts.heartbeatSeconds).toBe(-1);
    expect(s.browser.framerate).toBe(-1);
    expect(s.server.logLevel).toBe("inherit");
  });

  it("clamps poll intervals into range and keeps the sentinel", () => {
    const s = mergeSettings({
      github: {
        pollActiveSeconds: 1,
        pollQuietSeconds: 99999,
        pollQuietWebhookSeconds: 1,
        pollStaleThresholdSeconds: -1,
      },
    });
    expect(s.github.pollActiveSeconds).toBe(5);
    expect(s.github.pollQuietSeconds).toBe(3600);
    expect(s.github.pollQuietWebhookSeconds).toBe(5);
    expect(s.github.pollStaleThresholdSeconds).toBe(-1);
  });

  it("accepts whole stale-host days including disabled, and repairs invalid thresholds", () => {
    expect(mergeSettings({}).hosts.staleAfterDays).toBe(30);
    for (const days of [0, 1, 90, 36500]) {
      expect(mergeSettings({ hosts: { staleAfterDays: days } }).hosts.staleAfterDays).toBe(days);
    }
    for (const value of [-1, 1.5, 36501, NaN, Infinity, "30", null]) {
      expect(mergeSettings({ hosts: { staleAfterDays: value } }).hosts.staleAfterDays).toBe(30);
    }
  });

  it("keeps 0 as a real 'heartbeat off' value and clamps the frame rate", () => {
    const s = mergeSettings({ hosts: { heartbeatSeconds: 0 }, browser: { framerate: 120 } });
    expect(s.hosts.heartbeatSeconds).toBe(0);
    expect(s.browser.framerate).toBe(30);
  });

  it("repairs a non-finite value to the sentinel", () => {
    const s = mergeSettings({ browser: { framerate: Number.NaN } });
    expect(s.browser.framerate).toBe(-1);
  });

  it("clamps the browser pool size and repairs bad values to the sentinel", () => {
    expect(mergeSettings({ browser: { maxInstances: 500 } }).browser.maxInstances).toBe(32);
    expect(mergeSettings({ browser: { maxInstances: 0 } }).browser.maxInstances).toBe(1);
    expect(mergeSettings({ browser: { maxInstances: Number.NaN } }).browser.maxInstances).toBe(-1);
    expect(mergeSettings({}).browser.maxInstances).toBe(-1);
  });

  it("accepts on/off/inherit for device discovery and rejects anything else", () => {
    expect(mergeSettings({ devices: { discoveryEnabled: "off" } }).devices.discoveryEnabled).toBe(
      "off",
    );
    expect(mergeSettings({ devices: { discoveryEnabled: "on" } }).devices.discoveryEnabled).toBe(
      "on",
    );
    expect(
      mergeSettings({ devices: { discoveryEnabled: "maybe" as never } }).devices.discoveryEnabled,
    ).toBe("inherit");
  });

  it("keeps emulator launch overrides and drops a GPU value that is not one token", () => {
    const on = mergeSettings({
      devices: { emulatorHeadless: "off", emulatorGpu: "host" },
    });
    expect(on.devices.emulatorHeadless).toBe("off");
    expect(on.devices.emulatorGpu).toBe("host");
    const dropped = mergeSettings({
      devices: { emulatorHeadless: "sometimes" as never, emulatorGpu: "host swiftshader" },
    });
    expect(dropped.devices.emulatorHeadless).toBe("inherit");
    expect(dropped.devices.emulatorGpu).toBeNull();
    expect(mergeSettings({ devices: { emulatorGpu: "inherit" } }).devices.emulatorGpu).toBeNull();
    expect(mergeSettings({ devices: { emulatorGpu: "INHERIT" } }).devices.emulatorGpu).toBeNull();
    expect(mergeSettings({}).devices.emulatorGpu).toBeNull();
    const stored = mergeSettings({ devices: { emulatorGpu: "host" } });
    const cleared = deepMerge(stored, { devices: { emulatorGpu: null } }, DEFAULT_SETTINGS);
    expect(cleared.devices.emulatorGpu).toBeNull();
  });

  it("accepts a known log level and rejects anything else", () => {
    expect(mergeSettings({ server: { logLevel: "debug" } }).server.logLevel).toBe("debug");
    expect(mergeSettings({ server: { logLevel: "verbose" } }).server.logLevel).toBe("inherit");
  });
});

describe("sanitizeSettings runway.headroomPercent", () => {
  const withHeadroom = (v: unknown) =>
    sanitizeSettings({
      ...DEFAULT_SETTINGS,
      runway: { ...DEFAULT_SETTINGS.runway, headroomPercent: v as number },
    }).runway.headroomPercent;

  it("clamps an out-of-range number and falls back to 0 for a non-number", () => {
    expect(withHeadroom(60)).toBe(50);
    expect(withHeadroom(-5)).toBe(0);
    expect(withHeadroom(12.5)).toBe(12.5);
    expect(withHeadroom("10")).toBe(0);
    expect(withHeadroom(Number.NaN)).toBe(0);
  });
});

describe("model settings stored before tiers (#4948)", () => {
  const converted = (stored: object) => mergeSettings(stored).models;

  it("gives a new install Claude Code's tiers and the default steps", () => {
    expect(converted({})).toEqual(DEFAULT_SETTINGS.models);
  });

  it("leaves an install on the models it started before, telling no worker anew", () => {
    const sol = "gpt-6.2-sol";
    expect(
      converted({
        claudeCode: {
          defaultModel: "sonnet",
          delegateModel: "sonnet",
          smallModel: "claude-haiku-5-5",
        },
        codex: { defaultModel: sol, reviewerModel: sol, delegateModel: sol },
        taskMaster: { roundModels: { feature: { claude: "opus" } } },
      }),
    ).toEqual({
      tiers: {
        claude: { max: "fable", high: "opus", medium: "sonnet", low: "haiku" },
        codex: { medium: sol },
      },
      steps: DEFAULT_SETTINGS.models.steps,
    });
  });

  it("moves a cheaper Delegate model to Low and turns the subagent step on", () => {
    const models = converted({
      claudeCode: { defaultModel: "opus", delegateModel: "sonnet", smallModel: "claude-haiku-5-5" },
    });
    expect(models.steps.subagent).toBe("low");
    expect(models.tiers.claude).toMatchObject({ medium: "opus", low: "sonnet" });
  });

  it("turns the subagent step on for every CLI when one Delegate was offered", () => {
    const models = converted({
      claudeCode: { defaultModel: "sonnet", smallModel: "claude-haiku-5-5" },
      codex: { defaultModel: "gpt-6.2-sol", delegateModel: "gpt-6.2-luna" },
    });
    expect(models.steps.subagent).toBe("low");
    expect(models.tiers.claude?.low).toBe("haiku");
  });

  it("holds a different Reviewer model in High and points Reviews at it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stored = {
      codex: { defaultModel: "gpt-6-sol", reviewerModel: "gpt-6-astra" },
      opencode: { implementerModel: "a/b", delegateModel: "a/c", defaultSmallModel: "a/d" },
      agy: { defaultModel: "$(x)" },
      taskMaster: { defaultReviewAgent: "codex", roundModels: { ci: { codex: "gpt-6-luna" } } },
    };
    const models = converted(stored);
    converted(stored);
    expect(models.steps).toMatchObject({ review: "high", subagent: "low" });
    expect(models.tiers).toMatchObject({
      codex: { medium: "gpt-6-sol", high: "gpt-6-astra" },
      opencode: { medium: "a/b", low: "a/c" },
    });
    expect(models.tiers.agy).toBeUndefined();
    // Each dropped value is logged, once.
    const logged = warn.mock.calls.map(([line]) => String(line));
    expect(logged.filter((line) => line.includes("gpt-6-luna"))).toHaveLength(1);
    expect(logged.filter((line) => line.includes("a/d"))).toHaveLength(1);
    warn.mockRestore();
  });

  it("leaves stored tiers and steps as they are", () => {
    const models = { tiers: { claude: { medium: "sonnet" } }, steps: { review: "max" } };
    const merged = converted({ models, claudeCode: { defaultModel: "opus" } });
    expect(merged.tiers).toEqual(models.tiers);
    expect(merged.steps.review).toBe("max");
  });
});
