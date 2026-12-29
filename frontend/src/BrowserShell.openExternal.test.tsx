// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://mullion.example.com/" }
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserShell } from "./BrowserShell.js";
import type { BrowserPanelParams } from "./BrowserPanel.js";
import {
  OPEN_LOOPBACK,
  OPEN_NOT_HTTP,
  OPEN_NO_PAGE,
  OPEN_PREVIEWS_OFF,
} from "./lib/browserOpenExternal.js";
import type { PreviewSource } from "./lib/browserHandoff.js";
import { useDashboardStore } from "./store/index.js";
import { makeProject, makeSession } from "./test/fixtures.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { mockFetch } from "./test/mockFetch.js";
import { resetStore } from "./test/resetStore.js";
import { SERVER_INFO_FIXTURE } from "./test/serverInfoFixture.js";

// #4836 — "Open in your browser", through BrowserShell, on a dashboard that
// was not opened through localhost. Both engines are stand-ins that report
// what the real ones report.
let reportAgentPage: ((url: string) => void) | undefined;

vi.mock("./BrowserPanel.js", () => ({
  BrowserPanel: (props: {
    params: BrowserPanelParams;
    toolbarEnd?: ReactNode;
    onSourceChange?: (s: PreviewSource | null) => void;
  }) => {
    const { onSourceChange, params } = props;
    useEffect(() => {
      if (params.kind === "external") {
        onSourceChange?.(params.url ? { kind: "address", url: params.url } : null);
      } else {
        onSourceChange?.({ kind: "project", slug: params.previewSlug, path: params.previewPath });
      }
    }, [onSourceChange, params]);
    return <div>{props.toolbarEnd}</div>;
  },
}));
vi.mock("./BrowserPane.js", () => ({
  BrowserPane: (props: { reloadEnd?: ReactNode; onUrlChange?: (url: string) => void }) => {
    reportAgentPage = props.onUrlChange;
    return <div>{props.reloadEnd}</div>;
  },
}));

const PREVIEWS_ON = {
  ...SERVER_INFO_FIXTURE,
  previewsEnabled: true,
  previewBaseHost: "preview.example.com",
  previewAuthRequired: true,
};

const button = () => screen.getByRole("button", { name: "Open in your browser" });
const toasts = () => useDashboardStore.getState().toasts;

describe("open in your browser (#4836)", () => {
  let serverInfo: typeof SERVER_INFO_FIXTURE;
  let tokens: number;
  let tokenFails: boolean;
  let tab: { opener: unknown; close: () => void; location: { replace: (url: string) => void } };
  const open = vi.fn<typeof window.open>();

  beforeEach(() => {
    serverInfo = PREVIEWS_ON;
    tokens = 0;
    tokenFails = false;
    reportAgentPage = undefined;
    tab = { opener: window, close: vi.fn(), location: { replace: vi.fn() } };
    open.mockReset().mockReturnValue(tab as unknown as Window);
    vi.stubGlobal("open", open);
    const { fetchMock } = mockFetch({
      "GET /api/server-info": () => jsonResponse(200, serverInfo),
      "GET /api/sessions/:id/browser": () => jsonResponse(200, [{ id: 1 }]),
      "GET /api/sessions/:id/browser/address-for-preview": () =>
        jsonResponse(200, { ok: false, reason: "n/a" }),
      "POST /api/sessions/:id/browser/preview-for-address": () =>
        jsonResponse(200, { kind: "disabled", reason: "n/a" }),
      "POST /api/previews": () =>
        jsonResponse(200, { slug: "proj", kind: "project", projectId: 1 }),
      "POST /api/previews/:slug/token": () =>
        tokenFails
          ? jsonResponse(500, { message: "no token for you" })
          : jsonResponse(200, { token: `tok${++tokens}` }),
    });
    vi.stubGlobal("fetch", fetchMock);
    resetStore({
      projects: [makeProject({ id: 1, devServerUrl: "5173" })],
      sessions: [makeSession({ id: 5, projectId: 1 })],
      sessionsLoaded: true,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderShell = (mode: "preview" | "agent", params: BrowserPanelParams = {}) =>
    render(
      <BrowserShell
        mode={mode}
        onModeChange={() => {}}
        browserEnabled
        previewParams={{ projectId: 1, ...params }}
        agentSession={makeSession({ id: 5, projectId: 1 })}
        agentSessionTitle="agent"
        agentDisabledReason={null}
      />,
    );

  // Clicks and returns the address the new tab was given.
  async function clickedAddress(): Promise<string> {
    const replace = vi.mocked(tab.location.replace);
    const before = replace.mock.calls.length;
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(button());
    await waitFor(() => expect(replace.mock.calls.length).toBe(before + 1));
    return replace.mock.calls[before]![0];
  }

  it.each([
    ["a project", {}, "https://preview-proj.preview.example.com/?__mullion_preview="],
    [
      "a branch or target",
      { previewSlug: "br", previewPath: "/a" },
      "https://preview-br.preview.example.com/a?__mullion_preview=",
    ],
  ])("asks for a fresh token on every click, for %s preview", async (_, params, base) => {
    renderShell("preview", params);
    expect(await clickedAddress()).toBe(`${base}tok1`);
    expect(await clickedAddress()).toBe(`${base}tok2`);
    expect(open).toHaveBeenLastCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain("tok1");
  });

  it("opens an external address as it is, without a token", async () => {
    renderShell("preview", { kind: "external", url: "https://example.org/x" });
    expect(await clickedAddress()).toBe("https://example.org/x");
    expect(tokens).toBe(0);
  });

  it("opens the dev server's own address when there is no preview proxy", async () => {
    serverInfo = SERVER_INFO_FIXTURE;
    resetStore({
      projects: [makeProject({ id: 1, devServerUrl: "http://box.example:5173/" })],
    });
    renderShell("preview");
    await act(async () => {});
    expect(await clickedAddress()).toBe("http://box.example:5173/");
  });

  it("opens the page the agent is on", async () => {
    renderShell("agent");
    await waitFor(() => expect(reportAgentPage).toBeDefined());
    act(() => reportAgentPage!("https://example.org/agent"));
    expect(await clickedAddress()).toBe("https://example.org/agent");
  });

  async function expectDisabled(reason: string) {
    await waitFor(() => expect(button()).toHaveAttribute("title", reason));
    expect(button()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button());
    expect(open).not.toHaveBeenCalled();
  }

  it.each([
    [null, OPEN_NO_PAGE],
    ["about:blank", OPEN_NO_PAGE],
    ["chrome://settings/", OPEN_NOT_HTTP],
    ["http://localhost:5173/", OPEN_LOOPBACK],
  ])("is disabled when the agent's page is %s", async (page, reason) => {
    renderShell("agent");
    await waitFor(() => expect(reportAgentPage).toBeDefined());
    if (page) act(() => reportAgentPage!(page));
    await expectDisabled(reason);
  });

  it.each([
    [{ kind: "external" as const }, OPEN_NO_PAGE],
    [{ kind: "external" as const, url: "ftp://example.org/" }, OPEN_NOT_HTTP],
    [{ previewSlug: "br" }, OPEN_PREVIEWS_OFF],
    [{}, OPEN_NOT_HTTP],
  ])("is disabled in Preview for %o", async (params, reason) => {
    serverInfo = SERVER_INFO_FIXTURE;
    renderShell("preview", params);
    await expectDisabled(reason);
  });

  it("closes the tab and says why when the token request fails", async () => {
    tokenFails = true;
    renderShell("preview", { previewSlug: "br" });
    await userEvent.click(button());
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(tab.location.replace).not.toHaveBeenCalled();
    expect(toasts()).toMatchObject([{ kind: "error" }]);
    expect(JSON.stringify(toasts())).toContain("no token for you");
  });

  it("says so when the browser blocks the new tab", async () => {
    open.mockReturnValue(null);
    renderShell("preview", { previewSlug: "br" });
    await userEvent.click(button());
    expect(JSON.stringify(toasts())).toContain("blocked the new tab");
    expect(tokens).toBe(0);
  });
});
