// @vitest-environment jsdom
// BrowserPanel in external mode (issue #28 phase 5): saved URLs (#109),
// scheme normalization, back/forward and favorites. Split out of
// BrowserPanel.test.tsx (#3699), whose fixtures and setup this file carries.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserPanel } from "./BrowserPanel.js";
import { useDashboardStore } from "./store/index.js";
import { api } from "./api/index.js";
import type { Project } from "./api/index.js";
import { makeServerInfo } from "./test/fixtures.js";
import { jsonResponse } from "./test/jsonResponse.js";

const PROJECT: Project = {
  id: 1,
  name: "mullion",
  cwd: "/home/x/mullion",
  hostId: "local",
  placement: "pinned",
  hostCwds: {},
  devServerUrl: "5173",
  detectedDevServerPort: null,
  currentBranch: null,
  autoFetch: null,
  ruleFiles: [],
  defaultAgent: null,
  defaultReviewAgent: null,
  mergeOnApprove: null,
  pushTaskBranchOnFailure: false,
  autoApprove: null,
  allowCrossProjectSpawn: null,
  maxAutoReturnRounds: null,
  autoClaim: null,
  maxConcurrentTasks: null,
  conventionalCommitTitles: null,
  autoTagRelease: null,
  injectAgentGuide: null,
  injectProjectBriefing: null,
  injectWorkflowConventions: null,
  suppressConventionsInjectionAfterScaffold: null,
  conventionsHash: null,
  conventionsDrifted: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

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

  describe("kind: external (issue #28 phase 5)", () => {
    it("shows an empty-address-bar prompt when opened with no url and fetches favorite URLs", async () => {
      const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, [])));
      vi.stubGlobal("fetch", fetchMock);

      render(<BrowserPanel params={{ kind: "external" }} />);

      expect(await screen.findByText(/Type a URL above/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith("/api/browser-urls/favorites", expect.anything());
    });

    // Mobile UI/UX overhaul, item B.5 — the address bar autofocuses on an
    // empty panel (so a desktop user can start typing immediately), but that
    // same autofocus pops the on-screen keyboard on mobile the instant the
    // panel mounts, with no click involved — unlike every other autoFocus in
    // the app, which is gated behind an explicit user action. (stubMatchMedia
    // is defined at module scope — see its own comment — and defaults to
    // desktop in the outer beforeEach; these two tests just make the
    // per-scenario override explicit.)
    it("autofocuses the empty address bar on desktop", async () => {
      stubMatchMedia(false);
      const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, [])));
      vi.stubGlobal("fetch", fetchMock);

      render(<BrowserPanel params={{ kind: "external" }} />);

      expect(await screen.findByPlaceholderText("https://example.com")).toHaveFocus();
    });

    it("does not autofocus the empty address bar on mobile", async () => {
      stubMatchMedia(true);
      const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, [])));
      vi.stubGlobal("fetch", fetchMock);

      render(<BrowserPanel params={{ kind: "external" }} />);

      expect(await screen.findByPlaceholderText("https://example.com")).not.toHaveFocus();
    });

    it("embeds a typed URL directly (no POST) when previews aren't enabled server-wide", async () => {
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/server-info") {
          return Promise.resolve(
            jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
          );
        }
        if (url === "/api/browser-urls/favorites") {
          return Promise.resolve(jsonResponse(200, []));
        }
        return Promise.reject(new Error(`unhandled fetch: ${url}`));
      });
      vi.stubGlobal("fetch", fetchMock);

      render(<BrowserPanel params={{ kind: "external", url: "https://example.com" }} />);

      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute("src", "https://example.com");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("refuses to embed a javascript: URL, even from a restored workspace layout's params.url (CodeQL: js/xss-through-dom)", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
          ),
        ),
      );

      render(
        <BrowserPanel params={{ kind: "external", url: "javascript:alert(document.domain)" }} />,
      );

      expect(await screen.findByText(/scheme can't be previewed/i)).toBeInTheDocument();
      expect(screen.queryByTitle("Preview")).not.toBeInTheDocument();
    });

    it("refuses to embed a data: URL the same way", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
          ),
        ),
      );

      render(
        <BrowserPanel params={{ kind: "external", url: "data:text/html,<script>1</script>" }} />,
      );

      expect(await screen.findByText(/scheme can't be previewed/i)).toBeInTheDocument();
    });

    it("reuses the pre-created slug from params instead of creating a second preview", async () => {
      let previewCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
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
            return Promise.reject(new Error("should not create a preview — slug was pre-supplied"));
          }
          return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
        }),
      );

      render(
        <BrowserPanel
          params={{ kind: "external", url: "https://example.com", slug: "preseeded" }}
        />,
      );

      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute(
        "src",
        `${window.location.protocol}//preview-preseeded.preview.example.com/`,
      );
      expect(previewCalls).toBe(0);
    });

    it("navigating the address bar to a new URL creates a fresh preview and repoints the iframe", async () => {
      const createdUrls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? "GET";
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
            const body = JSON.parse(String(init?.body)) as { url: string };
            createdUrls.push(body.url);
            return Promise.resolve(
              jsonResponse(201, {
                slug: `slug-${createdUrls.length}`,
                kind: "external",
                projectId: null,
                externalUrl: body.url,
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            );
          }
          return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
        }),
      );

      const user = userEvent.setup();
      render(
        <BrowserPanel
          params={{ kind: "external", url: "https://example.com", slug: "preseeded" }}
        />,
      );
      await screen.findByTitle("Preview");

      const addressBar = screen.getByPlaceholderText("https://example.com");
      await user.clear(addressBar);
      await user.type(addressBar, "https://other.example{Enter}");

      await vi.waitFor(() => expect(createdUrls).toEqual(["https://other.example"]));
      const frame = await screen.findByTitle("Preview");
      expect(frame).toHaveAttribute(
        "src",
        `${window.location.protocol}//preview-slug-1.preview.example.com/`,
      );
    });
  });

  describe("saved URLs (issue #109)", () => {
    const SAVED_URLS = [
      {
        id: 10,
        projectId: 1,
        label: "Staging",
        url: "https://staging.example.com",
        favorite: true,
        order: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: 11,
        projectId: 1,
        label: "CI",
        url: "https://ci.example.com",
        favorite: false,
        order: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    function stubFetch(
      handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
    ) {
      vi.stubGlobal("fetch", vi.fn(handler));
    }

    const noPreviewInfo = { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" };
    const previewInfo = {
      ...SERVER_INFO_BASE,
      previewsEnabled: true,
      previewBaseHost: "preview.example.com",
    };

    it("shows a URL selector dropdown with saved URLs and Dev server option", async () => {
      useDashboardStore.setState({ projects: [PROJECT], projectUrls: { 1: SAVED_URLS } });
      stubFetch((url) => {
        const s = String(url);
        if (s === "/api/projects/1/urls") return Promise.resolve(jsonResponse(200, SAVED_URLS));
        if (s === "/api/server-info") return Promise.resolve(jsonResponse(200, noPreviewInfo));
        return Promise.reject(new Error(`unhandled: ${s}`));
      });

      render(<BrowserPanel params={{ projectId: 1 }} />);
      await screen.findByTitle("Preview");
      await userEvent.setup().click(screen.getByText("Dev server"));

      expect(await screen.findByText("Staging")).toBeInTheDocument();
      expect(await screen.findByText("CI")).toBeInTheDocument();
      expect(await screen.findByText("Manage URLs…")).toBeInTheDocument();
    });

    it("shows a favorited star indicator on saved URLs that are favorited", async () => {
      useDashboardStore.setState({ projects: [PROJECT], projectUrls: { 1: SAVED_URLS } });
      stubFetch((url) => {
        const s = String(url);
        if (s === "/api/projects/1/urls") return Promise.resolve(jsonResponse(200, SAVED_URLS));
        if (s === "/api/server-info") return Promise.resolve(jsonResponse(200, noPreviewInfo));
        return Promise.reject(new Error(`unhandled: ${s}`));
      });

      render(<BrowserPanel params={{ projectId: 1 }} />);
      await screen.findByTitle("Preview");
      await userEvent.setup().click(screen.getByText("Dev server"));

      await screen.findByText("Staging");
      // Only Staging (favorite: true) has a star
      const stars = document.querySelectorAll(".browser-panel-dropdown-star");
      expect(stars.length).toBe(1);
    });

    it("clicking a saved URL creates an external preview and navigates the iframe", async () => {
      const savedUrls = SAVED_URLS.slice(0, 1);
      useDashboardStore.setState({ projects: [PROJECT], projectUrls: { 1: savedUrls } });
      let externalCallCount = 0;
      stubFetch((input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/projects/1/urls") return Promise.resolve(jsonResponse(200, savedUrls));
        if (url === "/api/server-info" && method === "GET") {
          return Promise.resolve(jsonResponse(200, previewInfo));
        }
        if (url === "/api/previews" && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { kind?: string; url?: string };
          if (body.kind === "external") {
            externalCallCount += 1;
            const slug = `slug-ext-${externalCallCount}`;
            return Promise.resolve(
              jsonResponse(201, {
                slug,
                kind: "external",
                projectId: null,
                externalUrl: body.url,
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            );
          }
          return Promise.resolve(
            jsonResponse(201, {
              slug: "slug-proj",
              kind: "project",
              projectId: 1,
              externalUrl: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled: ${method} ${url}`));
      });

      const user = userEvent.setup();
      render(<BrowserPanel params={{ projectId: 1 }} />);
      await screen.findByTitle("Preview");

      await user.click(screen.getByText("Dev server"));
      await screen.findByText("Staging");
      await user.click(screen.getByText("Staging"));

      await vi.waitFor(() => expect(externalCallCount).toBe(1));
      const frame = screen.getByTitle("Preview");
      expect(frame).toHaveAttribute(
        "src",
        `${window.location.protocol}//preview-slug-ext-1.preview.example.com/`,
      );
    });
  });

  it("auto-prepends protocol+scheme when the user types a bare domain and presses Enter", async () => {
    const createdUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/browser-urls/favorites") {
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
          const body = JSON.parse(String(init?.body)) as { url: string };
          createdUrls.push(body.url);
          return Promise.resolve(
            jsonResponse(201, {
              slug: "bare-domain-slug",
              kind: "external",
              projectId: null,
              externalUrl: body.url,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch: ${method} ${url}`));
      }),
    );

    const user = userEvent.setup();
    render(<BrowserPanel params={{ kind: "external" }} />);
    const addressBar = screen.getByPlaceholderText("https://example.com");
    await user.type(addressBar, "example.com");
    await user.keyboard("{Enter}");

    await vi.waitFor(() => expect(createdUrls.length).toBe(1));
    expect(createdUrls[0]).toBe(`${window.location.protocol}//example.com`);
    const frame = await screen.findByTitle("Preview");
    expect(frame).toHaveAttribute(
      "src",
      `${window.location.protocol}//preview-bare-domain-slug.preview.example.com/`,
    );
  });

  it("leaves an explicit http:// scheme alone — no double-prepend", async () => {
    const createdUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/browser-urls/favorites") {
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
          const body = JSON.parse(String(init?.body)) as { url: string };
          createdUrls.push(body.url);
          return Promise.resolve(
            jsonResponse(201, {
              slug: "explicit-slug",
              kind: "external",
              projectId: null,
              externalUrl: body.url,
              createdAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch: ${method} ${url}`));
      }),
    );

    const user = userEvent.setup();
    render(<BrowserPanel params={{ kind: "external" }} />);
    const addressBar = screen.getByPlaceholderText("https://example.com");
    await user.clear(addressBar);
    await user.type(addressBar, "http://example.com");
    await user.keyboard("{Enter}");

    await vi.waitFor(() => expect(createdUrls.length).toBe(1));
    expect(createdUrls[0]).toBe("http://example.com");
  });

  it("normalizes params.url without a scheme on init", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/browser-urls/favorites") {
          return Promise.resolve(jsonResponse(200, []));
        }
        if (url === "/api/server-info") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: false,
              previewBaseHost: "",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch: ${url}`));
      }),
    );

    render(<BrowserPanel params={{ kind: "external", url: "example.com" }} />);

    const frame = await screen.findByTitle("Preview");
    expect(frame).toHaveAttribute("src", `${window.location.protocol}//example.com`);
  });

  it("shows the refresh button in unavailable state so the user can retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/browser-urls/favorites") {
          return Promise.resolve(jsonResponse(200, []));
        }
        return Promise.resolve(jsonResponse(500, { message: "Server error" }));
      }),
    );

    render(<BrowserPanel params={{ kind: "external", url: "https://broken.example.com" }} />);

    await screen.findByText("Server error");
    expect(screen.getByTitle("Reload")).toBeInTheDocument();
  });

  // #3371 — the Browser pane offers back and forward in Agent's browser only:
  // a cross-origin iframe's history cannot be read.
  it("has no back or forward buttons in external mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/browser-urls/favorites") {
          return Promise.resolve(jsonResponse(200, []));
        }
        return Promise.resolve(
          jsonResponse(200, { ...SERVER_INFO_BASE, previewsEnabled: false, previewBaseHost: "" }),
        );
      }),
    );

    render(<BrowserPanel params={{ kind: "external" }} />);

    expect(screen.getByPlaceholderText("https://example.com")).toBeInTheDocument();
    expect(screen.queryByTitle("Back")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Forward")).not.toBeInTheDocument();
  });

  it("shows favorited URLs across all projects in a dropdown in external mode", async () => {
    const FAV_URLS = [
      {
        id: 20,
        projectId: 1,
        label: "Staging",
        url: "https://staging.example.com",
        favorite: true,
        order: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: 21,
        projectId: 2,
        label: "CI",
        url: "https://ci.example.com",
        favorite: true,
        order: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/browser-urls/favorites") {
          return Promise.resolve(jsonResponse(200, FAV_URLS));
        }
        if (url === "/api/server-info") {
          return Promise.resolve(
            jsonResponse(200, {
              ...SERVER_INFO_BASE,
              previewsEnabled: false,
              previewBaseHost: "",
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch: ${url}`));
      }),
    );
    useDashboardStore.setState({
      projects: [
        { ...PROJECT, id: 1, name: "mullion" },
        { ...PROJECT, id: 2, name: "other-project" },
      ],
    });

    const user = userEvent.setup();
    render(<BrowserPanel params={{ kind: "external", url: "https://example.com" }} />);
    await screen.findByTitle("Preview");

    const favBtn = screen.getByTitle("Favorites");
    await user.click(favBtn);

    expect(await screen.findByText("Staging")).toBeInTheDocument();
    expect(await screen.findByText("CI")).toBeInTheDocument();
    expect(screen.getByText(/mullion/)).toBeInTheDocument();
    expect(screen.getByText(/other-project/)).toBeInTheDocument();
  });
});
