// @vitest-environment jsdom
// Issue #2237 — the launcher's host target chip, mounted inside the real
// New session launcher (the launch reads the choice at launch time). It
// lived in the command palette until #3054 moved every launch there.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionLauncherHost } from "../launchers/SessionLauncher.js";
import { useDashboardStore } from "../store/index.js";
import type { Host, Launcher, PlacementConstraints } from "../api/index.js";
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
        if (url.endsWith("/api/hosts")) {
          return Promise.resolve(jsonResponse(200, useDashboardStore.getState().hosts));
        }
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
  const box = (id: string, over: Partial<Host> = {}) =>
    makeHost({ id, name: id, health: "online", ...over });
  const LINUX = box("lin", { name: "Linux box", platform: "linux", capabilities: [] });
  const HOSTS = [
    box("local", { isLocal: true, platform: "linux", capabilities: [] }),
    LINUX,
    box("mac", { platform: "darwin", capabilities: ["xcode"] }),
    box("new", { platform: null, capabilities: null }),
  ];
  const NONE = { platform: [], allowBurst: false, capabilities: [], hosts: [] };

  // A host that has not reported its platform or capabilities is not marked.
  it.each<[string, Partial<PlacementConstraints>, string[]]>([
    ["platform", { platform: ["darwin"] }, ["__own__", "lin"]],
    ["capability (#2306)", { capabilities: ["xcode"] }, ["__own__", "lin"]],
    ["allowed-hosts (#4209)", { hosts: ["mac"] }, ["__own__", "lin", "new"]],
    ["no", {}, []],
  ])("marks what the %s flag excludes, and keeps it selectable", (_, flags, marked) => {
    const project = {
      hostId: "local",
      placement: "auto",
      hostCwds: { lin: "/a", mac: "/b", new: "/c" },
      placementConstraints: { ...NONE, ...flags },
    };
    const opts = buildHostTargetOptions(project, HOSTS);
    const noted = opts.filter((o) => o.label.endsWith(" (outside placement flags)"));
    expect(noted.map((o) => o.value)).toEqual(marked);
    expect(opts.some((o) => o.disabled)).toBe(false);
    expect(resolveHostChoice("lin", project, HOSTS)).toBe("lin");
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
