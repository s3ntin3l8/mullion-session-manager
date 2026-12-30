import { describe, it, expect } from "vitest";
import {
  chooseHost,
  notOnlineReason,
  parseHostCwds,
  parsePlacementConstraints,
  projectCwdOnHost,
  serializeHostCwds,
  serializePlacementConstraints,
  type PlacementCandidate,
  type PlacementContext,
} from "../../src/services/placement.js";
import type { HostCapacity } from "../../src/services/host-capacity.js";
import { PLACEMENT_MODES } from "../../src/shared/constants.js";

// Issue #1723 / roadmap 8.9 — the placement policy's decision table.
//
// The policy is a PURE function over a supplied candidate set, so its whole
// table is testable here without a DB, a network, or a clock. These tests
// are the decision table; the assembler's own tests (test/services/
// placement-assembler.test.ts) cover what goes INTO the candidate set.

/** A capacity reading with the two numbers the policy compares. */
function capacity(
  loadAverage1m: number,
  logicalCores: number,
  overrides: Partial<HostCapacity> = {},
): HostCapacity {
  return {
    platform: "linux",
    logicalCores,
    loadAverage1m,
    memory: { totalBytes: 1000, freeBytes: 500 },
    sessions: { tracked: 0, alive: 0 },
    ...overrides,
  };
}

function candidate(overrides: Partial<PlacementCandidate> = {}): PlacementCandidate {
  return {
    hostId: "remote-a",
    isLocal: false,
    online: true,
    drained: false,
    capacity: capacity(1, 8),
    // Issue #1724 — by default the candidate HAS the project, so the
    // tests below that are about other rules are not accidentally about
    // this one.
    projectCwd: "/repo",
    ...overrides,
  };
}

function context(overrides: Partial<PlacementContext> = {}): PlacementContext {
  return {
    pinnedHostId: "local",
    unattended: true,
    localCapacity: capacity(0.5, 8),
    ...overrides,
  };
}

const localCandidate = (overrides: Partial<PlacementCandidate> = {}) =>
  candidate({ hostId: "local", isLocal: true, capacity: null, ...overrides });

describe("the shared placement modes stay in step (issue #1723)", () => {
  it("lists exactly the modes the shared type allows", () => {
    // PlacementMode is DERIVED from PLACEMENT_MODES — `(typeof
    // PLACEMENT_MODES)[number]`, the TaskStatus/TASK_STATUSES precedent in
    // src/shared/constants.ts. The list and the type are therefore ONE
    // declaration, not two that have to be kept in step: there is no second
    // spelling to drift. The derivation lives in src/**, which tsc covers,
    // so it is the type gate that holds the pair together.
    //
    // (An earlier draft kept the type in src/shared/types.ts and guarded the
    // pair with Exclude<> assertions HERE — in test/, which nothing
    // typechecks: the tsconfig covers src/** only and vitest transpiles
    // without typechecking. Those assertions could not have bitten.)
    //
    // What this test still earns: the list's CONTENTS are pinned, so adding
    // a mode is a deliberate act with the policy updated to match, not a
    // stray edit that silently widens what the routes accept.
    expect([...PLACEMENT_MODES]).toEqual(["pinned", "auto"]);
  });
});

describe("chooseHost — the placement decision table (issue #1723)", () => {
  it("falls back to the project's host when NO host is eligible", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "remote-offline", online: false }),
        candidate({ hostId: "remote-no-capacity", capacity: null }),
        candidate({ hostId: "remote-drained", drained: true }),
      ],
      context(),
    );
    expect(decision.hostId).toBe("local");
    expect(decision.fellBack).toBe(true);
    expect(decision.reason).toMatch(/no eligible host/);
    expect(decision.reason).toContain("local");
    expect(decision.considered).toEqual([]);
  });

  it("never fails: an empty candidate set still returns the pinned host", () => {
    const decision = chooseHost([], context({ pinnedHostId: "remote-a" }));
    expect(decision.hostId).toBe("remote-a");
    expect(decision.fellBack).toBe(true);
  });

  it("places an UNATTENDED session on the least loaded eligible host", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "remote-busy", capacity: capacity(6, 8) }),
        candidate({ hostId: "remote-idle", capacity: capacity(1, 8) }),
      ],
      context({ unattended: true }),
    );
    expect(decision.hostId).toBe("remote-idle");
    expect(decision.fellBack).toBe(false);
    expect(decision.reason).toContain("remote-idle");
    expect(decision.reason).toMatch(/least loaded/);
  });

  it("gives an unattended session NO local bonus — a busier remote wins", () => {
    // The point of the phase: drain the primary onto the idle machine.
    const decision = chooseHost(
      [localCandidate(), candidate({ hostId: "remote-idle", capacity: capacity(1, 8) })],
      context({ unattended: true, localCapacity: capacity(7, 8) }),
    );
    expect(decision.hostId).toBe("remote-idle");
  });

  it("prefers the LOCAL host for an INTERACTIVE session", () => {
    const decision = chooseHost(
      [localCandidate(), candidate({ hostId: "remote-idle", capacity: capacity(1, 8) })],
      context({ unattended: false, localCapacity: capacity(7, 8) }),
    );
    expect(decision.hostId).toBe("local");
    expect(decision.reason).toMatch(/interactive/);
    expect(decision.reason).toContain("local");
  });

  it("spills an interactive session to a remote only when local is NOT eligible", () => {
    const decision = chooseHost(
      [
        localCandidate({ online: false }),
        candidate({ hostId: "remote-idle", capacity: capacity(1, 8) }),
      ],
      context({ unattended: false }),
    );
    expect(decision.hostId).toBe("remote-idle");
    expect(decision.fellBack).toBe(false);
  });

  it("does not offer a host that never reported a capacity", () => {
    const decision = chooseHost(
      [candidate({ hostId: "remote-silent", capacity: null })],
      context({ unattended: false }),
    );
    // The local host is eligible (its capacity is in the context), so the
    // decision is local — the capacity-less remote was never considered.
    expect(decision.hostId).toBe("local");
    expect(decision.considered.map((c) => c.hostId)).not.toContain("remote-silent");
  });

  it("does not offer a degraded, offline or pending host", () => {
    // "online" is the only eligible verdict: a degraded host has already
    // missed a ping, an offline one has failed three, a pending one has
    // never answered.
    for (const online of [false]) {
      const decision = chooseHost(
        [candidate({ hostId: "remote-x", online })],
        context({ unattended: false }),
      );
      expect(decision.considered.map((c) => c.hostId)).not.toContain("remote-x");
    }
  });

  it("does not offer a drained host", () => {
    const decision = chooseHost(
      [candidate({ hostId: "remote-drained", drained: true })],
      context({ unattended: false }),
    );
    expect(decision.considered.map((c) => c.hostId)).not.toContain("remote-drained");
  });

  it("compares load PER CORE, not raw load", () => {
    // Load 4 on a 16-core box is a quarter of its capacity; load 4 on a
    // 4-core box is all of it. The wider machine is the idler one.
    const decision = chooseHost(
      [
        candidate({ hostId: "wide", capacity: capacity(4, 16) }),
        candidate({ hostId: "narrow", capacity: capacity(4, 4) }),
      ],
      context({ unattended: true }),
    );
    expect(decision.hostId).toBe("wide");
    expect(decision.considered.find((c) => c.hostId === "wide")?.loadPerCore).toBeCloseTo(0.25);
  });

  it("breaks a tie deterministically — the local host first, then the host id", () => {
    const localWins = chooseHost(
      [candidate({ hostId: "remote-a", capacity: capacity(2, 8) }), localCandidate()],
      context({ unattended: true, localCapacity: capacity(2, 8) }),
    );
    expect(localWins.hostId).toBe("local");

    const lexicographic = chooseHost(
      [
        candidate({ hostId: "remote-b", capacity: capacity(2, 8) }),
        candidate({ hostId: "remote-a", capacity: capacity(2, 8) }),
      ],
      context({ unattended: true }),
    );
    expect(lexicographic.hostId).toBe("remote-a");
  });

  it("marks the chosen host in the considered table, with both numbers", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "remote-busy", capacity: capacity(6, 8) }),
        candidate({ hostId: "remote-idle", capacity: capacity(1, 8) }),
      ],
      context({ unattended: true }),
    );
    const chosen = decision.considered.filter((c) => c.chosen);
    expect(chosen).toHaveLength(1);
    expect(chosen[0].hostId).toBe("remote-idle");
    expect(chosen[0].loadAverage1m).toBe(1);
    expect(chosen[0].logicalCores).toBe(8);
    expect(chosen[0].loadPerCore).toBeCloseTo(0.125);
  });

  it("uses the LOCAL host's live capacity from the context, not a stale candidate reading", () => {
    // The local host is measured on demand (issue #1721), so the context
    // carries its reading; a candidate's stale copy must not win.
    const decision = chooseHost(
      [localCandidate({ capacity: capacity(9, 8) })],
      context({ unattended: true, localCapacity: capacity(0.1, 8) }),
    );
    expect(decision.hostId).toBe("local");
    expect(decision.considered[0].loadAverage1m).toBe(0.1);
  });

  it("always returns a host and always a reason", () => {
    const decisions = [
      chooseHost([], context()),
      chooseHost([candidate()], context({ unattended: false })),
      chooseHost([candidate()], context({ unattended: true })),
    ];
    for (const decision of decisions) {
      expect(decision.hostId).toBeTruthy();
      expect(decision.reason).toBeTruthy();
      expect(decision.reason).toContain(decision.hostId);
    }
  });

  it("gives an interactive session the local bonus only when the PROJECT is local", async () => {
    // "Local" is the warm place to run a session only when the checkout is
    // already here. For a project that lives on a remote host, the local
    // machine does not have its code, so the local bonus does not apply and
    // the session follows the same least-loaded rule as an unattended one.
    // The local host is BUSY here (7 load on 8 cores) and the remote is
    // idle (1 on 8), so which host wins says exactly one thing: whether
    // the local BONUS applied.
    const busyLocal = capacity(7, 8);
    const candidates = [
      localCandidate(),
      candidate({ hostId: "remote-idle", capacity: capacity(1, 8) }),
    ];

    // The project is local: the bonus keeps the interactive session here,
    // even though the remote is the idler one.
    const localPreferred = chooseHost(
      candidates,
      context({ unattended: false, pinnedHostId: "local", localCapacity: busyLocal }),
    );
    expect(localPreferred.hostId).toBe("local");

    // The project lives on a remote host: "local" is not where its code
    // is, so there is no bonus, and the idle remote wins by load.
    const remoteHostedProject = chooseHost(
      candidates,
      context({ unattended: false, pinnedHostId: "remote-pinned", localCapacity: busyLocal }),
    );
    expect(remoteHostedProject.hostId).toBe("remote-idle");

    // ...and the case the rationale implies CANNOT happen: for a
    // remote-pinned project, the local host is still a candidate, so if it
    // is genuinely the idlest one it wins on load (no bonus, but no
    // penalty either). #1724 needs a fixed answer for this.
    const localIsIdlest = chooseHost(
      [localCandidate(), candidate({ hostId: "remote-busy", capacity: capacity(7, 8) })],
      context({
        unattended: false,
        pinnedHostId: "remote-pinned",
        localCapacity: capacity(1, 8),
      }),
    );
    expect(localIsIdlest.hostId).toBe("local");
  });

  it("never throws, whatever it is handed", () => {
    const weird = [
      chooseHost([candidate({ capacity: null })], context({ localCapacity: null })),
      chooseHost([candidate({ capacity: capacity(0, 0) })], context({ localCapacity: null })),
    ];
    for (const decision of weird) {
      expect(decision.hostId).toBeTruthy();
    }
  });
});

describe("a busy Windows host is not read as idle", () => {
  it("places on a less busy Linux host instead", () => {
    // What a fully busy 16-core Windows host reports (services/host-load.ts).
    const windows = capacity(16, 16, { platform: "win32" });
    const decision = chooseHost(
      [
        candidate({ hostId: "windows", capacity: windows }),
        candidate({ hostId: "linux", capacity: capacity(4, 16) }),
      ],
      context({ localCapacity: capacity(8, 8) }),
    );
    expect(decision.hostId).toBe("linux");
  });
});

describe("a host the project is not on is not a candidate (issue #1724)", () => {
  it("skips a candidate whose projectCwd is null", () => {
    // A session runs in a directory. A host that does not have the
    // project cannot host a session for it — the checkout would have to be
    // materialized there first, which is a different feature. So the host
    // is not a CANDIDATE: not a failure, just not eligible.
    const decision = chooseHost(
      [candidate({ hostId: "remote-a", projectCwd: null }), candidate({ hostId: "remote-b" })],
      context(),
    );
    expect(decision.hostId).toBe("remote-b");
    expect(decision.fellBack).toBe(false);
  });

  it("falls back to the project's own host when NO candidate has the project", () => {
    const decision = chooseHost(
      [candidate({ hostId: "remote-a", projectCwd: null }), localCandidate({ projectCwd: null })],
      context(),
    );
    expect(decision.hostId).toBe("local");
    expect(decision.fellBack).toBe(true);
  });

  it("keeps a candidate that HAS the project", () => {
    const decision = chooseHost([candidate({ projectCwd: "/repo" })], context());
    expect(decision.hostId).toBe("remote-a");
    expect(decision.fellBack).toBe(false);
  });
});

describe("the per-host cwd map (issue #1724)", () => {
  it("reads the map as a JSON object", () => {
    const map = parseHostCwds('{"remote-a":"/srv/repo"}');
    expect(map["remote-a"]).toBe("/srv/repo");
  });

  it("treats a missing or malformed map as an empty one", () => {
    // An unparseable map must not make a host eligible: the safest reading
    // of "I cannot tell where the project is" is "nowhere".
    expect(Object.keys(parseHostCwds(null))).toEqual([]);
    expect(Object.keys(parseHostCwds(""))).toEqual([]);
    expect(Object.keys(parseHostCwds("not json"))).toEqual([]);
    expect(Object.keys(parseHostCwds("[1,2]"))).toEqual([]);
    expect(Object.keys(parseHostCwds('{"a":1}'))).toEqual([]);
  });

  it("keeps a __proto__ key as an ordinary own property", () => {
    // The map's KEYS are operator-supplied and become property names, so
    // __proto__ must never reach a prototype setter.
    const map = parseHostCwds('{"__proto__":"/srv/repo"}');
    expect(Object.prototype).not.toHaveProperty("/srv/repo");
    expect(Object.getPrototypeOf(map)).toBeNull();
    expect(map["__proto__"]).toBe("/srv/repo");
  });

  it("round-trips through the column", () => {
    const serialized = serializeHostCwds({ "remote-a": "/srv/repo" });
    expect(serialized).toBe('{"remote-a":"/srv/repo"}');
    expect(parseHostCwds(serialized)["remote-a"]).toBe("/srv/repo");
  });

  it("drops empty paths and an empty map serializes to null", () => {
    expect(serializeHostCwds({ "remote-a": "" })).toBeNull();
    expect(serializeHostCwds({})).toBeNull();
    expect(serializeHostCwds(null)).toBeNull();
  });

  it("resolves the project's own path on its own host, and the map's on another", () => {
    const project = { hostId: "local", cwd: "/home/x/repo", hostCwds: '{"remote-a":"/srv/repo"}' };
    const map = parseHostCwds(project.hostCwds);
    expect(projectCwdOnHost(project, "local", map)).toBe("/home/x/repo");
    expect(projectCwdOnHost(project, "remote-a", map)).toBe("/srv/repo");
    // A host with no entry does not have the project — and there is
    // deliberately NO variant that falls back to the project's own root:
    // that path does not exist on the other host, and using it would put a
    // session in a directory that is not there.
    expect(projectCwdOnHost(project, "remote-b", map)).toBeNull();
  });

  it("keeps the project's own host ELIGIBLE when its path is not known yet", () => {
    // A project that does not exist yet (the create-project preview) lives on
    // the host it is being created on, and its path is not chosen until it is
    // saved. The answer must NOT be null: null means "the project is not
    // here", which would make the host ineligible and empty the preview.
    const project = { hostId: "local" };
    const cwd = projectCwdOnHost(project, "local", {});
    expect(cwd).not.toBeNull();
    // And it must not be the OTHER hosts' answer either — a host with no map
    // entry still does not have the project.
    expect(projectCwdOnHost(project, "remote-a", {})).toBeNull();
  });
});

describe("excluded hosts and host roles (issue #2239)", () => {
  it("reports each filtered host with the first rule it failed", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "off", online: false }),
        candidate({ hostId: "parked", drained: true }),
        candidate({ hostId: "silent", capacity: null }),
        candidate({ hostId: "nopath", projectCwd: null }),
        candidate({ hostId: "laptop", role: "burst" }),
        candidate({ hostId: "ok" }),
      ],
      context(),
    );
    expect(decision.hostId).toBe("ok");
    expect(decision.excluded).toEqual([
      { hostId: "off", reason: "offline" },
      { hostId: "parked", reason: "parked" },
      { hostId: "silent", reason: "no capacity reported" },
      { hostId: "nopath", reason: "the project has no path on this host" },
      { hostId: "laptop", reason: "burst host (only an explicit target uses it)" },
    ]);
  });

  it("reports a sleeping burst laptop as a burst host, not as offline", () => {
    const decision = chooseHost(
      [candidate({ hostId: "laptop", role: "burst", online: false, capacity: null })],
      context(),
    );
    expect(decision.excluded).toEqual([
      { hostId: "laptop", reason: "burst host (only an explicit target uses it)" },
    ]);
  });

  it("keeps excluded on the fallback and empty when nothing is filtered", () => {
    const fallback = chooseHost([candidate({ online: false })], context());
    expect(fallback.fellBack).toBe(true);
    expect(fallback.excluded).toEqual([{ hostId: "remote-a", reason: "offline" }]);
    expect(chooseHost([candidate()], context()).excluded).toEqual([]);
  });

  it("leaves a burst host out of Auto even when it is the least loaded", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "laptop", role: "burst", capacity: capacity(0, 8) }),
        candidate({ hostId: "server", role: "worker", capacity: capacity(4, 8) }),
      ],
      context(),
    );
    expect(decision.hostId).toBe("server");
  });

  it("uses a burst host when the context allows it", () => {
    const decision = chooseHost(
      [candidate({ hostId: "laptop", role: "burst", capacity: capacity(0, 8) })],
      context({ allowBurst: true }),
    );
    expect(decision.hostId).toBe("laptop");
    expect(decision.excluded).toEqual([]);
  });

  it("treats a candidate with no role as a worker", () => {
    expect(chooseHost([candidate()], context()).hostId).toBe("remote-a");
  });
});

describe("required agent CLI (issue #2240)", () => {
  it("excludes a host KNOWN to lack the CLI, naming the CLI", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "a", agents: ["codex"], capacity: capacity(0, 8) }),
        candidate({ hostId: "b", agents: ["claude"], capacity: capacity(4, 8) }),
      ],
      context({ requiredAgent: "claude" }),
    );
    expect(decision.hostId).toBe("b");
    expect(decision.excluded).toEqual([{ hostId: "a", reason: "this host has no claude CLI" }]);
    expect(decision.reason).not.toContain("agent list unknown");
  });

  it("says a CLI that can't be launched is installed, and still excludes (#4886)", () => {
    const decision = chooseHost(
      [candidate({ hostId: "a", agents: [], blockedAgents: ["mcode"] })],
      context({ requiredAgent: "mcode" }),
    );
    expect(decision.fellBack).toBe(true);
    expect(decision.excluded).toEqual([
      { hostId: "a", reason: "this host has the mcode CLI installed but can't launch it" },
    ]);
  });

  it("fails OPEN on an unknown list and says so in the reason", () => {
    for (const agents of [null, undefined]) {
      const decision = chooseHost(
        [candidate({ hostId: "a", agents })],
        context({ requiredAgent: "claude" }),
      );
      expect(decision.hostId).toBe("a");
      expect(decision.excluded).toEqual([]);
      expect(decision.reason).toContain("agent list unknown");
    }
  });

  it("requires every CLI when given several (worker and reviewer)", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "a", agents: ["claude"], capacity: capacity(0, 8) }),
        candidate({ hostId: "b", agents: ["claude", "codex"], capacity: capacity(4, 8) }),
      ],
      context({ requiredAgent: ["claude", "codex"] }),
    );
    expect(decision.hostId).toBe("b");
    expect(decision.excluded).toEqual([{ hostId: "a", reason: "this host has no codex CLI" }]);
  });

  it("applies no filter without a required CLI, and falls back when every host lacks it", () => {
    const hosts = [candidate({ hostId: "a", agents: [] })];
    expect(chooseHost(hosts, context()).hostId).toBe("a");
    const none = chooseHost(hosts, context({ requiredAgent: "claude" }));
    expect(none.fellBack).toBe(true);
    expect(none.hostId).toBe("local");
  });

  it("flags a chosen agent older than the primary, and nothing else", () => {
    const old = chooseHost(
      [candidate({ mullionVersion: "0.3.40" })],
      context({ primaryVersion: "0.3.50" }),
    );
    expect(old.reason).toContain("(agent v0.3.40, older than the primary)");
    for (const v of ["0.3.50", "0.4.0", null]) {
      const ok = chooseHost(
        [candidate({ mullionVersion: v })],
        context({ primaryVersion: "0.3.50" }),
      );
      expect(ok.reason).not.toContain("older than the primary");
    }
  });
});

describe("project steering flags (issue #2241)", () => {
  it("parses the column leniently and serializes default flags to null", () => {
    const none = { platform: [], allowBurst: false, capabilities: [], hosts: [] };
    expect(parsePlacementConstraints(null)).toEqual(none);
    expect(parsePlacementConstraints("not json")).toEqual(none);
    expect(parsePlacementConstraints("[1]")).toEqual(none);
    expect(
      parsePlacementConstraints('{"platform":["win32","plan9","darwin"],"allowBurst":true}'),
    ).toEqual({ platform: ["darwin", "win32"], allowBurst: true, capabilities: [], hosts: [] });
    expect(serializePlacementConstraints(null)).toBeNull();
    expect(serializePlacementConstraints({ platform: [], allowBurst: false })).toBeNull();
    expect(serializePlacementConstraints({ platform: ["linux"] })).toBe(
      '{"platform":["linux"],"allowBurst":false,"capabilities":[]}',
    );
    expect(serializePlacementConstraints({ allowBurst: true })).toBe(
      '{"platform":[],"allowBurst":true,"capabilities":[]}',
    );
  });

  it("round-trips capabilities, dropping unknown ones (issue #2306)", () => {
    const raw = serializePlacementConstraints({ capabilities: ["android-emulator", "xcode"] });
    expect(raw).toBe(
      '{"platform":[],"allowBurst":false,"capabilities":["xcode","android-emulator"]}',
    );
    expect(parsePlacementConstraints(raw).capabilities).toEqual(["xcode", "android-emulator"]);
    // Only capabilities set: still not the all-default null.
    expect(serializePlacementConstraints({ capabilities: ["xcode"] })).not.toBeNull();
    expect(serializePlacementConstraints({ capabilities: ["gpu"] })).toBeNull();
    // A column from before the field, or with a junk value, reads as none.
    expect(parsePlacementConstraints('{"platform":[],"allowBurst":false}').capabilities).toEqual(
      [],
    );
    expect(parsePlacementConstraints('{"capabilities":["gpu","xcode"]}').capabilities).toEqual([
      "xcode",
    ]);
    expect(parsePlacementConstraints('{"capabilities":"xcode"}').capabilities).toEqual([]);
  });

  it("excludes a host KNOWN to lack a required capability, naming it", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "a", capabilities: [], capacity: capacity(0, 8) }),
        candidate({ hostId: "b", capabilities: ["xcode"], capacity: capacity(4, 8) }),
      ],
      context({ requiredCapabilities: ["xcode"] }),
    );
    expect(decision.hostId).toBe("b");
    expect(decision.excluded).toEqual([{ hostId: "a", reason: "host lacks capability: xcode" }]);
    expect(decision.reason).not.toContain("capabilities unknown");
  });

  it("fails OPEN on unknown capabilities and notes it", () => {
    for (const capabilities of [null, undefined]) {
      const decision = chooseHost(
        [candidate({ hostId: "a", capabilities })],
        context({ requiredCapabilities: ["xcode"] }),
      );
      expect(decision.hostId).toBe("a");
      expect(decision.reason).toContain("capabilities unknown");
    }
    // Nothing required: no note, no filter.
    const plain = chooseHost([candidate({ capabilities: [] })], context());
    expect(plain.excluded).toEqual([]);
    expect(plain.reason).not.toContain("capabilities unknown");
  });

  it("requires every capability, and falls back when every host lacks one", () => {
    const hosts = [candidate({ hostId: "a", capabilities: ["xcode"] })];
    const none = chooseHost(
      hosts,
      context({ requiredCapabilities: ["xcode", "android-emulator"] }),
    );
    expect(none.fellBack).toBe(true);
    expect(none.excluded[0].reason).toBe("host lacks capability: android-emulator");
  });

  it("excludes hosts outside the platform allow-list, naming the flag", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "lin", platform: "linux", capacity: capacity(0, 8) }),
        candidate({ hostId: "mac", platform: "darwin", capacity: capacity(4, 8) }),
        candidate({ hostId: "new", platform: null }),
      ],
      context({ platforms: ["darwin"] }),
    );
    expect(decision.hostId).toBe("mac");
    expect(decision.excluded).toEqual([
      { hostId: "lin", reason: "project allows only darwin hosts" },
      {
        hostId: "new",
        reason: "project allows only darwin hosts (this host has not reported its platform)",
      },
    ]);
  });

  it("joins several allowed platforms and ignores an empty list", () => {
    const decision = chooseHost(
      [candidate({ hostId: "win", platform: "win32" })],
      context({ platforms: ["darwin", "linux"] }),
    );
    expect(decision.excluded).toEqual([
      { hostId: "win", reason: "project allows only darwin or linux hosts" },
    ]);
    expect(chooseHost([candidate({ platform: "win32" })], context({ platforms: [] })).hostId).toBe(
      "remote-a",
    );
  });

  it("reports the platform before the host being offline", () => {
    const decision = chooseHost(
      [candidate({ hostId: "lin", platform: "linux", online: false })],
      context({ platforms: ["darwin"] }),
    );
    expect(decision.excluded[0].reason).toBe("project allows only darwin hosts");
  });
});

describe("negotiated support (issue #2569)", () => {
  const protocol = (launchOptions: string[], operations = ["sessions", "git-worktrees"]) => ({
    protocolVersion: 1,
    legacy: false,
    operations,
    launchOptions,
  });

  it("skips a host known to lack a required launch option and says so in the reason", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "old", protocol: protocol(["env"]), capacity: capacity(0, 8) }),
        candidate({
          hostId: "new",
          protocol: protocol(["env", "model"]),
          capacity: capacity(4, 8),
        }),
      ],
      context({ requiredLaunchOptions: ["model"] }),
    );
    expect(decision.hostId).toBe("new");
    expect(decision.excluded).toEqual([
      { hostId: "old", reason: "host does not support the model launch option (update the host)" },
    ]);
    expect(decision.reason).toContain("skipped old: host does not support the model launch option");
  });

  it("skips a host that lacks a required operation or speaks an incompatible protocol", () => {
    const decision = chooseHost(
      [
        candidate({ hostId: "no-wt", protocol: protocol([], ["sessions"]) }),
        candidate({ hostId: "future", protocol: { ...protocol([]), protocolVersion: 9 } }),
        candidate({ hostId: "ok", protocol: protocol([]), capacity: capacity(6, 8) }),
      ],
      context({ requiredOperations: ["git-worktrees"] }),
    );
    expect(decision.hostId).toBe("ok");
    expect(decision.excluded.map((e) => e.hostId)).toEqual(["no-wt", "future"]);
    expect(decision.excluded[0].reason).toContain("git-worktrees operation");
    expect(decision.excluded[1].reason).toContain("protocol");
  });

  it("fails open on an un-negotiated host and ignores support when nothing is required", () => {
    const hosts = [candidate({ hostId: "unknown", protocol: null })];
    const open = chooseHost(hosts, context({ requiredLaunchOptions: ["model"] }));
    expect(open.hostId).toBe("unknown");
    expect(open.reason).toContain("agent protocol unknown");
    expect(chooseHost(hosts, context()).reason ?? "").not.toContain("agent protocol unknown");
    const legacy = [candidate({ hostId: "legacy", protocol: protocol([]) })];
    expect(chooseHost(legacy, context()).hostId).toBe("legacy");
  });
});

describe("notOnlineReason (#3515)", () => {
  it("names the heartbeat state and the last contact as a stable absolute time", () => {
    const lastSeenAt = Date.UTC(2026, 10, 25, 12, 16, 35, 789);
    expect(
      notOnlineReason(candidate({ online: false, health: { status: "offline", lastSeenAt } })),
    ).toBe("a matching host is offline (last seen 2026-11-25T12:16:35Z)");
    expect(
      notOnlineReason(candidate({ online: false, health: { status: "degraded", lastSeenAt } })),
    ).toBe("a matching host is degraded (last seen 2026-11-25T12:16:35Z)");
    expect(
      notOnlineReason(
        candidate({ online: false, health: { status: "offline", lastSeenAt: null } }),
      ),
    ).toBe("a matching host is offline (never reached)");
    expect(
      notOnlineReason(
        candidate({ online: false, health: { status: "pending", lastSeenAt: null } }),
      ),
    ).toBe("a matching host is pending (not reached yet)");
    expect(
      notOnlineReason(
        candidate({
          online: false,
          health: { status: "degraded", lastSeenAt, reason: "channel saturated" },
        }),
      ),
    ).toBe("a matching host is degraded (channel saturated, last seen 2026-11-25T12:16:35Z)");
    // A candidate built without the heartbeat's verdict reads as offline.
    expect(notOnlineReason(candidate({ online: false }))).toBe(
      "a matching host is offline (never reached)",
    );
  });
});
