// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostConfigModal } from "./HostConfigModal.js";
import { api } from "./api/index.js";
import type { Host, HostConfig } from "./api/index.js";
import type { HostSettingsState } from "../../src/shared/types.js";
import { makeHost, makeLocalHost } from "./test/fixtures.js";
import type * as ApiModule from "./api/index.js";

vi.mock("./api/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: { ...actual.api, getHostConfig: vi.fn(), setHostSettings: vi.fn() },
  };
});

function makeConfig(overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    role: "agent",
    version: "0.2.46",
    projectsRoots: [],
    sessionsDir: "/home/bjoern/opt/mullion/data/sessions",
    crsConfigDir: "",
    browserEnabled: false,
    sshAuthSock: null,
    ...overrides,
  };
}

/** What the host answers to a saved change. */
const saved = (over: Partial<HostSettingsState> = {}) => ({
  ...makeLocalHost().hostSettings!,
  ...over,
});

const onSave = vi.fn();
const onTest = vi.fn();
const onClose = vi.fn();
const onOpenAgents = vi.fn();
const Dialog = (host: Partial<Host>) => (
  <HostConfigModal
    host={makeHost(host)}
    status={{ dot: "on", label: "online", color: "" }}
    onSave={onSave}
    onTest={onTest}
    onOpenAgents={onOpenAgents}
    onClose={onClose}
  />
);

beforeEach(() => {
  vi.mocked(api.getHostConfig).mockReset();
  vi.mocked(api.setHostSettings).mockReset();
});

// #819/#822 SSH-agent follow-up — three distinct sshAuthSock states, each
// meaning something different to whoever's debugging a session's missing
// SSH agent: unconfigured, configured-but-dangling (the mgmt steady state
// whenever its tunnel is down), and a response from a host build that
// predates this field entirely (must read as "unknown", not as either of
// the other two — see HostConfig's own comment on why `undefined` !== `null`).
describe("HostConfigModal — sshAuthSock diagnostics", () => {
  it("renders 'not configured' when sshAuthSock is null", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(makeConfig({ sshAuthSock: null }));
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(await screen.findByText("not configured")).toBeInTheDocument();
  });

  it("renders the path and 'not present' when the socket is configured but dangling", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({
        sshAuthSock: {
          path: "/home/bjoern/.local/state/mullion-ssh-agent/agent.sock",
          present: false,
        },
      }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(
      await screen.findByText(
        "/home/bjoern/.local/state/mullion-ssh-agent/agent.sock (not present — no tunnel up?)",
      ),
    ).toBeInTheDocument();
  });

  it("renders the path and 'present' when the socket is live", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({
        sshAuthSock: {
          path: "/home/bjoern/.local/state/mullion-ssh-agent/agent.sock",
          present: true,
        },
      }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(
      await screen.findByText("/home/bjoern/.local/state/mullion-ssh-agent/agent.sock (present)"),
    ).toBeInTheDocument();
  });

  it("renders 'unknown' when the responding host predates this field (sshAuthSock absent, not null)", async () => {
    const staleConfig = makeConfig();
    delete (staleConfig as Partial<HostConfig>).sshAuthSock;
    vi.mocked(api.getHostConfig).mockResolvedValue(staleConfig);
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(await screen.findByText("unknown (agent predates this field)")).toBeInTheDocument();
  });
});

// Issue #820 PR7a/PR7c — `source` distinguishes WHY sshAuthSock has the
// path it does, layered onto the three states above rather than a
// standalone fifth branch. A build between PR5d and PR7a still reports
// `{path, present}` with no `source` key at all (covered by the "live"
// test above, which renders unchanged with no trailing label) — these
// tests cover the three tagged cases plus that no-`source` passthrough.
describe("HostConfigModal — sshAuthSock source label", () => {
  const path = "/home/bjoern/.local/state/mullion-ssh-agent/agent.sock";

  it("labels a configured (MULLION_SSH_AUTH_SOCK) source", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({ sshAuthSock: { path, present: true, source: "configured" } }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(
      await screen.findByText(`${path} (present) — configured via MULLION_SSH_AUTH_SOCK`),
    ).toBeInTheDocument();
  });

  it("labels an ambient source", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({ sshAuthSock: { path, present: true, source: "ambient" } }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(
      await screen.findByText(
        `${path} (present) — ambient (inherited on that host, not managed by Mullion)`,
      ),
    ).toBeInTheDocument();
  });

  it("labels a bridge-backed source", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({ sshAuthSock: { path, present: true, source: "bridge" } }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(
      await screen.findByText(`${path} (present) — SSH agent bridge (Settings > Hosts)`),
    ).toBeInTheDocument();
  });

  it("renders no trailing label when source is absent (agent predates PR7a's source tag)", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(
      makeConfig({ sshAuthSock: { path, present: true } }),
    );
    render(<Dialog id="mgmt-id" name="mgmt" />);

    expect(await screen.findByText(`${path} (present)`)).toBeInTheDocument();
  });
});

// Issue #1951 follow-up — editing a REMOTE host's project roots. The agent
// decides (it validates, and its operator may pin the roots); the dialog only
// offers editing when the host says it can be edited.
describe("HostConfigModal — editable projects roots", () => {
  const editable = (over: Partial<HostConfig> = {}) =>
    makeConfig({
      projectsRoots: ["/Users/x/mullion-projects"],
      projectsRootsSource: "env",
      projectsRootsEnv: ["/Users/x/mullion-projects"],
      projectsRootsLocked: false,
      ...over,
    });
  const renderRemote = (hostId = "mac-1") => render(<Dialog id={hostId} name="macbook" />);

  it("offers Edit roots on a remote host that reports it is not pinned", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    renderRemote();
    expect(await screen.findByRole("button", { name: "Edit roots" })).toBeInTheDocument();
    expect(screen.getByText(/From the host's own PROJECTS_ROOTS/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
  });

  it("offers no editing for this machine (its roots are Settings → Projects & discovery's)", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    renderRemote("local");
    await screen.findByText("/Users/x/mullion-projects");
    expect(screen.queryByRole("button", { name: "Edit roots" })).toBeNull();
  });

  it("says why it cannot be edited when the host's operator pinned the roots", async () => {
    vi.mocked(api.getHostConfig).mockResolvedValue(editable({ projectsRootsLocked: true }));
    renderRemote();
    expect(await screen.findByText(/PROJECTS_ROOTS_LOCKED/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit roots" })).toBeNull();
  });

  it("offers to clear a saved override that the pin is ignoring", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(
      editable({ projectsRootsLocked: true, projectsRootsOverrideIgnored: true }),
    );
    vi.mocked(api.setHostSettings).mockImplementation(async () => {
      vi.mocked(api.getHostConfig).mockResolvedValue(
        editable({ projectsRootsLocked: true, projectsRootsOverrideIgnored: false }),
      );
      return saved();
    });
    renderRemote();
    expect(await screen.findByText(/being ignored while the host is pinned/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit roots" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() =>
      expect(api.setHostSettings).toHaveBeenCalledWith("mac-1", {
        projectsRoots: ["/Users/x/mullion-projects"],
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/being ignored while the host is pinned/)).toBeNull(),
    );
  });

  it.each([
    ["predates the field", undefined, {}],
    ["cannot be sent its settings", false, { needsUpdate: true }],
  ])("says to upgrade a host whose Mullion %s", async (_name, projectsRootsLocked, over) => {
    vi.mocked(api.getHostConfig).mockResolvedValue(editable({ projectsRootsLocked }));
    render(<Dialog id="mac-1" name="macbook" hostSettings={saved(over)} />);
    expect(await screen.findByText(/too old to change its roots/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit roots" })).toBeNull();
  });

  it("saves an edited list, trimmed, and shows the host's fresh config", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    vi.mocked(api.setHostSettings).mockImplementation(async () => {
      vi.mocked(api.getHostConfig).mockResolvedValue(
        editable({
          projectsRoots: ["/Users/x/a", "/Users/x/b"],
          projectsRootsSource: "override",
        }),
      );
      return saved();
    });
    renderRemote();
    await user.click(await screen.findByRole("button", { name: "Edit roots" }));
    const first = screen.getByRole("textbox", { name: "Root 1" });
    await user.clear(first);
    await user.type(first, "  /Users/x/a  ");
    await user.click(screen.getByRole("button", { name: /Add a root directory/ }));
    await user.type(screen.getByRole("textbox", { name: "Root 2" }), "/Users/x/b");
    await user.click(screen.getByRole("button", { name: "Save roots" }));

    await waitFor(() =>
      expect(api.setHostSettings).toHaveBeenCalledWith("mac-1", {
        projectsRoots: ["/Users/x/a", "/Users/x/b"],
      }),
    );
    expect(await screen.findByText("/Users/x/a, /Users/x/b")).toBeInTheDocument();
    expect(screen.getByText(/Set from this dialog/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeInTheDocument();
  });

  it("removes a root, and refuses to save an empty list", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    renderRemote();
    await user.click(await screen.findByRole("button", { name: "Edit roots" }));
    await user.click(screen.getByRole("button", { name: "Remove root 1" }));
    await user.click(screen.getByRole("button", { name: "Save roots" }));
    expect(await screen.findByText(/Add at least one directory/)).toBeInTheDocument();
    expect(api.setHostSettings).not.toHaveBeenCalled();
  });

  it("shows the host's refusal and keeps the draft open", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    vi.mocked(api.setHostSettings).mockResolvedValue(
      saved({ refused: { projectsRoots: '"/nope" does not exist on this host' } }),
    );
    renderRemote();
    await user.click(await screen.findByRole("button", { name: "Edit roots" }));
    const first = screen.getByRole("textbox", { name: "Root 1" });
    await user.clear(first);
    await user.type(first, "/nope");
    await user.click(screen.getByRole("button", { name: "Save roots" }));
    expect(await screen.findByText(/does not exist on this host/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Root 1" })).toHaveValue("/nope");
  });

  it("cancel discards the draft", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(editable());
    renderRemote();
    await user.click(await screen.findByRole("button", { name: "Edit roots" }));
    await user.type(screen.getByRole("textbox", { name: "Root 1" }), "/junk");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Root 1" })).toBeNull();
    expect(screen.getByText("/Users/x/mullion-projects")).toBeInTheDocument();
    expect(api.setHostSettings).not.toHaveBeenCalled();
  });

  it("Reset to default removes the saved override and shows what it goes back to", async () => {
    const user = userEvent.setup();
    vi.mocked(api.getHostConfig).mockResolvedValue(
      editable({ projectsRoots: ["/Users/x/saved"], projectsRootsSource: "override" }),
    );
    vi.mocked(api.setHostSettings).mockImplementation(async () => {
      vi.mocked(api.getHostConfig).mockResolvedValue(editable());
      return saved();
    });
    renderRemote();
    expect(
      await screen.findByText(/Reset goes back to the host's own setting/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() =>
      expect(api.setHostSettings).toHaveBeenCalledWith("mac-1", {
        projectsRoots: ["/Users/x/mullion-projects"],
      }),
    );
    expect(await screen.findByText(/From the host's own PROJECTS_ROOTS/)).toBeInTheDocument();
  });
});

describe("HostConfigModal — settings that save as they are made", () => {
  const capacity = (platform: string, over: object = {}): Partial<Host> => ({
    id: "h1",
    name: "box",
    platform,
    capacity: {
      platform,
      logicalCores: 28,
      loadAverage1m: 0,
      memory: { totalBytes: 1, freeBytes: 1 },
      sessions: { tracked: 0, alive: 0 },
      sampledAt: "2026-01-01T00:00:00.000Z",
      ...over,
    },
  });
  const show = (host: Partial<Host> = {}) =>
    render(<Dialog {...capacity("linux")} maxConcurrentTasks={2} {...host} />);
  const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);

  beforeEach(() => {
    onSave.mockReset().mockResolvedValue(undefined);
    onClose.mockReset();
    vi.mocked(api.getHostConfig).mockResolvedValue(makeConfig());
  });

  it("shows stored values, defaults as placeholders, and the resulting cores", () => {
    show();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("box settings");
    expect(field("Name")).toHaveValue("box");
    expect(field("Max task workers")).toHaveValue(2);
    expect(field("Guaranteed CPU").placeholder).toBe("70");
    expect(field("CPU when idle").placeholder).toBe("90");
    expect(field("Background memory").placeholder).toBe("70");
    expect(screen.getByText(/^19 of 28 cores,/)).toBeInTheDocument();
    expect(screen.getByText(/Up to 25 cores while the rest is idle/)).toBeInTheDocument();
  });

  it("says when nothing may be borrowed, and gives no core count it does not know", () => {
    const { unmount } = show({ backgroundCpuPercent: 95 });
    expect(screen.getByText(/No borrowing/)).toBeInTheDocument();
    unmount();
    show({ capacity: null });
    expect(screen.queryByText(/\d+ cores/)).toBeNull();
  });

  it.each([
    ["Name", "  attic {Enter}", { name: "attic" }],
    ["Max task workers", "4{Enter}", { maxConcurrentTasks: 4 }],
    ["Max task workers", "{Tab}", { maxConcurrentTasks: null }],
    ["Guaranteed CPU", "40{Tab}", { backgroundCpuPercent: 40 }],
    ["CPU when idle", "80{Enter}", { backgroundCpuBorrowPercent: 80 }],
    ["Background memory", "90{Enter}", { backgroundMemoryPercent: 90 }],
  ])("saves %s typed as '%s' on its own, once", async (label, keys, patch) => {
    const user = userEvent.setup();
    show();
    await user.clear(field(label));
    await user.type(field(label), keys.replace("{Tab}", "") || "{Shift}");
    if (keys.endsWith("{Tab}")) await user.tab();
    expect(onSave.mock.calls).toEqual([[patch]]);
  });

  it.each([
    ["Name", " ", /name is required/],
    ["Max task workers", "0", /whole number of 1 or more/],
    ["Guaranteed CPU", "5", /from 10 to 100/],
  ])("refuses a bad %s without saving", async (label, text, message) => {
    const user = userEvent.setup();
    show();
    await user.clear(field(label));
    await user.type(field(label), `${text}{Enter}`);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("drops a draft on the first Escape and closes on the second, saving nothing", async () => {
    const user = userEvent.setup();
    show();
    await user.type(field("Name"), "-hal{Escape}");
    expect(field("Name")).toHaveValue("box");
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("stays open on a refused entry", async () => {
    const user = userEvent.setup();
    show();
    await user.clear(field("Max task workers"));
    await user.type(field("Max task workers"), "0");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(field("Max task workers")).toHaveFocus();
  });

  it("sends a running save once, and what was typed meanwhile after it", async () => {
    let finish = () => {};
    onSave.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    show();
    await user.type(field("Name"), "A{Enter}{Enter}BC");
    await act(async () => finish());
    expect(onSave.mock.calls).toEqual([[{ name: "boxA" }]]);
    expect(field("Name")).toHaveValue("boxABC");
    await user.type(field("Name"), "{Enter}");
    await user.type(field("Name"), "D{Enter}");
    expect(onSave).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    expect(onSave.mock.calls.at(-1)).toEqual([{ name: "boxABCD" }]);
  });

  it("does not save an unchanged value", async () => {
    const user = userEvent.setup();
    show();
    await user.clear(field("Max task workers"));
    await user.type(field("Max task workers"), "2{Enter}");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps the draft and shows the server's error when a save fails", async () => {
    onSave.mockRejectedValue(new Error("nope"));
    const user = userEvent.setup();
    show();
    await user.type(field("Background memory"), "50{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("nope");
    expect(field("Background memory")).toHaveValue(50);
  });

  it.each(["darwin", "win32"])("offers only the guaranteed value on %s", (platform) => {
    show(capacity(platform));
    expect(screen.getByText(/only sets the number of test workers/)).toBeInTheDocument();
    expect(screen.queryByLabelText("CPU when idle")).toBeNull();
    expect(screen.queryByLabelText("Background memory")).toBeNull();
  });

  it("offers borrowing but no memory on a Windows host that limits background sessions", () => {
    show(capacity("win32", { backgroundCpuLimit: true }));
    expect(field("CPU when idle")).toBeInTheDocument();
    expect(screen.queryByLabelText("Background memory")).toBeNull();
  });

  it("offers this machine its limits only: no name, role or connection test", () => {
    show({ id: "local", name: "local" });
    expect(screen.getByRole("dialog")).toHaveAccessibleName("This machine settings");
    expect(field("Max task workers")).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Role" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
  });

  it("tests the connection, except while the identity is revoked", async () => {
    const user = userEvent.setup();
    const { unmount } = show();
    expect(screen.getByRole("status")).toHaveTextContent("online");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(onTest).toHaveBeenCalledTimes(1);
    unmount();
    show({ machineIdentityRevoked: true });
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
  });
});

describe("HostConfigModal — what the host reported", () => {
  beforeEach(() => vi.mocked(api.getHostConfig).mockResolvedValue(makeConfig()));

  it("lists capabilities, protocol and the session environment", () => {
    render(
      <Dialog
        id="h1"
        // A newer agent may report an id this build has no label for.
        capabilities={["xcode", "future-cap"] as unknown as Host["capabilities"]}
        protocol={{
          protocolVersion: 1,
          incompatible: false,
          missingOperations: [],
          missingLaunchOptions: [],
          legacy: false,
        }}
        sessionEnv={{
          shell: null,
          interactiveResolve: "not-applicable",
          reason: null,
          path: ["C:\\Windows\\system32"],
          recoveredKeys: ["ANDROID_HOME"],
        }}
      />,
    );
    expect(screen.getByText("Xcode, future-cap")).toBeInTheDocument();
    expect(screen.getByText("v1")).toBeInTheDocument();
    expect(screen.getByText(/Interactive resolve: not applicable \(Windows\)/)).toHaveTextContent(
      "Recovered: ANDROID_HOME",
    );
    expect(screen.getByText("C:\\Windows\\system32")).toBeInTheDocument();
  });

  it("reads missing reports as unknown, not as none", () => {
    render(<Dialog id="h1" capabilities={null} sessionEnv={null} />);
    expect(screen.getAllByText("unknown")).toHaveLength(2);
    expect(screen.getByText("not reported")).toBeInTheDocument();
  });

  it("links to the Agents page, unless a refused entry would be lost", async () => {
    render(<Dialog id="h1" />);
    const link = screen.getByRole("button", { name: "Settings → Agents", hidden: true });
    fireEvent.click(link);
    expect(onOpenAgents).toHaveBeenCalledTimes(1);

    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "" } });
    fireEvent.blur(name);
    fireEvent.click(link);
    expect(onOpenAgents).toHaveBeenCalledTimes(1);
  });
});
