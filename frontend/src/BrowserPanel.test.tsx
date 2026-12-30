// @vitest-environment jsdom
/* eslint-disable @typescript-eslint/no-explicit-any */
import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DockviewPanelApi } from "dockview-react";
import type { DockControl, Preview } from "./api/index.js";
import { makeSession } from "./test/fixtures.js";
import { BrowserPanel } from "./BrowserPanel.js";
import { useDashboardStore } from "./store/index.js";
import { api } from "./api/index.js";
import type { ServerInfo } from "./api/index.js";
import { makeProject, makeServerInfo } from "./test/fixtures.js";
import { jsonResponse } from "./test/jsonResponse.js";

const PROJECT = makeProject({ name: "mullion", cwd: "/home/x/mullion", devServerUrl: "5173" });

const SERVER_INFO_BASE = makeServerInfo({
  features: { browser: true, devices: false, deviceDiscovery: true },
});

// jsdom provides no window.matchMedia at all (unlike a real browser) — every
// test needs one now that BrowserPanel.tsx's own empty-address-bar autoFocus
// reads it (item B.5 of the mobile UI/UX overhaul). Defaults to desktop
// (matches: false) so the ~25 pre-existing tests, none of which cared about
// this before, keep their original (implicit) desktop assumption; the two
// mobile-specific tests below override it explicitly.
function stubMatchMedia(matches: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

// The external-browser suites (kind: external, saved URLs, scheme
// normalization, favorites) are in BrowserPanel.external.test.tsx (#3699).
describe("BrowserPanel", () => {
  beforeEach(() => {
    vi.spyOn(api, "getDevServerStatus").mockResolvedValue({ online: true });
    stubMatchMedia(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useDashboardStore.setState({ projects: [], sessions: [] });
  });

  // #4840 — a project with no dev server address.
  describe("with no dev server address", () => {
    const BRANCH_PREVIEW = {
      slug: "feat",
      kind: "project",
      projectId: 1,
      sessionId: 7,
      upstreamPort: 40663,
      branch: "feat/a",
    } as Preview;

    function show({
      detected = null as string | null,
      previews = [] as Preview[],
      controls = [] as DockControl[],
    } = {}) {
      vi.spyOn(api, "listProjectUrls").mockResolvedValue([]);
      vi.spyOn(api, "listProjectDock").mockResolvedValue(controls);
      vi.spyOn(api, "listDockSetups").mockResolvedValue([]);
      useDashboardStore.setState({
        projects: [
          {
            ...PROJECT,
            devServerUrl: null,
            detectedDevServerPort: detected,
            currentBranch: "feat/b",
          },
        ],
        sessions: [makeSession({ id: 7, projectId: 1, kind: "dock", status: "active" })],
        previews,
        refreshPreviews: vi.fn().mockResolvedValue(undefined),
        openPreviewRequest: null,
      });
      render(<BrowserPanel params={{ projectId: 1 }} />);
    }

    const PREVIEW_CONTROL = { id: "demo", title: "Demo", command: "make demo", preview: true };
    const HINT = /no dev server URL configured/i;

    it("shows only the settings hint when there is nothing to preview", async () => {
      show();
      expect(await screen.findByText(HINT)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /preview/i })).toBeNull();
    });

    it("asks for nothing while the project is not loaded", async () => {
      const dock = vi.spyOn(api, "listProjectDock");
      useDashboardStore.setState({ projects: [] });
      render(<BrowserPanel params={{ projectId: 1 }} />);
      expect(await screen.findByText(HINT)).toBeInTheDocument();
      expect(dock).not.toHaveBeenCalled();
    });

    it("keeps the hint for a detected dev server, next to the preview offer", async () => {
      show({ detected: "5173", controls: [PREVIEW_CONTROL] });
      expect(await screen.findByText(/detected one running on port 5173/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Start preview of feat/b" })).toBeInTheDocument();
    });

    it("lists the running branch previews and opens one, without the hint", async () => {
      show({ previews: [BRANCH_PREVIEW], controls: [PREVIEW_CONTROL] });
      await userEvent.click(await screen.findByRole("button", { name: "Open preview of feat/a" }));
      expect(useDashboardStore.getState().openPreviewRequest).toMatchObject({
        slug: "feat",
        branch: "feat/a",
      });
      expect(screen.queryByText(HINT)).toBeNull();
      expect(screen.queryByRole("button", { name: /^Start preview/ })).toBeNull();
    });

    it("starts the current branch's preview, saying when it installs", async () => {
      const create = vi.spyOn(api, "createBranchPreview").mockReturnValue(new Promise(() => {}));
      show({ controls: [PREVIEW_CONTROL] });
      vi.spyOn(api, "listDockSetups").mockResolvedValue([
        { projectId: 1, hostId: "local", dockControlId: null, branch: "feat/b", startedAt: 1 },
      ]);
      await userEvent.click(await screen.findByRole("button", { name: "Start preview of feat/b" }));
      expect(create).toHaveBeenCalledWith(1, "feat/b");
      expect(
        await screen.findByRole("button", { name: "Installing dependencies…" }, { timeout: 4000 }),
      ).toBeDisabled();
      expect(screen.queryByText(HINT)).toBeNull();
    });
  });

  it("embeds the dev server URL directly (no POST) when previews aren't enabled server-wide", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({ projects: [PROJECT] });

    render(<BrowserPanel params={{ projectId: 1 }} />);

    const frame = await screen.findByTitle("Preview");
    expect(frame).toHaveAttribute("src", PROJECT.devServerUrl);
    // Three calls: project-urls fetch + server-info fetch (fires once on
    // mount, then again when savedUrls is populated by the first fetch)
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refuses to embed a project devServerUrl with a dangerous scheme (CodeQL: js/xss-through-dom)", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({
      projects: [{ ...PROJECT, devServerUrl: "javascript:alert(document.domain)" }],
    });

    render(<BrowserPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText(/scheme can't be previewed/i)).toBeInTheDocument();
    expect(screen.queryByTitle("Preview")).not.toBeInTheDocument();
    // A dangerous scheme is a settings problem, not a transient one — a
    // reload would just re-run the identical, still-dangerous URL.
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("also embeds directly if previewsEnabled is true but previewBaseHost is somehow empty", async () => {
    // Defensive-only case (Hermes review, PR #46): server-info's two fields
    // should never actually disagree (previewsEnabled is derived from
    // PREVIEW_BASE_HOST being non-empty), but this guards against silently
    // building an invalid host like "preview-<slug>./" if they ever do —
    // falls back to the same direct-embed path as previewsEnabled: false.
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: true, previewBaseHost: "" }),
        ),
      ),
    );
    useDashboardStore.setState({ projects: [PROJECT] });

    render(<BrowserPanel params={{ projectId: 1 }} />);

    const frame = await screen.findByTitle("Preview");
    expect(frame).toHaveAttribute("src", PROJECT.devServerUrl);
  });

  it("renders an iframe pointed at the resolved preview subdomain once everything is available", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/projects/1/urls" && method === "GET") {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url === "/api/server-info" && method === "GET") {
        const info: ServerInfo = {
          ...SERVER_INFO_BASE,
          previewsEnabled: true,
          previewBaseHost: "preview.example.com",
        };
        return Promise.resolve(jsonResponse(200, info));
      }
      if (url === "/api/previews" && method === "POST") {
        return Promise.resolve(
          jsonResponse(201, {
            slug: "abc123",
            kind: "project",
            projectId: 1,
            externalUrl: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        );
      }
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    useDashboardStore.setState({ projects: [PROJECT] });

    render(<BrowserPanel params={{ projectId: 1 }} />);

    const frame = await screen.findByTitle("Preview");
    expect(frame).toHaveAttribute(
      "src",
      `${window.location.protocol}//preview-abc123.preview.example.com/`,
    );
  });

  describe("a branch preview pane, bound to its slug (#2016)", () => {
    const branchSrc = `${window.location.protocol}//preview-br1.preview.example.com/`;
    function mock(opts: { enabled?: boolean; probe?: number; info?: "fail" } = {}) {
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls") return Promise.resolve(jsonResponse(200, []));
        if (url === "/api/server-info") {
          if (opts.info === "fail") return Promise.resolve(jsonResponse(500, { message: "nope" }));
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: opts.enabled ?? true,
              previewBaseHost: "preview.example.com",
            }),
          );
        }
        if (url === branchSrc && opts.probe) {
          return Promise.resolve(jsonResponse(opts.probe, { message: "preview unavailable" }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }
    const noDevServer = { ...PROJECT, devServerUrl: null };

    it("labels a named-only target and permits retry after an unreachable endpoint", async () => {
      mock({ probe: 503 });
      useDashboardStore.setState({ projects: [noDevServer] });
      render(
        <BrowserPanel params={{ projectId: 1, previewSlug: "br1", targetName: "Docker web" }} />,
      );
      expect(await screen.findByText(/Check its configured destination/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    });

    it.each([200, 503])(
      "retains named target identity when Dockview replaces parameters (probe %s)",
      async (probe) => {
        mock({ probe });
        useDashboardStore.setState({ projects: [noDevServer] });
        function Pane() {
          const [params, replace] = useState({
            projectId: 1,
            previewSlug: "br1",
            targetName: "Docker web",
            targetRev: 7,
          });
          const [panelApi] = useState(
            () => ({ updateParameters: replace }) as unknown as DockviewPanelApi,
          );
          return <BrowserPanel params={params} api={panelApi} />;
        }
        render(<Pane />);
        if (probe === 503) {
          expect(await screen.findByText(/Check its configured destination/)).toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
        } else {
          await screen.findByTitle("Preview");
          expect(screen.getByText("Docker web")).toBeInTheDocument();
        }
        expect(screen.queryByRole("button", { name: /Dev server/ })).toBeNull();
      },
    );

    it("keeps a named target distinct from the default and refreshes it on a repeated open", async () => {
      mock();
      useDashboardStore.setState({ projects: [noDevServer] });
      const { rerender } = render(
        <BrowserPanel
          params={{ projectId: 1, previewSlug: "br1", targetName: "Docker web", targetRev: 1 }}
        />,
      );
      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute("src", branchSrc);
      expect(screen.getByText("Docker web")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Dev server/ })).toBeNull();
      rerender(
        <BrowserPanel
          params={{ projectId: 1, previewSlug: "br1", targetName: "Docker web", targetRev: 2 }}
        />,
      );
      await waitFor(() => expect(screen.getByTitle("Preview")).not.toBe(frame));
    });

    it("serves the slug through the proxy without a devServerUrl or a new preview", async () => {
      const fetchMock = mock();
      useDashboardStore.setState({ projects: [noDevServer] });
      const updateParameters = vi.fn();
      render(
        <BrowserPanel
          params={{ projectId: 1, previewSlug: "br1" }}
          api={{ updateParameters } as unknown as DockviewPanelApi}
        />,
      );
      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute("src", branchSrc);
      // Dockview replaces parameters, so every write must retain the binding.
      expect(updateParameters).toHaveBeenCalled();
      for (const [update] of updateParameters.mock.calls)
        expect(update).toMatchObject({ projectId: 1, previewSlug: "br1" });
      expect(
        fetchMock.mock.calls.some(
          ([u, i]) => String(u) === "/api/previews" && i?.method === "POST",
        ),
      ).toBe(false);
      expect(screen.queryByText(/no dev server URL configured/)).not.toBeInTheDocument();
    });

    it("says the dev server may still be starting when the proxy can't reach it", async () => {
      mock({ probe: 502 });
      useDashboardStore.setState({ projects: [noDevServer] });
      render(<BrowserPanel params={{ projectId: 1, previewSlug: "br1" }} />);
      expect(await screen.findByText(/may still be starting/)).toBeInTheDocument();
    });

    it("explains previews being off, and a failed server-info", async () => {
      mock({ enabled: false });
      useDashboardStore.setState({ projects: [noDevServer] });
      const { unmount } = render(<BrowserPanel params={{ projectId: 1, previewSlug: "br1" }} />);
      expect(await screen.findByText(/Previews are not enabled/)).toBeInTheDocument();
      unmount();
      mock({ info: "fail" });
      render(<BrowserPanel params={{ projectId: 1, previewSlug: "br1" }} />);
      expect(await screen.findByText("nope")).toBeInTheDocument();
    });
  });

  // Issue #1318 — src/plugins/preview-proxy.ts now sends
  // Access-Control-Allow-Origin on its own early-return error responses
  // (404/401/429/502/503), so a fetch() of the resolved preview `src` can
  // read a genuine proxy error's status *before* the iframe ever mounts.
  // One test per status this file's own scope calls out (404/401/429) —
  // the frontend can't and doesn't need to distinguish between them (see
  // isPreviewProxyError's own comment), so all three assert the same
  // generic message and retry affordance.
  describe("detects a preview-proxy error via a readable probe status (issue #1318)", () => {
    const previewSrc = `${window.location.protocol}//preview-abc123.preview.example.com/`;

    function buildFetchMock(probeStatus: number) {
      return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          const info: ServerInfo = {
            ...SERVER_INFO_BASE,
            previewsEnabled: true,
            previewBaseHost: "preview.example.com",
          };
          return Promise.resolve(jsonResponse(200, info));
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        if (url === previewSrc) {
          expect(init?.redirect).toBe("manual");
          return Promise.resolve(jsonResponse(probeStatus, { message: "preview unavailable" }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      });
    }

    it.each([404, 401, 429])(
      "shows the unavailable state with a retry button on a probed %i",
      async (probeStatus) => {
        vi.stubGlobal("fetch", buildFetchMock(probeStatus));
        useDashboardStore.setState({ projects: [PROJECT] });

        render(<BrowserPanel params={{ projectId: 1 }} />);

        expect(
          await screen.findByText(/preview isn't reachable through the proxy/),
        ).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
        expect(screen.queryByTitle("Preview")).not.toBeInTheDocument();
      },
    );

    it("shows the unavailable state for an external preview when probed with a proxy error", async () => {
      const extPreviewSrc = `${window.location.protocol}//preview-ext123.preview.example.com/`;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          if (url === "/api/server-info" && method === "GET") {
            const info: ServerInfo = {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            };
            return Promise.resolve(jsonResponse(200, info));
          }
          if (url === "/api/previews" && method === "POST") {
            return Promise.resolve(
              jsonResponse(201, {
                slug: "ext123",
                kind: "external",
                projectId: null,
                externalUrl: "https://example.com",
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            );
          }
          if (url === extPreviewSrc) {
            expect(init?.redirect).toBe("manual");
            return Promise.resolve(jsonResponse(404, { message: "preview unavailable" }));
          }
          return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
        }),
      );

      render(<BrowserPanel params={{ kind: "external", url: "https://example.com" }} />);

      expect(
        await screen.findByText(/preview isn't reachable through the proxy/),
      ).toBeInTheDocument();
      expect(screen.queryByTitle("Preview")).not.toBeInTheDocument();
    });

    it("mounts the iframe when the probe returns a redirect", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          if (url === "/api/projects/1/urls" && method === "GET") {
            return Promise.resolve(jsonResponse(200, []));
          }
          if (url === "/api/server-info" && method === "GET") {
            const info: ServerInfo = {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            };
            return Promise.resolve(jsonResponse(200, info));
          }
          if (url === "/api/previews" && method === "POST") {
            return Promise.resolve(
              jsonResponse(201, {
                slug: "abc123",
                kind: "project",
                projectId: 1,
                externalUrl: null,
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            );
          }
          if (url === previewSrc) {
            expect(init?.redirect).toBe("manual");
            return Promise.resolve(new Response(null, { status: 302 }));
          }
          return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
        }),
      );
      useDashboardStore.setState({ projects: [PROJECT] });

      render(<BrowserPanel params={{ projectId: 1 }} />);

      expect(await screen.findByTitle("Preview")).toBeInTheDocument();
      expect(
        screen.queryByText(/preview isn't reachable through the proxy/),
      ).not.toBeInTheDocument();
    });
  });

  it("degrades to an error message when creating the preview fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            }),
          );
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(jsonResponse(404, { message: "Unknown project 1" }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      }),
    );
    useDashboardStore.setState({ projects: [PROJECT] });

    render(<BrowserPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText("Unknown project 1")).toBeInTheDocument();
  });

  it("re-requests a preview when Reload is clicked", async () => {
    let previewCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            }),
          );
        }
        if (url === "/api/previews" && method === "POST") {
          previewCalls += 1;
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      }),
    );
    useDashboardStore.setState({ projects: [PROJECT] });

    const user = userEvent.setup();
    render(<BrowserPanel params={{ projectId: 1 }} />);
    await screen.findByTitle("Preview");
    // Two preview calls: one from the initial effect, one from the effect
    // re-firing when savedUrls is populated by the project-urls fetch
    expect(previewCalls).toBe(2);

    await user.click(screen.getByTitle("Reload"));
    await vi.waitFor(() => expect(previewCalls).toBe(3));
  });

  it("shows a readable error with a retry button instead of the raw proxy response when the dev server is unreachable (issue #1309)", async () => {
    vi.spyOn(api, "getDevServerStatus").mockResolvedValue({ online: false });
    let previewCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            }),
          );
        }
        if (url === "/api/previews" && method === "POST") {
          previewCalls += 1;
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      }),
    );
    useDashboardStore.setState({ projects: [PROJECT] });

    const user = userEvent.setup();
    render(<BrowserPanel params={{ projectId: 1 }} />);

    expect(await screen.findByText(/Dev server not reachable/)).toBeInTheDocument();
    expect(screen.queryByTitle("Preview")).not.toBeInTheDocument();

    const callsBeforeRetry = previewCalls;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(previewCalls).toBeGreaterThan(callsBeforeRetry));
  });

  it("keeps an already-loaded iframe visible when a later poll tick reports the dev server offline", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "getDevServerStatus")
      .mockResolvedValueOnce({ online: true })
      .mockResolvedValue({ online: false });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
            }),
          );
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      }),
    );
    useDashboardStore.setState({ projects: [PROJECT] });

    render(<BrowserPanel params={{ projectId: 1 }} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const frame = screen.getByTitle("Preview");
    fireEvent.load(frame);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    expect(screen.getByTitle("Preview")).toBeInTheDocument();
  });

  describe("preview-host auth token (issue #383)", () => {
    it("appends the bootstrap token query param to the iframe src when previewAuthRequired is true", async () => {
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          const info: ServerInfo = {
            ...SERVER_INFO_BASE,
            previewsEnabled: true,
            previewBaseHost: "preview.example.com",
            previewAuthRequired: true,
          };
          return Promise.resolve(jsonResponse(200, info));
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        if (url === "/api/previews/abc123/token" && method === "POST") {
          return Promise.resolve(jsonResponse(200, { token: "bootstrap-token-value" }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);
      useDashboardStore.setState({ projects: [PROJECT] });

      render(<BrowserPanel params={{ projectId: 1 }} />);

      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute(
        "src",
        `${window.location.protocol}//preview-abc123.preview.example.com/?__mullion_preview=bootstrap-token-value`,
      );
    });

    it("does not mint a bootstrap token when previewAuthRequired is false", async () => {
      // The existing "renders an iframe pointed at the resolved preview
      // subdomain" test above already proves this implicitly (its fetch
      // stub has no handler for POST /api/previews/:slug/token, so an
      // unwanted call there would reject and fail the test) — this test
      // makes the assertion explicit and asserts the exact plain src too.
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: true,
              previewBaseHost: "preview.example.com",
              previewAuthRequired: false,
            }),
          );
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);
      useDashboardStore.setState({ projects: [PROJECT] });

      render(<BrowserPanel params={{ projectId: 1 }} />);

      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute(
        "src",
        `${window.location.protocol}//preview-abc123.preview.example.com/`,
      );
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining("/token"),
        expect.anything(),
      );
    });

    it("still recovers the plain slug via the dockview panel params once a token query param is appended", async () => {
      const updateParameters = vi.fn();
      const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls" && method === "GET") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info" && method === "GET") {
          const info: ServerInfo = {
            ...SERVER_INFO_BASE,
            previewsEnabled: true,
            previewBaseHost: "preview.example.com",
            previewAuthRequired: true,
          };
          return Promise.resolve(jsonResponse(200, info));
        }
        if (url === "/api/previews" && method === "POST") {
          return Promise.resolve(
            jsonResponse(201, {
              slug: "abc123",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        if (url === "/api/previews/abc123/token" && method === "POST") {
          return Promise.resolve(jsonResponse(200, { token: "bootstrap-token-value" }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);
      useDashboardStore.setState({ projects: [PROJECT] });

      render(
        <BrowserPanel
          params={{ projectId: 1 }}
          api={{ updateParameters } as unknown as DockviewPanelApi}
        />,
      );

      await screen.findByTitle("Preview");
      await vi.waitFor(() => {
        const lastCall = updateParameters.mock.calls.at(-1)?.[0] as { slug?: string } | undefined;
        expect(lastCall?.slug).toBe("abc123");
      });
    });
  });

  describe("Remediation Plan Additions", () => {
    it("renders the dev server status dot (online/offline) based on endpoint status", async () => {
      vi.spyOn(api, "getDevServerStatus").mockResolvedValue({ online: false });
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/urls")) return Promise.resolve(jsonResponse(200, []));
        if (url.endsWith("/server-info")) {
          return Promise.resolve(
            jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false }),
          );
        }
        return Promise.reject(new Error(`unhandled: ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);

      useDashboardStore.setState({ projects: [PROJECT] });
      render(<BrowserPanel params={{ projectId: 1 }} />);

      expect(await screen.findByTitle("Dev server offline")).toBeInTheDocument();
    });

    it("toggles Follow Agent state when follow button is clicked", async () => {
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/urls")) return Promise.resolve(jsonResponse(200, []));
        if (url.endsWith("/server-info")) {
          return Promise.resolve(
            jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false }),
          );
        }
        return Promise.reject(new Error(`unhandled: ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);

      useDashboardStore.setState({
        projects: [PROJECT],
        activePanelId: "session-10",
        sessions: [
          {
            id: 10,
            projectId: 1,
            kind: "dock",
            status: "active",
            command: "npm run dev",
            browserUrl: "https://agent-navigated.com",
            createdAt: "2026-01-01T00:00:00.000Z",
          } as any,
        ],
      });

      const user = userEvent.setup();
      render(<BrowserPanel params={{ projectId: 1 }} />);

      const followBtn = await screen.findByTitle("Follow Agent URL Sync");
      expect(followBtn).not.toHaveClass("active");

      await user.click(followBtn);
      expect(followBtn).toHaveClass("active");

      await user.click(followBtn);
      expect(followBtn).not.toHaveClass("active");
    });
  });
});

// Audit finding 30 — a failed favorites fetch was console-only, and the
// effect of that was that it looked exactly like "you have no favorites":
// the dropdown button simply never renders, with nothing to say why.
describe("failed favorites fetch (audit finding 30)", () => {
  it("reports the failure to the user", async () => {
    useDashboardStore.getState().clearToasts();
    vi.spyOn(api, "listFavoriteUrls").mockRejectedValue(new Error("the server said no"));
    render(<BrowserPanel params={{ kind: "external", url: "https://example.com" }} />);

    await waitFor(() => {
      const toasts = useDashboardStore.getState().toasts;
      expect(toasts).toHaveLength(1);
      expect(toasts[0].kind).toBe("error");
      expect(toasts[0].message).toContain("Could not load your favorites.");
      expect(toasts[0].message).toContain("the server said no");
    });
  });

  it("reports nothing when the favorites load", async () => {
    useDashboardStore.getState().clearToasts();
    vi.spyOn(api, "listFavoriteUrls").mockResolvedValue([]);
    render(<BrowserPanel params={{ kind: "external", url: "https://example.com" }} />);

    await waitFor(() => {
      expect(api.listFavoriteUrls).toHaveBeenCalled();
    });
    expect(useDashboardStore.getState().toasts).toHaveLength(0);
  });
});
