import { describe, it, expect } from "vitest";
import { pairingInstallCommand, pairingInstallCommandWindows } from "./agentInstallCommand.js";

const code = "b".repeat(64);

describe("pairingInstallCommand", () => {
  it("passes the code on stdin and quotes the primary URL", () => {
    const cmd = pairingInstallCommand("https://it's.example", code, false);
    expect(cmd).toContain("MULLION_AGENT_PRIMARY_URL='https://it'\\''s.example'");
    expect(cmd.endsWith(`<<'MULLION_PAIRING_CODE'\n${code}\nMULLION_PAIRING_CODE`)).toBe(true);
    expect(cmd).not.toContain("MULLION_AGENT_PAIRING_FORCE=1");
    expect(pairingInstallCommand("https://p", code, true)).toContain(
      "MULLION_AGENT_PAIRING_FORCE=1",
    );
  });
});

describe("pairingInstallCommandWindows (issue #2257)", () => {
  it("saves the script and pipes the code into a child powershell's stdin", () => {
    const cmd = pairingInstallCommandWindows("https://primary.test", code, false);
    const [download, pipe, args] = cmd.split("\n");
    expect(download).toBe(
      "irm https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download/mullion-install.ps1 -OutFile mullion-install.ps1",
    );
    expect(pipe).toBe(
      `'${code}' | powershell -NoProfile -ExecutionPolicy Bypass -File .\\mullion-install.ps1 \``,
    );
    expect(args).toContain("-PrimaryUrl 'https://primary.test'");
    expect(args).toContain(`-ProjectsRoots ("$HOME/code" -replace '\\\\', '/')`);
    expect(args).toContain("-PairingCodeFromStdin");
    expect(args).not.toContain(code);
    expect(args).not.toContain("-PairingForce");
  });

  it("re-pairs with -PairingForce and escapes quotes PowerShell's way", () => {
    const cmd = pairingInstallCommandWindows("https://it's.example", code, true);
    expect(cmd).toContain("-PrimaryUrl 'https://it''s.example'");
    expect(cmd).toMatch(/-PairingCodeFromStdin -PairingForce$/);
  });
});
