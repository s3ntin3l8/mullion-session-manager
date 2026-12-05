// The copy-paste command for bringing an agent up against this primary with a
// pairing code (Settings -> Hosts -> Add host / Re-pair).

const RELEASE_BASE =
  "https://github.com/s3ntin3l8/mullion-session-manager/releases/latest/download";

// POSIX single-quoted strings can't contain ', so close, escape, reopen.
function sh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function pairingInstallCommand(primaryUrl: string, code: string, rePair: boolean): string {
  const env = [
    `MULLION_AGENT_PRIMARY_URL=${sh(primaryUrl)}`,
    "MULLION_AGENT_PAIRING_CODE_STDIN=1",
    'MULLION_AGENT_PROJECTS_ROOTS="$HOME/code"',
    ...(rePair ? ["MULLION_AGENT_PAIRING_FORCE=1"] : []),
  ];
  const download = `curl -fsSL -o mullion-install.sh ${RELEASE_BASE}/mullion-install.sh`;
  // The primary generates codes as 64 lowercase hex characters.
  return [
    `${download} &&`,
    `${env.join(" ")} \\
  sh mullion-install.sh --role agent "$HOME/mullion" <<'MULLION_PAIRING_CODE'`,
    code,
    "MULLION_PAIRING_CODE",
  ].join("\n");
}

// PowerShell single-quoted strings escape ' by doubling it.
function ps(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// The Windows counterpart (deploy/windows/mullion-install.ps1). The script
// reads the code from its process's stdin ([Console]::In), which an in-process
// `& ([scriptblock]::Create(...))` call never feeds, so it is saved and run as
// a child powershell.exe with the code piped in: the code is never an argument.
export function pairingInstallCommandWindows(
  primaryUrl: string,
  code: string,
  rePair: boolean,
): string {
  const args = [
    "-PrimaryUrl",
    ps(primaryUrl),
    // The installer wants forward slashes in its projects roots.
    "-ProjectsRoots",
    `("$HOME/code" -replace '\\\\', '/')`,
    "-PairingCodeFromStdin",
    ...(rePair ? ["-PairingForce"] : []),
  ];
  return [
    `irm ${RELEASE_BASE}/mullion-install.ps1 -OutFile mullion-install.ps1`,
    `${ps(code)} | powershell -NoProfile -ExecutionPolicy Bypass -File .\\mullion-install.ps1 \``,
    `  ${args.join(" ")}`,
  ].join("\n");
}
