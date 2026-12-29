// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserSidebarView } from "./right-sidebar/BrowserSidebarView.js";
import type { RightSidebarActions } from "./right-sidebar/views.js";
import { useDashboardStore } from "./store/index.js";
import type { BrowserPanelParams } from "./BrowserPanel.js";
import type { PreviewSource } from "./lib/browserHandoff.js";
import {
  HANDOFF_AGENT_PAGE_NOT_HTTP,
  HANDOFF_FAILED,
  HANDOFF_LOOPBACK,
  HANDOFF_NOT_HTTP,
  HANDOFF_NO_AGENT_PAGE,
  HANDOFF_PENDING,
  HANDOFF_PROXY_ADDRESS,
  previewResetPatch,
} from "./lib/browserHandoff.js";
import type { Session } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";
import { makeProject, makeSession } from "./test/fixtures.js";
import { mockFetch } from "./test/mockFetch.js";
import { resetStore } from "./test/resetStore.js";
import { SERVER_INFO_FIXTURE } from "./test/serverInfoFixture.js";
import { renderHost } from "./test/browserHostHarness.js";

// #3373 — the Browser pane's ⇄ button, through the grid's pane. Both engines
// are stand-ins: the preview reports what it loaded the way BrowserPanel does
// (by params, never by its iframe's address), and the agent's browser exposes
// the page address it would report and the navigation it was asked for.
// BrowserPanel's and BrowserPane's own halves are tested in their files.
type AgentProps = {
  params: { sessionId: number };
  toolbarStart?: ReactNode;
  toolbarEnd?: ReactNode;
  onUrlChange?: (url: string) => void;
  reloadEnd?: ReactNode;
  navigateTo?: { url: string; rev: number };
};
let agentProps: AgentProps | null = null;
let previewProps: {
  params: BrowserPanelParams;
  onShowInAgentBrowser?: () => void;
} | null = null;

function sourceOf(params: BrowserPanelParams): PreviewSource | null {
  if (params.kind === "external") return params.url ? { kind: "address", url: params.url } : null;
  return params.previewSlug ? { kind: "project", slug: params.previewSlug } : { kind: "project" };
}

// The engines' toolbar, holding the slots the shell hands them.
function Toolbar(props: {
  toolbarStart?: ReactNode;
  reloadEnd?: ReactNode;
  toolbarEnd?: ReactNode;
}) {
  return (
    <div className="browser-panel-toolbar">
      {props.toolbarStart}
      {props.reloadEnd}
      {props.toolbarEnd}
    </div>
  );
}

vi.mock("./BrowserPanel.js", () => ({
  BrowserPanel: (props: {
    params: BrowserPanelParams;
    toolbarStart?: ReactNode;
    toolbarEnd?: ReactNode;
    onSourceChange?: (s: PreviewSource | null) => void;
    onShowInAgentBrowser?: () => void;
  }) => {
    previewProps = props;
    const { onSourceChange, params } = props;
    useEffect(() => {
      onSourceChange?.(sourceOf(params));
    }, [onSourceChange, params]);
    return (
      <div data-testid="preview" data-params={JSON.stringify(props.params)}>
        <Toolbar {...props} />
      </div>
    );
  },
}));
vi.mock("./BrowserPane.js", () => ({
  BrowserPane: (props: AgentProps) => {
    agentProps = props;
    return (
      <div
        data-testid={`agent-${props.params.sessionId}`}
        data-navigate={props.navigateTo?.url ?? ""}
      >
        <Toolbar {...props} />
      </div>
    );
  },
}));

const session = (id: number, over: Partial<Session> = {}) =>
  makeSession({ id, projectId: 1, name: `agent ${id}`, nameLocked: true, ...over });

const toAgent = () => screen.getByRole("button", { name: "Open in the agent's browser" });
const toPreview = () => screen.getByRole("button", { name: "Open in the preview" });
const modeOf = () =>
  within(screen.getByRole("radiogroup", { name: "Browser mode" }))
    .getAllByRole("radio")
    .find((r) => r.getAttribute("aria-checked") === "true")?.textContent;
const previewParams = () =>
  JSON.parse(screen.getByTestId("preview").getAttribute("data-params") ?? "{}");
// Waits for a ⇄ button to say what it would do (or why it can't).
const titled = (button: () => HTMLElement, title: string) =>
  waitFor(() => expect(button()).toHaveAttribute("title", title));
const navigatedTo = (url: string) =>
  waitFor(() => expect(screen.getByTestId("agent-5")).toHaveAttribute("data-navigate", url));
// The grid's Browser pane, in Preview, showing an address of the project's.
const openExternal = (url: string) =>
  renderHost("browser", { projectId: 1, kind: "external", url });
// The grid's agent-browser pane for session 5, showing `page` once it loads.
async function openAgent(page: string | null) {
  const utils = renderHost("browserPane", { sessionId: 5, projectId: 1 });
  await waitFor(() => expect(screen.getByTestId("agent-5")).toBeInTheDocument());
  if (page != null) act(() => agentProps?.onUrlChange?.(page));
  return utils;
}
// Clicks ⇄ to the preview once it is enabled, and waits for the switch.
async function handToPreview() {
  await waitFor(() => expect(toPreview()).not.toHaveAttribute("aria-disabled"));
  await userEvent.click(toPreview());
  await waitFor(() => expect(modeOf()).toBe("Preview"));
}

describe("open in the other browser (#3373)", () => {
  let requests: string[];
  let browserEnabled: boolean;
  let addressAnswer: (slug: string | null) => Response | Promise<Response>;
  let previewAnswer: (url: string) => Response | Promise<Response>;
  let previewsAnswer: () => Response | Promise<Response>;

  beforeEach(() => {
    requests = [];
    browserEnabled = true;
    agentProps = null;
    previewProps = null;
    addressAnswer = () => jsonResponse(200, { ok: true, url: "http://localhost:5173/" });
    previewAnswer = () => jsonResponse(200, { kind: "project", label: "", path: "/" });
    previewsAnswer = () => jsonResponse(200, { slug: "target-slug", kind: "target", projectId: 1 });
    const { fetchMock } = mockFetch({
      "GET /api/sessions/:id/browser": () => jsonResponse(200, [{ id: 1 }]),
      "GET /api/sessions/:id/browser/address-for-preview": ({ url, query }) => {
        requests.push(url);
        return addressAnswer(query.get("slug"));
      },
      "POST /api/sessions/:id/browser/preview-for-address": ({ url, init }) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { url: string };
        requests.push(`${url} ${body.url}`);
        return previewAnswer(body.url);
      },
      "POST /api/previews": ({ init }) => {
        requests.push(`POST ${String(init?.body)}`);
        return previewsAnswer();
      },
      "GET /api/server-info": () =>
        jsonResponse(200, {
          ...SERVER_INFO_FIXTURE,
          features: { ...SERVER_INFO_FIXTURE.features, browser: browserEnabled },
        }),
    });
    vi.stubGlobal("fetch", fetchMock);
    resetStore({
      projects: [makeProject({ id: 1, name: "aurora" })],
      sessions: [session(5)],
      sessionsLoaded: true,
      activePanelId: "session-5",
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("preview -> agent's browser", () => {
    it("asks the server for a project preview's address, then opens it and switches", async () => {
      const { panel } = renderHost("browser", { projectId: 1 });
      await titled(toAgent, "Open http://localhost:5173/ in the agent's browser");
      expect(requests).toEqual(["/api/sessions/5/browser/address-for-preview"]);
      await userEvent.click(toAgent());
      await waitFor(() => expect(screen.getByTestId("agent-5")).toBeInTheDocument());
      expect(screen.getByTestId("agent-5")).toHaveAttribute(
        "data-navigate",
        "http://localhost:5173/",
      );
      expect(modeOf()).toMatch(/Agent's browser/);
      await waitFor(() => expect(panel.params.mode).toBe("agent"));
    });

    it("names a branch preview by slug in its request", async () => {
      addressAnswer = (slug) =>
        jsonResponse(200, { ok: true, url: `http://localhost:4100/?for=${slug}` });
      renderHost("browser", { projectId: 1, previewSlug: "feat-x-slug" });
      await waitFor(() => expect(toAgent().getAttribute("title")).toContain("for=feat-x-slug"));
      expect(requests).toEqual(["/api/sessions/5/browser/address-for-preview?slug=feat-x-slug"]);
      expect(requests.join(" ")).not.toContain("__mullion_preview");
      await userEvent.click(toAgent());
      await waitFor(() =>
        expect(agentProps?.navigateTo?.url).toBe("http://localhost:4100/?for=feat-x-slug"),
      );
      expect(agentProps?.navigateTo?.url).not.toContain("__mullion_preview");
    });

    it("sends an external address as is, without asking the server", async () => {
      openExternal("https://example.com/a?b=1");
      await titled(toAgent, "Open https://example.com/a?b=1 in the agent's browser");
      await userEvent.click(toAgent());
      await navigatedTo("https://example.com/a?b=1");
      expect(requests).toEqual([]);
    });

    it("is disabled for an address that is not http or https", async () => {
      openExternal("ftp://example.com/");
      await titled(toAgent, HANDOFF_NOT_HTTP);
      expect(toAgent()).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(toAgent());
      expect(modeOf()).toBe("Preview");
      expect(screen.queryByTestId("agent-5")).toBeNull();
    });

    it("is disabled for a localhost address, which is a different machine to each engine", async () => {
      openExternal("http://localhost:3000/");
      await titled(toAgent, HANDOFF_LOOPBACK);
      expect(toAgent()).toHaveAttribute("aria-disabled", "true");
      // Not offered in the "unavailable" state either.
      expect(previewProps?.onShowInAgentBrowser).toBeUndefined();
    });

    it.each([
      "https://preview-abc123.preview.example.com/?__mullion_preview=tok",
      "https://example.com/?__mullion_preview=tok",
    ])("refuses a preview proxy address pasted as an external one (%s)", async (url) => {
      openExternal(url);
      await titled(toAgent, HANDOFF_PROXY_ADDRESS);
      await userEvent.click(toAgent());
      expect(screen.queryByTestId("agent-5")).toBeNull();
    });

    it("is disabled for 0.0.0.0, which each engine dials as its own machine", async () => {
      openExternal("http://0.0.0.0:3000/");
      await titled(toAgent, HANDOFF_LOOPBACK);
    });

    it("shows the server's reason when the agent's browser cannot reach the preview", async () => {
      addressAnswer = () =>
        jsonResponse(200, { ok: false, reason: "The dev server runs on box-a, and ..." });
      renderHost("browser", { projectId: 1 });
      await titled(toAgent, "The dev server runs on box-a, and ...");
      expect(toAgent()).toHaveAttribute("aria-disabled", "true");
    });

    it("fails closed while the server has not answered, and when it errors", async () => {
      let release!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => {
        release = resolve;
      });
      addressAnswer = () => response;
      renderHost("browser", { projectId: 1 });
      await waitFor(() =>
        expect(requests).toContain("/api/sessions/5/browser/address-for-preview"),
      );
      expect(toAgent()).toHaveAttribute("title", HANDOFF_PENDING);
      expect(toAgent()).toHaveAttribute("aria-disabled", "true");
      await act(async () => release(jsonResponse(500, { message: "boom" })));
      // The error answer takes a few chained promises to render; on a loaded CI
      // runner that outlasts waitFor's 1s default (a flake seen on #3607).
      await waitFor(() => expect(toAgent()).toHaveAttribute("title", HANDOFF_FAILED), {
        timeout: 5000,
      });
      expect(toAgent()).toHaveAttribute("aria-disabled", "true");
      // Its own budget, so vitest's 5s default can't cut the waitFor above short.
    }, 10_000);

    it("is disabled with the switch's reason when the project has no session", async () => {
      resetStore({
        projects: [makeProject({ id: 1, name: "aurora" })],
        sessions: [],
        sessionsLoaded: true,
      });
      renderHost("browser", { projectId: 1 });
      await titled(toAgent, "No session in this project");
      expect(requests).toEqual([]);
    });

    it("offers the external preview's unavailable state a way to the agent's browser", async () => {
      openExternal("https://example.com/");
      await waitFor(() => expect(previewProps?.onShowInAgentBrowser).toBeDefined());
      act(() => previewProps?.onShowInAgentBrowser?.());
      await navigatedTo("https://example.com/");
    });

    it("has no ⇄ without the browser feature", async () => {
      browserEnabled = false;
      openExternal("https://example.com/");
      await waitFor(() => expect(screen.getByTestId("preview")).toBeInTheDocument());
      await act(async () => {});
      expect(screen.queryByRole("button", { name: /Open in the agent's browser/ })).toBeNull();
    });
  });

  describe("agent's browser -> preview", () => {
    it("opens one of the project's dev servers through the proxy, with the page's path", async () => {
      previewAnswer = () => jsonResponse(200, { kind: "project", label: "", path: "/a?b=1" });
      const { panel } = await openAgent("http://localhost:5173/a?b=1");
      await titled(toPreview, "Open http://localhost:5173/a?b=1 in the preview");
      // In the body, never the query, so the page address stays out of logs.
      expect(requests).toEqual([
        "/api/sessions/5/browser/preview-for-address http://localhost:5173/a?b=1",
      ]);
      await userEvent.click(toPreview());
      await waitFor(() => expect(modeOf()).toBe("Preview"));
      const params = previewParams();
      expect(params).toMatchObject({ projectId: 1, previewPath: "/a?b=1" });
      expect(params.kind).toBeUndefined();
      await waitFor(() => expect(panel.api.title).toBe("Browser · Preview: aurora"));
    });

    it("opens a branch preview by its slug", async () => {
      previewAnswer = () =>
        jsonResponse(200, { kind: "project", previewSlug: "br", label: "feat-x", path: "/" });
      const { panel } = await openAgent("http://localhost:4100/");
      await handToPreview();
      const params = previewParams();
      expect(params).toMatchObject({ projectId: 1, previewSlug: "br" });
      expect(params.previewPath).toBeUndefined();
      await waitFor(() => expect(panel.api.title).toBe("Browser · Preview: feat-x"));
      await waitFor(() => expect(panel.params.previewTarget).toBe("feat-x"));
    });

    it("opens a named preview target, creating its preview first", async () => {
      previewAnswer = () =>
        jsonResponse(200, { kind: "project", targetId: "t1", label: "Admin", path: "/x" });
      await openAgent("http://localhost:9000/x");
      await handToPreview();
      expect(requests).toContain(
        `POST ${JSON.stringify({ kind: "target", projectId: 1, targetId: "t1" })}`,
      );
      const params = previewParams();
      expect(params).toMatchObject({
        projectId: 1,
        previewSlug: "target-slug",
        targetName: "Admin",
        previewPath: "/x",
      });
    });

    it("opens any other page as an external address, keeping the project", async () => {
      previewAnswer = (url) => jsonResponse(200, { kind: "external", url });
      const { panel } = await openAgent("https://example.com/docs");
      await handToPreview();
      const params = previewParams();
      expect(params).toMatchObject({
        projectId: 1,
        kind: "external",
        url: "https://example.com/docs",
      });
      await waitFor(() => expect(panel.api.title).toBe("Browser · Preview: example.com"));
      // The pane keeps its project, so ⇄ and the switch stay usable.
      await titled(toAgent, "Open https://example.com/docs in the agent's browser");
    });

    it("is disabled, with the server's reason, for a localhost page that is no dev server", async () => {
      previewAnswer = () =>
        jsonResponse(200, {
          kind: "disabled",
          reason: "localhost:6000 is not one of this project's dev servers, ...",
        });
      await openAgent("http://localhost:6000/");
      await titled(toPreview, "localhost:6000 is not one of this project's dev servers, ...");
      await userEvent.click(toPreview());
      expect(modeOf()).toMatch(/Agent's browser/);
    });

    // #4836 — this dashboard is on localhost, so the agent's localhost is its own.
    it("offers a localhost page to your browser on a localhost dashboard", async () => {
      await openAgent("http://localhost:6000/");
      expect(screen.getByRole("button", { name: "Open in your browser" })).not.toHaveAttribute(
        "aria-disabled",
      );
    });

    it("never asks about a page that is not http or https", async () => {
      await openAgent("about:blank");
      await titled(toPreview, HANDOFF_NO_AGENT_PAGE);
      expect(requests).toEqual([]);
    });

    it("says a non-http page is not one the preview can open", async () => {
      await openAgent("chrome://settings/");
      await titled(toPreview, HANDOFF_AGENT_PAGE_NOT_HTTP);
      expect(requests).toEqual([]);
    });

    it("round-trips: preview -> agent -> preview lands on the project's own preview", async () => {
      renderHost("browser", { projectId: 1 });
      await waitFor(() => expect(toAgent()).not.toHaveAttribute("aria-disabled"));
      await userEvent.click(toAgent());
      await waitFor(() => expect(screen.getByTestId("agent-5")).toBeInTheDocument());
      act(() => agentProps?.onUrlChange?.("http://localhost:5173/"));
      await handToPreview();
      const params = previewParams();
      expect(params).toMatchObject({ projectId: 1 });
      expect(params.kind).toBeUndefined();
      expect(params.previewSlug).toBeUndefined();
    });
  });

  it("a change to the pane's own preview target wins over what ⇄ opened", async () => {
    previewAnswer = () =>
      jsonResponse(200, { kind: "project", previewSlug: "br", label: "feat-x", path: "/" });
    const { panel } = await openAgent("http://localhost:4100/");
    await handToPreview();
    // The host's write-back of the retarget keeps it.
    await waitFor(() => expect(panel.params.previewSlug).toBe("br"));
    expect(previewParams().previewSlug).toBe("br");
    // An opener refreshes the target (onOpenPreview bumps targetRev).
    act(() => panel.api.updateParameters({ targetName: "Docker", targetRev: 9 }));
    await waitFor(() =>
      expect(previewParams()).toMatchObject({
        previewSlug: "br",
        targetName: "Docker",
        targetRev: 9,
      }),
    );
  });

  it("drops a ⇄ click whose named target arrives after the pane moved on", async () => {
    previewAnswer = () =>
      jsonResponse(200, { kind: "project", targetId: "t1", label: "Admin", path: "/" });
    let release: (r: Response) => void = () => {};
    previewsAnswer = () => new Promise<Response>((r) => (release = r));
    const { panel } = await openAgent("http://localhost:9000/");
    await waitFor(() => expect(toPreview()).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(toPreview());
    // The user switches to Preview by hand while the target is created.
    await userEvent.click(
      within(screen.getByRole("radiogroup", { name: "Browser mode" })).getByRole("radio", {
        name: "Preview",
      }),
    );
    await act(async () =>
      release(jsonResponse(200, { slug: "late", kind: "target", projectId: 1 })),
    );
    await act(async () => {});
    expect(panel.params.previewSlug).toBeUndefined();
    expect(previewParams().previewSlug).toBeUndefined();
  });

  it("an opener's reset drops what ⇄ opened in the preview", async () => {
    previewAnswer = (url) => jsonResponse(200, { kind: "external", url });
    const { panel } = await openAgent("https://example.com/");
    await handToPreview();

    // What onOpenBrowser does to the project's pane.
    const reset = previewResetPatch(panel.params, { projectId: 1 });
    expect(reset).not.toBeNull();
    act(() => panel.api.updateParameters({ ...reset, mode: "preview" }));
    await waitFor(() => {
      const params = previewParams();
      expect(params.kind).toBeUndefined();
      expect(params.url).toBeUndefined();
    });
    await waitFor(() => expect(panel.api.title).toBe("Browser · Preview: aurora"));
  });

  // #3372 hosts the same BrowserShell in the right rail's Browser view below
  // 1100px, with its mode and preview in the store instead of a layout.
  describe("in the rail's Browser view", () => {
    const renderRail = () =>
      render(<BrowserSidebarView projectId={1} actions={{} as RightSidebarActions} />);

    it("opens the project preview's address in the followed session's browser", async () => {
      useDashboardStore.setState({ railBrowser: { mode: "preview", preview: null, rev: 0 } });
      renderRail();
      await titled(toAgent, "Open http://localhost:5173/ in the agent's browser");
      await userEvent.click(toAgent());
      await waitFor(() => expect(useDashboardStore.getState().railBrowser.mode).toBe("agent"));
      await navigatedTo("http://localhost:5173/");
    });

    it("opens the agent's page in the rail's preview, and keeps it in the store", async () => {
      previewAnswer = (url) => jsonResponse(200, { kind: "external", url });
      useDashboardStore.setState({ railBrowser: { mode: "agent", preview: null, rev: 0 } });
      renderRail();
      await waitFor(() => expect(screen.getByTestId("agent-5")).toBeInTheDocument());
      act(() => agentProps?.onUrlChange?.("https://example.com/x"));
      await waitFor(() => expect(toPreview()).not.toHaveAttribute("aria-disabled"));
      await userEvent.click(toPreview());
      await waitFor(() => expect(useDashboardStore.getState().railBrowser.mode).toBe("preview"));
      expect(useDashboardStore.getState().railBrowser.preview).toMatchObject({
        projectId: 1,
        kind: "external",
        url: "https://example.com/x",
      });
      await waitFor(() =>
        expect(previewParams()).toMatchObject({ kind: "external", url: "https://example.com/x" }),
      );
    });
  });
});
