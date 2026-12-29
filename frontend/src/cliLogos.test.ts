import { describe, it, expect } from "vitest";
import { resolveAgentLogo, resolveLauncherLogo, commandToBinary } from "./cliLogos.js";
import minimaxLogo from "./assets/cli-logos/minimax.svg";
import grokLightLogo from "./assets/cli-logos/grok-light.svg";
import grokDarkLogo from "./assets/cli-logos/grok-dark.svg";
import type { Launcher } from "./api/index.js";

const DARK = "dark" as const;

describe("resolveAgentLogo", () => {
  it("resolves a bare known binary name", () => {
    expect(resolveAgentLogo("claude", DARK)).toBeTruthy();
    expect(resolveAgentLogo("opencode", DARK)).toBeTruthy();
  });

  it("resolves a command string with arguments", () => {
    expect(resolveAgentLogo("claude code", DARK)).toBe(resolveAgentLogo("claude", DARK));
    expect(resolveAgentLogo("opencode --model deepseek", DARK)).toBe(
      resolveAgentLogo("opencode", DARK),
    );
  });

  it("resolves a command string with a full path", () => {
    expect(resolveAgentLogo("/usr/bin/claude", DARK)).toBe(resolveAgentLogo("claude", DARK));
    expect(resolveAgentLogo("/home/user/.local/bin/opencode --flag", DARK)).toBe(
      resolveAgentLogo("opencode", DARK),
    );
  });

  it("resolves the MiniMax logo for mcode", () => {
    expect(resolveAgentLogo("mcode", DARK)).toBe(minimaxLogo);
  });

  it("resolves the Grok logo matching the theme", () => {
    expect(resolveAgentLogo("grok", DARK)).toBe(grokDarkLogo);
    expect(resolveAgentLogo("grok", "light")).toBe(grokLightLogo);
  });

  it("returns null for an unknown binary", () => {
    expect(resolveAgentLogo("custom-tool", DARK)).toBeNull();
  });

  it("returns null for a shell command", () => {
    expect(resolveAgentLogo("bash", DARK)).toBeNull();
    expect(resolveAgentLogo("zsh", DARK)).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(resolveAgentLogo("", DARK)).toBeNull();
  });
});

describe("resolveLauncherLogo", () => {
  function makeLauncher(overrides: Partial<Launcher>): Launcher {
    return {
      id: "agent:claude",
      title: "Claude Code",
      command: "claude",
      kind: "agent",
      ...overrides,
    };
  }

  it("resolves a detected agent launcher by id", () => {
    const launcher = makeLauncher({ id: "agent:claude" });
    expect(resolveLauncherLogo(launcher, DARK)).toBeTruthy();
  });

  it("resolves a detected mcode launcher by id", () => {
    const launcher = makeLauncher({ id: "agent:mcode" });
    expect(resolveLauncherLogo(launcher, DARK)).toBe(resolveAgentLogo("mcode", DARK));
  });

  it("returns null for a shell launcher", () => {
    const launcher = makeLauncher({ id: "shell:bash", kind: "shell" });
    expect(resolveLauncherLogo(launcher, DARK)).toBeNull();
  });

  it("returns null for an npm-script launcher", () => {
    const launcher = makeLauncher({
      id: "npm:test",
      kind: "npm-script",
    });
    expect(resolveLauncherLogo(launcher, DARK)).toBeNull();
  });

  it("uses launcher.icon when present", () => {
    const launcher = makeLauncher({ icon: "claude-ai" });
    expect(resolveLauncherLogo(launcher, DARK)).toBeTruthy();
  });
});

describe("commandToBinary", () => {
  it("extracts bare binary from a simple command", () => {
    expect(commandToBinary("claude code")).toBe("claude");
  });

  it("extracts binary from a full path", () => {
    expect(commandToBinary("/usr/bin/npm run build")).toBe("npm");
  });

  it("extracts binary from a command with flags", () => {
    expect(commandToBinary("opencode --model deepseek -p 'fix'")).toBe("opencode");
  });

  it("falls back to the full string on empty", () => {
    expect(commandToBinary("")).toBe("");
  });

  it("handles single-word command", () => {
    expect(commandToBinary("bash")).toBe("bash");
  });
});
