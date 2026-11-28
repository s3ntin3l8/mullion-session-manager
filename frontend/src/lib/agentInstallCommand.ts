// Copy-paste snippets for bringing an agent up against this primary:
// the pairing-code install command (Settings -> Hosts -> Add host / Re-pair)
// and the .env change after Rotate token on a host added with "Use my own
// token".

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

/**
 * What a manual-token host (a row created before #3535) changes after a
 * rotate: that agent never registers, the primary sends the row's token as a static
 * bearer, and the agent checks it against MULLION_AGENT_TOKEN. install.sh
 * never rewrites an existing .env, so re-running the installer would not
 * apply the new token.
 */
export function staticEnvUpdateSnippet(token: string): string {
  return `MULLION_AGENT_TOKEN=${token}`;
}
