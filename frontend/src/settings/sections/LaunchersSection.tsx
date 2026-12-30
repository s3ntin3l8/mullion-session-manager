import { useEffect, useState } from "react";
import { useDashboardStore } from "../../store/index.js";
import { api, LOCAL_HOST_ID } from "../../api/index.js";
import { Dropdown, Row, SecondaryButton } from "../../ui/primitives.js";
import { AGENT_OPTIONS } from "../agentOptions.js";
import { CliTable } from "./CliTable.js";

const SHELL_OPTIONS = [
  { value: "zsh", label: "zsh" },
  { value: "bash", label: "bash" },
];

export function LaunchersSection() {
  const { settings, updateSettings, refreshHosts } = useDashboardStore();
  const [copied, setCopied] = useState(false);
  const [crsConfigDir, setCrsConfigDir] = useState<string | null>(null);
  const [skipPermissionFlags, setSkipPermissionFlags] = useState<Record<string, string>>({});

  useEffect(() => {
    // The primary reads its own list on demand, so a fresh boot has none yet:
    // ask it to, rather than showing an empty table.
    void refreshHosts()
      .then(async () => {
        const local = useDashboardStore.getState().hosts.find((h) => h.id === LOCAL_HOST_ID);
        if (!local || local.clis) return;
        await api.refreshHostAgents(LOCAL_HOST_ID);
        await refreshHosts();
      })
      .catch(() => {});
    api
      .getServerInfo()
      .then((info) => setCrsConfigDir(info.crsConfigDir))
      .catch(() => setCrsConfigDir(null));
    api
      .getSkipPermissionFlags()
      .then(setSkipPermissionFlags)
      .catch(() => {});
  }, [refreshHosts]);

  // No in-browser filesystem access to actually open .crs/actions.json (see
  // the plan's "drop Reveal" decision for the sibling Projects section) —
  // copying the resolved path to the clipboard is the closest reasonable
  // adaptation of the reference's "Manage" button.
  const manageGlobalLaunchers = () => {
    void navigator.clipboard
      ?.writeText(`${crsConfigDir ?? "~/.config/crs"}/actions.json`)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  };

  return (
    <>
      <CliTable skipFlags={skipPermissionFlags} />

      <Row label="Default shell" desc="Shell for new terminal sessions.">
        <Dropdown
          value={settings.launchers.defaultShell}
          onChange={(v) => updateSettings({ launchers: { defaultShell: v } })}
          options={SHELL_OPTIONS}
        />
      </Row>
      <Row label="Default agent" desc="Agent selected by default when you start a session.">
        <Dropdown
          value={settings.launchers.defaultAgent}
          onChange={(v) => updateSettings({ launchers: { defaultAgent: v } })}
          options={AGENT_OPTIONS}
        />
      </Row>
      <Row
        label="Global launchers"
        desc="Custom commands available in every project. Copy the file path to edit it."
      >
        <SecondaryButton onClick={manageGlobalLaunchers}>
          {copied ? "Copied" : "Copy path"}
        </SecondaryButton>
      </Row>
    </>
  );
}
