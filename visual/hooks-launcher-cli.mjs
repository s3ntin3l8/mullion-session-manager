// The launcher with a CLI this machine lacks (launcher-cli-missing-on-host,
// #4885): the demo's remote host is online and has mcode, the project has a
// checkout on it, and this machine does not have mcode. The demo's remote host
// never connects and the CLIs this machine really has would differ per image,
// so hosts, projects and launchers are all fixed here.
// A sibling of hooks.mjs, which is at the file-length limit.
const CHECKED_AT = "2026-10-01T09:00:00.000Z";

// Titled by its binary, as detection titles it.
const agent = (bin) => ({
  id: `agent:${bin}`,
  title: bin,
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
  const local = [agent("claude"), agent("codex")];
  // A demo installs nothing; the notice offers Install as a real host would.
  await context.route(
    (url) => url.pathname === "/api/hosts/local/agents/jobs",
    (route) => route.fulfill({ json: { mcode: { job: null, blocked: null } } }),
  );
  await patchHosts(context, (hosts) =>
    hosts.map((host) => {
      if (host.isLocal) return withClis(host, local);
      if (host.id !== remoteHostId) return host;
      return withClis(
        { ...host, health: "online", capacity: hosts.find((h) => h.isLocal).capacity },
        [agent("claude"), agent("mcode")],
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
