// @vitest-environment jsdom
// Issue #2237 — the launcher's host target chip, mounted inside the real
// New session launcher (the launch reads the choice at launch time). It
// lived in the command palette until #3054 moved every launch there.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionLauncherHost } from "../launchers/SessionLauncher.js";
import { useDashboardStore } from "../store/index.js";
import type { Launcher } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { makeHost, makeProject } from "../test/fixtures.js";
import { STORAGE_KEYS } from "../lib/persistedState.js";
import {
  buildHostTargetOptions,
  resolveHostChoice,
  describeAutoPreview,
  withoutAutoChoices,
} from "./hostTarget.js";
import { dropdownOptions, dropdownValue, pickDropdownOption } from "../test/dropdown.js";

const LAUNCHER: Launcher = { id: "agent:bash", kind: "shell", title: "bash", command: "bash" };
const MAC = makeHost({ id: "mac", name: "Mac mini", health: "online" });
const OFFLINE = makeHost({ id: "gone", name: "Old box", health: "offline" });
const PARKED = makeHost({ id: "parked", name: "Parked box", health: "online", drained: true });
const OFFLINE_MAC = makeHost({ id: "mac", name: "Mac mini", health: "offline" });
const MULTI = makeProject({
  id: 5,
  hostId: "local",
  hostCwds: { mac: "/Users/x/p", gone: "/x", parked: "/y" },
});
const SINGLE = makeProject({ id: 6, name: "solo", hostId: "local", hostCwds: {} });

function renderLauncher(projectId: number) {
  const utils = render(
    <SessionLauncherHost panels={[]} phone={false} onLaunched={vi.fn()} onOpenSession={vi.fn()} />,
  );
  act(() => useDashboardStore.getState().openLauncher({ projectId }));
  return utils;
}

describe("New session launcher -> host target (#2237)", () => {
  let posted: Array<Record<string, unknown>>;

  beforeEach(() => {
    localStorage.clear();
    posted = [];
    useDashboardStore.setState({
      projects: [MULTI, SINGLE],
      sessions: [],
      hosts: [MAC, OFFLINE, PARKED],
      viewMode: "list",
      launcherRequest: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/actions")) return Promise.resolve(jsonResponse(200, [LAUNCHER]));
        if (url.includes("/urls")) return Promise.resolve(jsonResponse(200, []));
        if (url.includes("/placement-preview")) {
          return Promise.resolve(
            jsonResponse(200, {
              placement: "auto",
              hostId: "mac",
              reason: "lowest load",
              considered: [],
              excluded: [{ hostId: "gone", reason: "offline" }],
            }),
          );
        }
        if (url.includes("/git-branches")) return Promise.resolve(jsonResponse(200, {}));
        if (url.endsWith("/api/sessions") && init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)));
          return Promise.resolve(jsonResponse(201, { id: 1, projectId: 5, command: "bash" }));
        }
        if (url.startsWith("/api/sessions")) return Promise.resolve(jsonResponse(200, []));
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("an auto project defaults the chip to Auto and can still pick its own host", async () => {
    const AUTO = makeProject({
      id: 7,
      name: "autop",
      hostId: "local",
      placement: "auto",
      hostCwds: { mac: "/p" },
    });
    useDashboardStore.setState({ projects: [AUTO], hosts: [MAC] });
    const user = userEvent.setup();
    renderLauncher(AUTO.id);
    const select = await screen.findByLabelText("Host");
    expect(dropdownValue(select)).toBe("auto");
    pickDropdownOption(select, "__own__");
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ targetHostId: "local" });
    expect(posted[0]).not.toHaveProperty("placement");
  });

  it("shows no chip for a single-host project", async () => {
    renderLauncher(SINGLE.id);
    await screen.findAllByText("bash");
    expect(screen.queryByLabelText("Host")).toBeNull();
  });

  it("lists this server, each host and Auto, with unavailable hosts disabled", async () => {
    renderLauncher(MULTI.id);
    const select = await screen.findByLabelText("Host");
    const opts = dropdownOptions(select).map((o) => [o.label, o.disabled]);
    expect(opts).toEqual([
      ["this server", false],
      ["Mac mini", false],
      ["Old box (offline)", true],
      ["Parked box (parked)", true],
      ["Auto", false],
    ]);
    expect(dropdownValue(select)).toBe("__own__");
  });

  it("a no-interaction launch sends no host fields", async () => {
    const user = userEvent.setup();
    renderLauncher(MULTI.id);
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).not.toHaveProperty("targetHostId");
    expect(posted[0]).not.toHaveProperty("placement");
  });

  it("choosing a host sends targetHostId, and the worktree toggle becomes isolate", async () => {
    const user = userEvent.setup();
    renderLauncher(MULTI.id);
    pickDropdownOption(await screen.findByLabelText("Host"), "mac");
    await user.click(screen.getByRole("switch", { name: /isolate in a new worktree/i }));
    expect(screen.getByText(/the host's default branch/)).toBeInTheDocument();
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ targetHostId: "mac", isolate: true });
    expect(posted[0]).not.toHaveProperty("worktree");
    expect(posted[0]).not.toHaveProperty("placement");
  });

  it("Auto sends placement and shows the preview with excluded hosts", async () => {
    const user = userEvent.setup();
    renderLauncher(MULTI.id);
    pickDropdownOption(await screen.findByLabelText("Host"), "auto");
    expect(await screen.findByText(/Mac mini: lowest load/)).toHaveTextContent(
      /not considered: Old box \(offline\)/,
    );
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ placement: "auto" });
    expect(posted[0]).not.toHaveProperty("targetHostId");
    // Auto on a pinned project is per launch: never persisted (issue #2250).
    expect(localStorage.getItem(STORAGE_KEYS.lastLaunchHostByProject) ?? "{}").not.toContain(
      "auto",
    );
  });

  it("remembers the choice per project across a remount", async () => {
    const first = renderLauncher(MULTI.id);
    pickDropdownOption(await screen.findByLabelText("Host"), "mac");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.lastLaunchHostByProject) ?? "{}")).toEqual({
      "5": "mac",
    });
    first.unmount();
    renderLauncher(MULTI.id);
    expect(dropdownValue(await screen.findByLabelText("Host"))).toBe("mac");
  });

  it("ignores an Auto left in storage by an older build for a pinned project", async () => {
    localStorage.setItem(STORAGE_KEYS.lastLaunchHostByProject, JSON.stringify({ "5": "auto" }));
    const user = userEvent.setup();
    renderLauncher(MULTI.id);
    expect(dropdownValue(await screen.findByLabelText("Host"))).toBe("__own__");
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).not.toHaveProperty("placement");
  });

  it("one project's remembered host never leaks into another project's launcher", async () => {
    const OTHER = makeProject({
      id: 8,
      name: "other",
      hostId: "local",
      hostCwds: { mac: "/q" },
    });
    useDashboardStore.setState({ projects: [MULTI, OTHER], hosts: [MAC] });
    localStorage.setItem(STORAGE_KEYS.lastLaunchHostByProject, JSON.stringify({ "5": "mac" }));
    const user = userEvent.setup();
    renderLauncher(OTHER.id);
    expect(dropdownValue(await screen.findByLabelText("Host"))).toBe("__own__");
    await user.click((await screen.findAllByText("bash"))[0]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).not.toHaveProperty("targetHostId");
    expect(posted[0]).not.toHaveProperty("placement");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.lastLaunchHostByProject) ?? "{}")).toEqual({
      "5": "mac",
    });
  });
});

describe("hostTarget helpers", () => {
  it("drops a hostCwds id whose host was removed from the options and the remembered choice", () => {
    const project = { hostId: "local", hostCwds: { mac: "/p", ghost: "/g" } };
    const values = buildHostTargetOptions(project, [MAC]).map((o) => o.value);
    expect(values).not.toContain("ghost");
    expect(values).toContain("mac");
    expect(resolveHostChoice("ghost", project, [MAC])).toBeNull();
  });

  it("resolveHostChoice falls back to the default for a host no longer on the project", () => {
    const project = { hostId: "local", hostCwds: { mac: "/p" } };
    expect(resolveHostChoice("mac", project)).toBe("mac");
    // A remembered Auto is stale on a pinned project: the configured host wins.
    expect(resolveHostChoice("auto", project)).toBeNull();
    // ...unless picked in this launcher session, which is never persisted.
    expect(resolveHostChoice("auto", project, [], true)).toBe("auto");
    expect(withoutAutoChoices({ "1": "auto", "2": "mac" })).toEqual({ "2": "mac" });
    expect(resolveHostChoice("removed", project)).toBeNull();
    expect(resolveHostChoice("mac", project, [OFFLINE_MAC])).toBeNull();
    expect(resolveHostChoice("mac", project, [{ ...OFFLINE_MAC, health: "pending" }])).toBeNull();
    // An auto project defaults to Auto; its own host is an explicit choice.
    const auto = { ...project, placement: "auto" };
    expect(resolveHostChoice(undefined, auto)).toBe("auto");
    expect(resolveHostChoice("local", auto)).toBe("local");
    expect(resolveHostChoice("removed", auto)).toBe("auto");
    expect(resolveHostChoice("auto", auto)).toBe("auto");
    expect(resolveHostChoice("local", project)).toBeNull();
    expect(resolveHostChoice(undefined, project)).toBeNull();
  });

  it("names a remote own host instead of 'this server'", () => {
    const opts = buildHostTargetOptions({ hostId: "mac", hostCwds: { local: "/p" } }, [MAC]);
    expect(opts[0].label).toBe("Mac mini");
  });

  it("describeAutoPreview omits the excluded clause when nothing is excluded", () => {
    expect(
      describeAutoPreview(
        {
          placement: "auto",
          hostId: "x",
          reason: "r",
          considered: [],
          excluded: [],
          fellBack: false,
        },
        [],
      ),
    ).toBe("x: r");
  });
});

describe("project placement flags in the host chip (#2241)", () => {
  const LINUX = makeHost({ id: "lin", name: "Linux box", health: "online", platform: "linux" });
  const DARWIN = makeHost({ id: "mac", name: "Mac mini", health: "online", platform: "darwin" });
  const NOT_REPORTED = makeHost({ id: "new", name: "New box", health: "online", platform: null });
  const flagged = {
    hostId: "local",
    hostCwds: { lin: "/a", mac: "/b", new: "/c" },
    placementConstraints: {
      platform: ["darwin" as const],
      allowBurst: false,
      capabilities: [],
      hosts: [],
    },
  };

  it("disables a host the platform flag forbids, with the reason, and keeps the others", () => {
    const opts = buildHostTargetOptions(flagged, [LINUX, DARWIN, NOT_REPORTED]);
    expect(opts.find((o) => o.value === "lin")).toMatchObject({
      label: "Linux box (project allows only darwin hosts)",
      disabled: true,
    });
    expect(opts.find((o) => o.value === "mac")?.disabled).toBe(false);
    // Not reported yet: the server decides.
    expect(opts.find((o) => o.value === "new")?.disabled).toBe(false);
    expect(opts.find((o) => o.value === "auto")?.disabled).toBe(false);
  });

  it("disables the own host only where choosing it sends an explicit target (an auto project)", () => {
    const local = makeHost({ id: "local", name: "local", isLocal: true, platform: "linux" });
    const pinned = buildHostTargetOptions(flagged, [local, DARWIN]);
    expect(pinned[0]).toMatchObject({ label: "this server", disabled: false });
    const auto = buildHostTargetOptions({ ...flagged, placement: "auto" }, [local, DARWIN]);
    expect(auto[0]).toMatchObject({
      label: "this server (project allows only darwin hosts)",
      disabled: true,
    });
  });

  it("falls back when a remembered host is ruled out by a newly-set flag", () => {
    const project = {
      ...flagged,
      placement: "auto",
      placementConstraints: flagged.placementConstraints,
    };
    expect(resolveHostChoice("lin", project, [LINUX, DARWIN])).toBe("auto");
    expect(resolveHostChoice("mac", project, [LINUX, DARWIN])).toBe("mac");
  });

  it("disables a host outside the project's allowed hosts, and forgets it (#4209)", () => {
    const local = makeHost({ id: "local", name: "local", isLocal: true });
    const project = {
      hostId: "local",
      placement: "auto",
      hostCwds: { lin: "/a", mac: "/b" },
      placementConstraints: { platform: [], allowBurst: false, capabilities: [], hosts: ["mac"] },
    };
    const opts = buildHostTargetOptions(project, [local, LINUX, DARWIN]);
    expect(opts.find((o) => o.value === "lin")).toMatchObject({
      label: "Linux box (project does not allow this host)",
      disabled: true,
    });
    expect(opts[0].disabled).toBe(true);
    expect(opts.find((o) => o.value === "mac")?.disabled).toBe(false);
    expect(resolveHostChoice("lin", project, [local, LINUX, DARWIN])).toBe("auto");
    expect(resolveHostChoice("local", project, [local, LINUX, DARWIN])).toBe("auto");
    expect(resolveHostChoice("mac", project, [local, LINUX, DARWIN])).toBe("mac");
  });

  it("changes nothing without flags, or with an empty platform list", () => {
    const base = { hostId: "local", hostCwds: { lin: "/a" } };
    expect(buildHostTargetOptions(base, [LINUX])[1].disabled).toBe(false);
    expect(
      buildHostTargetOptions(
        {
          ...base,
          placementConstraints: { platform: [], allowBurst: false, capabilities: [], hosts: [] },
        },
        [LINUX],
      )[1].disabled,
    ).toBe(false);
  });

  it("disables a host KNOWN to lack a required capability, with the reason (#2306)", () => {
    const HAS = makeHost({
      id: "has",
      name: "Has Xcode",
      health: "online",
      capabilities: ["xcode"],
    });
    const LACKS = makeHost({ id: "lacks", name: "No Xcode", health: "online", capabilities: [] });
    const UNKNOWN = makeHost({ id: "unk", name: "Unknown", health: "online", capabilities: null });
    const project = {
      hostId: "local",
      placement: "pinned",
      hostCwds: { has: "/a", lacks: "/b", unk: "/c" },
      placementConstraints: {
        platform: [],
        allowBurst: false,
        capabilities: ["xcode" as const],
        hosts: [],
      },
    };
    const opts = buildHostTargetOptions(project, [HAS, LACKS, UNKNOWN]);
    expect(opts.find((o) => o.value === "has")?.disabled).toBe(false);
    expect(opts.find((o) => o.value === "unk")?.disabled).toBe(false);
    expect(opts.find((o) => o.value === "lacks")).toMatchObject({
      disabled: true,
      label: "No Xcode (host lacks capability: xcode)",
    });
    // A remembered choice that now lacks the capability falls back.
    expect(resolveHostChoice("lacks", project, [HAS, LACKS, UNKNOWN])).toBeNull();
    expect(resolveHostChoice("has", project, [HAS, LACKS, UNKNOWN])).toBe("has");

    // The project's own host is disabled only where choosing it is an explicit target.
    const own = makeHost({ id: "local", name: "local", isLocal: true, capabilities: [] });
    expect(buildHostTargetOptions(project, [own])[0].disabled).toBe(false);
    expect(buildHostTargetOptions({ ...project, placement: "auto" }, [own])[0]).toMatchObject({
      disabled: true,
      label: "this server (host lacks capability: xcode)",
    });
  });

  it("words a refused Auto preview without naming a host as the choice", () => {
    const text = describeAutoPreview(
      {
        placement: "auto",
        hostId: "local",
        reason: "no eligible host satisfies this project's placement flags — not placed",
        considered: [],
        excluded: [{ hostId: "lin", reason: "project allows only darwin hosts" }],
        fellBack: true,
        refusal: { detail: "x", transient: false },
      },
      [LINUX],
    );
    expect(text).toMatch(/^Auto cannot place this: no eligible host/);
    expect(text).toContain("Linux box (project allows only darwin hosts)");
  });
});
