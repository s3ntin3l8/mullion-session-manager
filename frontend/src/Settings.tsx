import { useMemo, useState } from "react";
import { SearchIcon } from "./ui/icons.js";
import { SettingsShell } from "./settings/SettingsShell.js";
import { SettingsLoadGate } from "./settings/SettingsLoadGate.js";
import {
  SECTIONS,
  filterSettingsSections,
  phoneSections,
  resolveSettingsSection,
  type SettingsSection,
  type SettingsSectionLink,
} from "./settings/settingsSections.js";
import { AppearanceSection } from "./settings/sections/AppearanceSection.js";
import { TerminalSection } from "./settings/sections/TerminalSection.js";
import { ProjectsSection } from "./settings/sections/ProjectsSection.js";
import { HostsSection } from "./settings/sections/HostsSection.js";
import { AgentsSection } from "./settings/sections/AgentsSection.js";
import { NotificationsSection } from "./settings/sections/NotificationsSection.js";
import { DockSection } from "./settings/sections/DockSection.js";
import { SessionsSection } from "./settings/sections/SessionsSection.js";
import { TaskMasterSection } from "./settings/sections/TaskMasterSection.js";
import { ReviewRelaySection } from "./settings/sections/ReviewRelaySection.js";
import { RunwaySection } from "./settings/sections/RunwaySection.js";
import { GitHubSection } from "./settings/sections/GitHubSection.js";
import { ServerInfoSection } from "./settings/sections/ServerInfoSection.js";
import { StorageSection } from "./settings/sections/StorageSection.js";
import { AccountSection } from "./settings/sections/AccountSection.js";
import { DevicesSection } from "./settings/sections/DevicesSection.js";
import { InputSection } from "./settings/sections/InputSection.js";
import { AgentContextSection } from "./settings/sections/AgentContextSection.js";
import { McpServersSection } from "./settings/sections/McpServersSection.js";
import { BrowserSection } from "./settings/sections/BrowserSection.js";
import { SearchInput } from "./ui/primitives.js";
import { useLayoutBand } from "./lib/layoutTier.js";
import { useDashboardStore } from "./store/index.js";
import type { OpenPage } from "./settings/ListPage.js";

export type { SettingsSection, SettingsSectionLink } from "./settings/settingsSections.js";

// The app's Settings modal. The frame (nav rail, focus trap, phone
// drill-down) is SettingsShell, shared with Project settings (#3406). No `open` prop — App.tsx only mounts this while open, so
// `initialSection` is read once via a lazy useState initializer.
export function Settings({
  onClose,
  initialSection: initialSectionLink = "appearance",
  phone = false,
  backStack = false,
  onPairPhone,
}: {
  onClose: () => void;
  initialSection?: SettingsSectionLink;
  // Phone tier: back from a section's content returns to the list before it
  // closes Settings (usePhoneBackStack).
  phone?: boolean;
  // Compact tiers (phone or tablet): Android back closes Settings. Separate
  // from `phone` because the section drill-down is phone-only UI — tablet
  // keeps the side-by-side nav rail but still wants the back gesture.
  backStack?: boolean;
  // Devices → "Pair a phone": closes Settings and opens the pairing flow in
  // the right sidebar's Devices view (#3744).
  onPairPhone?: () => void;
}) {
  const initialSection = resolveSettingsSection(initialSectionLink);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [query, setQuery] = useState("");
  // The open page of a section that is a list with a page per entry.
  const [page, setPage] = useState<OpenPage | null>(null);
  const band = useLayoutBand(useDashboardStore((s) => s.settings.layoutMode));
  const goTo = (id: SettingsSection) => {
    if (phone || id !== section) setPage(null);
    setSection(id);
  };
  const meta = SECTIONS.find((s) => s.id === section)!;

  const visibleSections = useMemo(() => {
    const base = phone ? phoneSections() : SECTIONS;
    return filterSettingsSections(base, query);
  }, [query, phone]);

  return (
    <SettingsShell
      title="Settings"
      closeLabel="Close settings"
      listLabel="settings list"
      sections={visibleSections}
      active={meta}
      onSelect={goTo}
      // Too narrow for three columns: this section's list takes the nav's place.
      navAway={section === "agents" && !phone && band === "rails-full"}
      listPage={section === "agents" ? { open: page, onBack: () => setPage(null) } : undefined}
      onClose={onClose}
      // A deep link (e.g. the server-status pill's `openSettings("server")`)
      // starts on its content; a generic open (⌘, / the toolbar gear, both
      // defaulting to "appearance") starts on the phone's nav list. A deep
      // link that targets Appearance itself starts on the list: one extra tap.
      startOnContent={initialSection !== "appearance"}
      // The phone's tab bar stays on screen and usable under Settings.
      modal={!phone}
      phone={phone}
      backStack={backStack}
      navTop={
        <div className="settings-nav-search ui-input-wrap">
          <SearchIcon size={15} strokeWidth={1.9} />
          <SearchInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search settings…"
          />
        </div>
      }
      navEmpty={<div className="settings-nav-empty">No matching settings.</div>}
    >
      {section === "account" && <AccountSection />}
      {section !== "account" && (
        <SettingsLoadGate>
          {section === "appearance" && <AppearanceSection />}
          {section === "terminal" && <TerminalSection />}
          {section === "input" && <InputSection />}
          {section === "notifications" && <NotificationsSection />}
          {section === "sessions" && <SessionsSection />}
          {section === "agents" && (
            <AgentsSection
              onClose={onClose}
              layout={phone ? "stack" : band === "rails-halves" ? "menu" : "columns"}
              open={page}
              onOpen={setPage}
            />
          )}
          {section === "agent-context" && <AgentContextSection />}
          {section === "mcp-servers" && <McpServersSection />}
          {section === "tasks" && <TaskMasterSection onOpenAgents={() => goTo("agents")} />}
          {section === "projects" && <ProjectsSection />}
          {section === "dock" && <DockSection />}
          {section === "browser" && <BrowserSection />}
          {section === "devices" && <DevicesSection onPairPhone={onPairPhone} />}
          {section === "hosts" && <HostsSection onOpenAgents={() => goTo("agents")} />}
          {section === "github" && <GitHubSection />}
          {section === "review-relay" && <ReviewRelaySection />}
          {section === "runway" && <RunwaySection />}
          {section === "storage" && <StorageSection />}
          {section === "server" && <ServerInfoSection />}
        </SettingsLoadGate>
      )}
    </SettingsShell>
  );
}
