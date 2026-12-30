// The launcher with a CLI this machine lacks (launcher-cli-missing-on-host,
// #4885): the demo's remote host is online and has mcode, the project has a
// checkout on it, and this machine does not have mcode. The demo's remote host
// never connects and the CLIs this machine really has would differ per image,
// so hosts, projects and launchers are all fixed here.
// A sibling of hooks.mjs, which is at the file-length limit.
const CHECKED_AT = "2026-10-01T09:00:00.000Z";

const agent = (bin, title) => ({
  id: `agent:${bin}`,
  title,
  command: bin,
  kind: "agent",
  available: true,
  path: `/usr/bin/${bin}`,
  emits: [],
});

const withClis = (host, clis) => ({
  ...host,
  agents: clis.map((c) => c.command),
  clis,
  agentsCheckedAt: CHECKED_AT,
});

export async function stubLauncherCli(context, { patchGet, patchHosts, remoteHostId }) {
  const local = [agent("claude", "Claude Code"), agent("codex", "Codex")];
  await patchHosts(context, (hosts) =>
    hosts.map((host) => {
      if (host.isLocal) return withClis(host, local);
      if (host.id !== remoteHostId) return host;
      return withClis(
        { ...host, health: "online", capacity: hosts.find((h) => h.isLocal).capacity },
        [agent("claude", "Claude Code"), agent("mcode", "MiniMax Code")],
      );
    }),
  );
  await patchGet(context, "/api/projects", (projects) =>
    projects.map((project) => ({
      ...project,
      hostCwds: { ...project.hostCwds, [remoteHostId]: project.cwd },
    })),
  );
  await context.route(
    (url) => /^\/api\/projects\/\d+\/actions$/.test(url.pathname),
    (route) =>
      route.fulfill({
        json: [...local, { id: "shell:zsh", title: "zsh", command: "zsh", kind: "shell" }],
      }),
  );
}
