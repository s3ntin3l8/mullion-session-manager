// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, ApiError, DEFAULT_SETTINGS } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { __discardPendingSettingsPatchForTests } from "../../store/slices/ui.js";
import { McpServersSection } from "./McpServersSection.js";

function setServers(mcpServers: typeof DEFAULT_SETTINGS.mcpServers) {
  useDashboardStore.setState({
    settings: { ...DEFAULT_SETTINGS, mcpServers },
    settingsLoaded: true,
  });
}

describe("McpServersSection", () => {
  beforeEach(() => {
    setServers({});
  });

  afterEach(() => {
    __discardPendingSettingsPatchForTests();
    vi.restoreAllMocks();
  });

  it("shows guidance copy and empty state", () => {
    render(<McpServersSection />);
    expect(screen.getByText(/run on the session's host/i)).toBeInTheDocument();
    expect(screen.getByText(/\$\{VAR\}/)).toBeInTheDocument();
    expect(screen.getByText(/newly started sessions/i)).toBeInTheDocument();
    expect(screen.getByText(/No shared MCP servers configured yet/i)).toBeInTheDocument();
  });

  it("adds a command server with args and env", async () => {
    const user = userEvent.setup();
    const patchSpy = vi.spyOn(api, "patchSettings").mockImplementation(async (patch) => ({
      ...DEFAULT_SETTINGS,
      mcpServers: (patch.mcpServers ?? {}) as typeof DEFAULT_SETTINGS.mcpServers,
    }));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    await user.type(screen.getByLabelText("Name"), "docs");
    await user.type(screen.getByLabelText("Command"), "npx");
    await user.type(screen.getByLabelText("Arguments"), "-y\n@example/docs-mcp");
    await user.click(screen.getByRole("button", { name: "Add variable" }));
    await user.type(screen.getByLabelText("Environment variable key 1"), "API_KEY");
    const envVal = screen.getByLabelText("Environment variable value 1");
    await user.click(envVal);
    await user.paste("${DOCS_KEY}");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith({
        mcpServers: {
          docs: {
            enabled: true,
            command: "npx",
            args: ["-y", "@example/docs-mcp"],
            env: { API_KEY: "${DOCS_KEY}" },
          },
        },
      }),
    );
    expect(await screen.findByTestId("mcp-server-row-docs")).toBeInTheDocument();
  });

  it("edits a server to a url transport with headers", async () => {
    const user = userEvent.setup();
    setServers({
      docs: { enabled: true, command: "npx", args: ["-y", "docs"] },
    });
    const patchSpy = vi.spyOn(api, "patchSettings").mockImplementation(async (patch) => ({
      ...DEFAULT_SETTINGS,
      mcpServers: (patch.mcpServers ?? {}) as typeof DEFAULT_SETTINGS.mcpServers,
    }));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("radio", { name: "URL" }));
    await user.type(screen.getByLabelText("URL"), "https://example.com/mcp");
    await user.click(screen.getByRole("button", { name: "Add header" }));
    await user.type(screen.getByLabelText("Header key 1"), "Authorization");
    const headerVal = screen.getByLabelText("Header value 1");
    await user.click(headerVal);
    await user.paste("Bearer ${TOK}");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith({
        mcpServers: {
          docs: {
            enabled: true,
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${TOK}" },
          },
        },
      }),
    );
    expect(screen.getByText("https://example.com/mcp · 1 header")).toBeInTheDocument();
  });

  it("toggles enabled state and deletes with confirmation", async () => {
    const user = userEvent.setup();
    setServers({
      alpha: { enabled: true, command: "alpha-bin" },
    });
    const patchSpy = vi.spyOn(api, "patchSettings").mockImplementation(async (patch) => ({
      ...DEFAULT_SETTINGS,
      mcpServers: (patch.mcpServers ?? {}) as typeof DEFAULT_SETTINGS.mcpServers,
    }));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Enable alpha" }));
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith({
        mcpServers: { alpha: { enabled: false, command: "alpha-bin" } },
      }),
    );

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: /Delete/ }));
    await waitFor(() => expect(patchSpy).toHaveBeenLastCalledWith({ mcpServers: {} }));
    expect(screen.queryByTestId("mcp-server-row-alpha")).not.toBeInTheDocument();
  });

  it("shows server-side validation errors on save", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "patchSettings").mockRejectedValueOnce(
      new ApiError('mcpServers: server "mullion": the name is reserved', 400),
    );

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    await user.type(screen.getByLabelText("Name"), "mullion");
    await user.type(screen.getByLabelText("Command"), "node");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'mcpServers: server "mullion": the name is reserved',
    );
    expect(useDashboardStore.getState().settings.mcpServers).toEqual({});

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows server-side errors when toggling or deleting fails", async () => {
    const user = userEvent.setup();
    setServers({ alpha: { enabled: true, command: "alpha-bin" } });
    vi.spyOn(api, "patchSettings")
      .mockRejectedValueOnce(new ApiError("mcpServers: bad toggle", 400))
      .mockRejectedValueOnce(new ApiError("mcpServers: bad delete", 400));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Enable alpha" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("mcpServers: bad toggle");

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: /Delete/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("mcpServers: bad delete");
    expect(screen.getByTestId("mcp-server-row-alpha")).toBeInTheDocument();
  });

  it("replaces mcpServers as a whole in store updates", () => {
    useDashboardStore.getState().updateSettings({
      mcpServers: {
        alpha: { enabled: true, command: "a" },
        beta: { enabled: false, url: "https://example.com/mcp" },
      },
    });
    expect(Object.keys(useDashboardStore.getState().settings.mcpServers).sort()).toEqual([
      "alpha",
      "beta",
    ]);

    useDashboardStore.getState().updateSettings({
      mcpServers: { alpha: { enabled: true, command: "a" } },
    });
    expect(Object.keys(useDashboardStore.getState().settings.mcpServers)).toEqual(["alpha"]);
  });

  it("toggles enabled inside the form without submitting", async () => {
    const user = userEvent.setup();
    const patchSpy = vi.spyOn(api, "patchSettings").mockImplementation(async (patch) => ({
      ...DEFAULT_SETTINGS,
      mcpServers: (patch.mcpServers ?? {}) as typeof DEFAULT_SETTINGS.mcpServers,
    }));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    await user.type(screen.getByLabelText("Name"), "docs");
    await user.type(screen.getByLabelText("Command"), "npx");
    await user.click(screen.getByRole("button", { name: "Enabled" }));

    expect(patchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Enabled" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith({
        mcpServers: {
          docs: { enabled: false, command: "npx" },
        },
      }),
    );
  });

  it("refuses to overwrite an existing server on add or rename", async () => {
    const user = userEvent.setup();
    setServers({
      docs: { enabled: true, command: "docs-bin" },
      search: { enabled: true, url: "https://example.com/mcp" },
    });
    const patchSpy = vi.spyOn(api, "patchSettings");

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    await user.type(screen.getByLabelText("Name"), "docs");
    await user.type(screen.getByLabelText("Command"), "other");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'An MCP server named "docs" already exists.',
    );
    expect(patchSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await user.click(editButtons[0]);
    const nameInput = screen.getByLabelText("Name");
    await user.clear(nameInput);
    await user.type(nameInput, "search");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'An MCP server named "search" already exists.',
    );
    expect(patchSpy).not.toHaveBeenCalled();
  });

  it("preserves __proto__ as an own key so backend validation rejects it", async () => {
    const user = userEvent.setup();
    const patchSpy = vi
      .spyOn(api, "patchSettings")
      .mockRejectedValueOnce(new ApiError('mcpServers: server "__proto__": invalid name', 400));

    render(<McpServersSection />);
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    await user.type(screen.getByLabelText("Name"), "__proto__");
    await user.type(screen.getByLabelText("Command"), "node");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'mcpServers: server "__proto__": invalid name',
    );
    const sent = patchSpy.mock.calls[0]?.[0]?.mcpServers as Record<string, unknown>;
    expect(Object.hasOwn(sent, "__proto__")).toBe(true);
    expect(JSON.stringify(sent)).toBe('{"__proto__":{"enabled":true,"command":"node"}}');
  });
});
