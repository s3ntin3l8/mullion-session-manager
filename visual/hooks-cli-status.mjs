// The Agents settings pages (settings-agent, settings-agent-list,
// settings-agent-install). Every
// host's list is fixed here, this machine's too: what the render image has
// installed and the clock must not show. One of each reading: an update, a
// missing CLI, a probe that failed, an offline host,
// a Windows host with a CLI that ships only a .cmd file, a Codex that is not
// signed in and an update that failed. The demo installs nothing, so the jobs
// are fixed too. A sibling of hooks.mjs, which is at the file-length limit.
const BUILD_BOX_ID = "4e1b7c52-9a0d-4f63-8c2e-5d7a1b3f9e04";
const WIN_DESK_ID = "7a90d3e1-5c2b-4d18-9f46-2b8c0e5a1d73";
const MCODE_CMD = "C:\\Users\\demo\\AppData\\Local\\Programs\\MiniMax\\mcode\\bin\\mcode.cmd";
const TRAVEL_LAPTOP_ID = "c2d94b17-8e3f-4a60-b5d1-7f0a6e9c3b28";
// Minutes before the scene clock (visual/scenes.json).
const readAt = (minutes) => new Date(Date.parse("2026-10-01T09:00:00Z") - minutes * 60_000);

const FAILED_UPDATE = {
  action: "update",
  state: "failed",
  reason: "npm is not on the login shell's PATH",
  finishedAt: "2026-10-01T08:55:00.000Z",
};

const PUBLISHED = { claude: "2.1.0", codex: "0.180.0", opencode: "2.0.30", mcode: "0.9.4" };
const INSTALLED = {
  bash: "",
  zsh: "",
  claude: "2.1.0",
  codex: "0.180.0",
  opencode: "2.0.30",
  agy: "1.2.0",
  mcode: "0.9.4",
  grok: "",
};
const SHELLS = ["bash", "zsh"];
const BINS = [...SHELLS, "claude", "codex", "opencode", "agy", "mcode", "grok", "pi"];

/** A host's detected list: `versions` by binary; a binary left out is missing. */
function detected(versions, dir, failed = []) {
  return BINS.map((bin) => {
    const kind = SHELLS.includes(bin) ? "shell" : "agent";
    const available = bin in versions && !failed.includes(bin);
    return {
      id: `${kind}:${bin}`,
      title: bin,
      command: bin,
      kind,
      available,
      path: available ? `${kind === "shell" ? "/bin" : dir}/${bin}` : null,
      ...(failed.includes(bin) && { probeError: "timeout" }),
      ...(available && versions[bin] && { version: versions[bin] }),
      emits: [],
    };
  });
}

function withClis(host, versions, dir, minutes, failed, blocked = {}, signedOut = []) {
  const clis = detected(versions, dir, failed).map((cli) => ({
    ...cli,
    ...(cli.command in blocked && {
      blocked: { path: blocked[cli.command], reason: "windows-script" },
    }),
    ...(signedOut.includes(cli.command) && { signIn: "signed-out" }),
  }));
  return {
    ...host,
    clis,
    agentsCheckedAt: readAt(minutes).toISOString(),
    agents: clis.filter((c) => c.kind === "agent" && c.available).map((c) => c.command),
    agentVersions: Object.fromEntries(
      clis.flatMap((c) => (c.version ? [[c.command, c.version]] : [])),
    ),
    latestCliVersions: PUBLISHED,
  };
}

export async function stubCliStatus(context, { patchHosts, remoteHostId }) {
  await context.route(
    (url) => /^\/api\/hosts\/[^/]+\/agents\/jobs$/.test(url.pathname),
    (route) => {
      const remote = route.request().url().includes(`/hosts/${remoteHostId}/`);
      const codex = { job: remote ? FAILED_UPDATE : null, blocked: null };
      return route.fulfill({ json: { codex } });
    },
  );
  await patchHosts(context, (hosts) => {
    const local = hosts.find((host) => host.isLocal);
    const remote = hosts.find((host) => host.id === remoteHostId);
    const { codex: _, mcode: __, ...bare } = INSTALLED;
    return [
      withClis({ ...local, health: "online" }, INSTALLED, "/usr/local/bin", 1, [], {}, ["codex"]),
      withClis(
        { ...remote, health: "online" },
        { ...INSTALLED, codex: "0.170.0", mcode: "0.9.1" },
        "/opt/homebrew/bin",
        4,
      ),
      withClis(
        { ...remote, id: BUILD_BOX_ID, name: "build-box", health: "online" },
        bare,
        "/usr/bin",
        2,
        ["opencode"],
      ),
      withClis(
        { ...remote, id: TRAVEL_LAPTOP_ID, name: "travel-laptop", health: "offline" },
        INSTALLED,
        "/home/demo/.local/bin",
        180,
      ),
      withClis(
        { ...remote, id: WIN_DESK_ID, name: "win-desk", health: "online", platform: "win32" },
        bare,
        "/c/Users/demo/.local/bin",
        3,
        [],
        { mcode: MCODE_CMD },
      ),
    ];
  });
}
