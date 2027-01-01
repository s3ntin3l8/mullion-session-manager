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

  it("keeps only allowlisted ids in diskCleanup.optIns", () => {
    const dirty = mergeSettings({
      diskCleanup: { optIns: ["docker-volumes", "rm -rf", "docker-volumes", 7] },
    });
    expect(sanitizeSettings(dirty).diskCleanup.optIns).toEqual(["docker-volumes"]);
    expect(sanitizeSettings(mergeSettings({})).diskCleanup.optIns).toEqual([]);
    expect(sanitizeOptInIds("docker-volumes")).toEqual([]);
    expect(sanitizeOptInIds(undefined)).toEqual([]);
  });

  it("issue #213: eventPersistence defaults off and eventRetentionDays defaults to 30", () => {
    expect(DEFAULT_SETTINGS.sessions.eventPersistence).toBe(false);
    expect(DEFAULT_SETTINGS.sessions.eventRetentionDays).toBe(30);
  });

  it("issue #213: eventRetentionPerSession defaults to 0 (unlimited)", () => {
    expect(DEFAULT_SETTINGS.sessions.eventRetentionPerSession).toBe(0);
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

describe("sanitizeSettings: runtime env overrides", () => {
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
