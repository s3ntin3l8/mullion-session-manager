// @vitest-environment jsdom
// One table per kind of control: each row writes its own setting. Saving,
// failures and limits are checked at the form parts (ui/settingsForm.test.tsx)
// and the table (test/services/settings-ranges.test.ts).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import { useDashboardStore } from "../../store/index.js";
import { __flushPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";

const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
  const request = `${init?.method ?? "GET"} ${String(input)}`;
  if (request === "PATCH /api/settings") {
    return Promise.resolve(jsonResponse(200, DEFAULT_SETTINGS));
  }
  // The agent context page's bundle status.
  if (request === "GET /api/bundle-sync/status") {
    return Promise.resolve(jsonResponse(200, { clis: [] }));
  }
  // The page's skills list, which no test here reads.
  if (request === "GET /api/skills") return new Promise<Response>(() => {});
  unexpected.push(request);
  return Promise.reject(new Error(`unhandled fetch in test: ${request}`));
});
let unexpected: string[] = [];

beforeEach(() => {
  fetchMock.mockClear();
  unexpected = [];
  vi.stubGlobal("fetch", fetchMock);
  useDashboardStore.setState({ settings: DEFAULT_SETTINGS, settingsLoaded: true });
});
afterEach(() => {
  expect(unexpected).toEqual([]);
  vi.unstubAllGlobals();
});

async function rowOf(section: "sessions" | "agent-context", label: string) {
  render(<Settings onClose={vi.fn()} initialSection={section} />);
  return (await screen.findByText(label)).closest(".settings-row") as HTMLElement;
}

function expectSaved(key: string, value: unknown) {
  expect(useDashboardStore.getState().settings.sessions).toHaveProperty(key, value);
  __flushPendingSettingsPatchForTests();
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/settings",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ sessions: { [key]: value } }),
    }),
  );
}

describe("Settings -> Sessions and agent context: switches", () => {
  it.each([
    ["sessions", "Persist session event history", "eventPersistence", false],
    ["sessions", "Auto-open child session panels", "autoOpenChildPanels", false],
    [
      "sessions",
      "Tell the parent when a child finishes or needs a human",
      "notifyParentOnChildFinish",
      true,
    ],
    [
      "sessions",
      "Continue a session after a usage limit resets",
      "autoResumeAfterRateLimit",
      false,
    ],
    ["sessions", "Agents ask before irreversible actions", "confirmDestructiveMcpTools", true],
    ["sessions", "Disable Claude in Chrome", "claudeNoChrome", false],
    ["agent-context", "Inject agent guide", "injectAgentGuide", true],
    ["agent-context", "Inject Mullion tooling bundle", "injectMullionBundle", true],
    ["agent-context", "Inject project briefing", "injectProjectBriefing", true],
  ] as const)("%s: '%s' writes %s, from %s", async (section, label, key, stored) => {
    const toggle = (await rowOf(section, label)).querySelector("button") as HTMLElement;
    expect(toggle).toHaveAttribute("aria-pressed", String(stored));
    await userEvent.click(toggle);
    expectSaved(key, !stored);
  });
});

describe("Settings -> Sessions: numbers", () => {
  it.each([
    ["Event history retention", "eventRetentionDays", 90],
    ["Event history cap per session", "eventRetentionPerSession", 500],
    ["Max child sessions per parent", "maxChildSessionsPerParent", 12],
    ["Fan-out quota warning", "fanOutQuotaWarnPercent", 0],
  ] as const)("'%s' writes %s", async (label, key, typed) => {
    const user = userEvent.setup();
    const input = (await rowOf("sessions", label)).querySelector("input") as HTMLInputElement;
    expect(input).toHaveValue(DEFAULT_SETTINGS.sessions[key]);
    await user.clear(input);
    await user.type(input, String(typed));
    // Nothing is saved while typing: the retention numbers start a real delete.
    expect(useDashboardStore.getState().settings.sessions).toBe(DEFAULT_SETTINGS.sessions);
    await user.tab();
    expectSaved(key, typed);
  });
});
