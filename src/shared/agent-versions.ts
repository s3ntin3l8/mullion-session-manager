// How the CLI versions on a host compare with the latest one (#4883). Shared by
// both workspaces. A version is information only: nothing places or gates on it.

type Versions = Record<string, string> | null | undefined;

/** `a` is an older version than `b` (dotted numeric compare; unparseable → false). */
export function isOlderVersion(a: string, b: string): boolean {
  const parse = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map(Number);
  const pa = parse(a);
  const pb = parse(b);
  if ([...pa, ...pb].some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}

export interface CliUpdate {
  /** The CLI's binary. */
  agent: string;
  version: string;
  latest: string;
  /** False when `latest` is only the newest version seen on any host. */
  published: boolean;
}

/**
 * The CLIs of one host that have a newer version: than the published one, or,
 * where none is known, than the newest on any host in `fleet`. A missing or
 * unparseable version is unknown and never listed.
 */
export function cliUpdates(
  installed: Versions,
  published: Versions,
  fleet: readonly Versions[],
): CliUpdate[] {
  return Object.entries(installed ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([agent, version]) => {
      const known = published?.[agent];
      const latest =
        known ??
        fleet.reduce<string>((newest, host) => {
          const other = host?.[agent];
          return other && isOlderVersion(newest, other) ? other : newest;
        }, version);
      return isOlderVersion(version, latest)
        ? [{ agent, version, latest, published: known !== undefined }]
        : [];
    });
}

export function cliUpdateText({ agent, version, latest, published }: CliUpdate): string {
  return published
    ? `${agent} ${version} — ${latest} is the latest published version`
    : `${agent} ${version} — another host has the newer ${latest}`;
}
