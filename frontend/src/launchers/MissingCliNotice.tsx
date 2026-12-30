import { useEffect, useRef, useState } from "react";
import { api, LOCAL_HOST_ID, RateLimitedError } from "../api/index.js";
import type { Host } from "../api/index.js";
import { formatRelativeAge } from "../relativeTime.js";
import { useDashboardStore } from "../store/index.js";

// Issue #4885 — "this host has no <cli> CLI": where to go instead, and "Check
// again", which asks the host to look once more and then runs the same launch
// once. Keyed by the caller to the host, CLI and launcher, so a change of
// choice drops a check in flight.
export function MissingCliNotice({
  hostId,
  hostName,
  cli,
  host,
  hint,
  onFound,
}: {
  hostId: string;
  hostName: string;
  cli: string;
  /** The store's row: what the host's CLIs read and when. */
  host?: Host;
  // Which hosts to pick instead; absent when there is nothing to suggest.
  hint?: string;
  onFound: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Installed, but no session can start it (`DetectedAgent.blocked`).
  const blocked = host?.clis?.some((c) => c.command === cli && c.blocked);

  const check = async () => {
    if (checking) return;
    setChecking(true);
    setResult(null);
    try {
      const { clis } = await api.refreshHostAgents(hostId);
      if (!alive.current) return;
      // Unknown is not "still missing": with no list, or a failed probe, the
      // server accepts the launch (summarizeHostClis reports `agents: null`).
      const missing =
        !!clis && !clis.some((c) => c.command === cli && (c.available || c.probeError));
      if (!missing) onFound();
      else if (clis.some((c) => c.command === cli && c.blocked)) {
        setResult(`Checked again: ${hostName} still can't launch ${cli}.`);
      } else setResult(`Checked again: ${hostName} still has no ${cli} CLI.`);
      await useDashboardStore.getState().refreshHosts();
    } catch (err) {
      console.debug("[launch] check again failed", err);
      if (alive.current) {
        setResult(
          err instanceof RateLimitedError
            ? "Too many checks. Try again in a minute."
            : `Could not check: ${err instanceof Error ? err.message : "try again."}`,
        );
      }
    } finally {
      if (alive.current) setChecking(false);
    }
  };

  return (
    <div className="session-launcher-error session-launcher-missing" role="alert">
      <span>
        {hostId === LOCAL_HOST_ID ? "This server" : hostName}{" "}
        {blocked ? `has the ${cli} CLI installed but can't launch it` : `has no ${cli} CLI`}
        {host?.agentsCheckedAt &&
          `, last checked ${formatRelativeAge(Date.parse(host.agentsCheckedAt))}`}
        . {hint}
        {result && <span className="session-launcher-missing-result">{result}</span>}
      </span>
      <button
        type="button"
        className="sb-btn"
        aria-disabled={checking || undefined}
        onClick={check}
      >
        {checking ? "Checking…" : "Check again"}
      </button>
    </div>
  );
}
