// Settings → Agents: every agent with its worst state over all hosts, and a
// page for each (#4996).
import { useEffect, useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, LOCAL_HOST_ID } from "../../api/index.js";
import { resolveAgentLogo } from "../../cliLogos.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { ClockIcon, FileTextIcon, RefreshIcon, TerminalPromptIcon } from "../../ui/icons.js";
import { Dropdown, Eyebrow, Row, SecondaryButton } from "../../ui/primitives.js";
import { MANAGED_CLIS } from "../../../../src/shared/agent-clis.js";
import { AGENT_OPTIONS } from "../agentOptions.js";
import { agentState } from "../cliStatus.js";
import { ListPage } from "../ListPage.js";
import { useCliJobs } from "../useCliJobs.js";
import { useCopy } from "../useCopy.js";
import type { ListPageProps } from "../ListPage.js";
import { AgentPage } from "./AgentPage.js";
import type { Checks } from "./AgentPage.js";
import { RunwaySection } from "./RunwaySection.js";

const SHELL = "shell";
const LAUNCHERS = "global-launchers";
const USAGE_LIMITS = "runway";
const SHELL_OPTIONS = [
  { value: "zsh", label: "zsh" },
  { value: "bash", label: "bash" },
];
/** Hosts "Check all hosts" asks at a time. */
const CHECKS_AT_ONCE = 3;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function DefaultShell() {
  const { settings, updateSettings } = useDashboardStore();
  return (
    <Row label="Default shell">
      <Dropdown
        value={settings.launchers.defaultShell}
        onChange={(v) => updateSettings({ launchers: { defaultShell: v } })}
        options={SHELL_OPTIONS}
      />
    </Row>
  );
}

function Defaults({ shell }: { shell: boolean }) {
  const { settings, updateSettings } = useDashboardStore();
  return (
    <section aria-label="Defaults">
      <Eyebrow title="Defaults" />
      <Row label="Default agent">
        <Dropdown
          value={settings.launchers.defaultAgent}
          onChange={(v) => updateSettings({ launchers: { defaultAgent: v } })}
          options={AGENT_OPTIONS}
        />
      </Row>
      {shell && <DefaultShell />}
    </section>
  );
}

function GlobalLaunchers() {
  const { copied, copy } = useCopy();
  const [configDir, setConfigDir] = useState("~/.config/crs");
  useEffect(() => {
    api
      .getServerInfo()
      .then((info) => info.crsConfigDir && setConfigDir(info.crsConfigDir))
      .catch(() => {});
  }, []);
  return (
    <section aria-label="Global launchers">
      <Row
        label="actions.json"
        desc="Custom commands available in every project. Copy the file path to edit it."
      >
        <SecondaryButton onClick={() => copy(`${configDir}/actions.json`)}>
          {copied ? "Copied" : "Copy path"}
        </SecondaryButton>
      </Row>
    </section>
  );
}

export function AgentsSection({ onClose, ...page }: ListPageProps & { onClose: () => void }) {
  const { settings, hosts, theme, refreshHosts } = useDashboardStore();
  const cliJobs = useCliJobs(hosts.map((h) => h.id));
  const [skipFlags, setSkipFlags] = useState<Record<string, string>>({});
  const [checks, setChecks] = useState<Checks>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [latestError, setLatestError] = useState<string | null>(null);

  useEffect(() => {
    // The primary reads its own list on demand, so a fresh boot has none yet.
    void refreshHosts()
      .then(async () => {
        const local = useDashboardStore.getState().hosts.find((h) => h.id === LOCAL_HOST_ID);
        if (!local || local.clis) return;
        await api.refreshHostAgents(LOCAL_HOST_ID);
        await refreshHosts();
      })
      .catch(() => {});
    api
      .getSkipPermissionFlags()
      .then(setSkipFlags)
      .catch(() => {});
  }, [refreshHosts]);

  const check = async (id: string) => {
    setChecks((now) => ({ ...now, [id]: { busy: true } }));
    try {
      await api.refreshHostAgents(id);
      await refreshHosts();
      await cliJobs.load(id);
      setChecks((now) => ({ ...now, [id]: undefined }));
    } catch (err) {
      setChecks((now) => ({ ...now, [id]: { error: message(err) } }));
    }
  };

  const checkAll = async () => {
    setCheckingAll(true);
    setLatestError(null);
    const queue = hosts
      .filter((h) => h.health !== "offline" && !h.approvalPending && !h.machineIdentityRevoked)
      .map((h) => h.id);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await check(id);
    };
    await Promise.all([
      api
        .refreshLatestCliVersions()
        .then(() => refreshHosts())
        .catch((err: unknown) => setLatestError(message(err))),
      ...Array.from({ length: CHECKS_AT_ONCE }, worker),
    ]);
    setCheckingAll(false);
  };

  // The terminal is behind Settings, so Settings closes for it.
  const signIn = async (hostId: string, bin: string) => {
    const started = await cliJobs.attempt(hostId, bin, () => api.signInCli(hostId, bin));
    if (!started) return;
    const store = useDashboardStore.getState();
    await store.refreshSessions().catch(() => {});
    onClose();
    store.requestOpenSession(started.sessionId);
  };

  const entries = MANAGED_CLIS.map(({ bin: id, label: title }) => {
    const logo = resolveAgentLogo(id, theme);
    return {
      id,
      title,
      icon: logo && <img src={logo} alt="" width={16} height={16} />,
      state: agentState(hosts, id, cliJobs.jobs),
    };
  });

  return (
    <ListPage
      {...page}
      label="Agents"
      entries={[
        ...entries,
        {
          id: SHELL,
          title: "Shell",
          icon: <TerminalPromptIcon size={16} />,
          state: { text: settings.launchers.defaultShell, tone: "dim" },
        },
        {
          id: LAUNCHERS,
          title: "Global launchers",
          icon: <FileTextIcon size={16} />,
          state: { text: "actions.json", tone: "dim" },
        },
        {
          id: USAGE_LIMITS,
          title: "Usage limits",
          icon: <ClockIcon size={16} />,
          state: { text: "Runway", tone: "dim" },
        },
      ]}
      action={
        <>
          <SecondaryButton
            onClick={() => void checkAll()}
            disabled={checkingAll}
            icon={<RefreshIcon size={12} />}
          >
            {checkingAll ? "Checking…" : "Check all hosts"}
          </SecondaryButton>
          {latestError && <ErrorText>Latest versions: {latestError}</ErrorText>}
        </>
      }
      // The Shell page has the default shell itself.
      footer={<Defaults shell={page.open?.id !== SHELL} />}
    >
      {(id) =>
        id === USAGE_LIMITS ? (
          <RunwaySection />
        ) : id === LAUNCHERS ? (
          <GlobalLaunchers />
        ) : id === SHELL ? (
          <section aria-label="Starting sessions">
            <Eyebrow title="Starting sessions" />
            <DefaultShell />
          </section>
        ) : (
          <AgentPage
            bin={id}
            phone={page.layout === "stack"}
            lines={entries.find((e) => e.id === id)!.state.lines}
            skipFlag={skipFlags[id]}
            checks={checks}
            onCheck={(hostId) => void check(hostId)}
            cliJobs={cliJobs}
            onSignIn={(hostId) => void signIn(hostId, id)}
          />
        )
      }
    </ListPage>
  );
}
