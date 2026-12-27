// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { Settings } from "../../Settings.js";
import type { SkillInfo } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { useDashboardStore } from "../../store/index.js";

function mockFetch(list: () => Response | Promise<Response>) {
  return vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/skills" && method === "GET") {
      return Promise.resolve(list());
    }
    return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
  });
}

// The sections are offered only once the settings are loaded (#4424).
beforeEach(() => useDashboardStore.setState({ settingsLoaded: true }));

describe("Settings -> Skills", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a loading state before the list resolves", () => {
    vi.stubGlobal(
      "fetch",
      mockFetch(() => new Promise(() => {})),
    );
    render(<Settings onClose={vi.fn()} initialSection="skills" />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("shows an empty-state note when no global/builtin skills exist", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch(() => jsonResponse(200, [])),
    );
    render(<Settings onClose={vi.fn()} initialSection="skills" />);
    expect(
      await screen.findByText(/No global skills, subagents, or slash commands found/),
    ).toBeInTheDocument();
  });

  it("lists discovered global/builtin skills", async () => {
    const skill: SkillInfo = {
      name: "skill-installer",
      description: "Install curated skills",
      sourceDir: "/home/x/.codex/skills/.system/skill-installer",
      scope: "global",
      kind: "skill",
      agents: ["codex"],
      enabledByAgent: { codex: true },
    };
    vi.stubGlobal(
      "fetch",
      mockFetch(() => jsonResponse(200, [skill])),
    );
    render(<Settings onClose={vi.fn()} initialSection="skills" />);
    expect(await screen.findByText("skill-installer")).toBeInTheDocument();
    expect(screen.getByText(/Install curated skills/)).toBeInTheDocument();
  });

  it("shows a load-error state distinct from empty, on a network failure", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch(() => Promise.reject(new Error("network error"))),
    );
    render(<Settings onClose={vi.fn()} initialSection="skills" />);
    expect(await screen.findByText("Couldn't load skills.")).toBeInTheDocument();
  });
});
