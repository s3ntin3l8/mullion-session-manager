import type { Host } from "../../api/index.js";

// Issue #4487 — killed sessions the host has not stopped yet.
export function HostStillRunning({ host }: { host: Host | undefined }) {
  const count = host?.stillRunningSessions ?? 0;
  if (count === 0) return null;
  return (
    <>
      {" · "}
      <span
        style={{ color: "var(--y)" }}
        title="These sessions were ended, but this host has not stopped them yet. Mullion keeps retrying."
      >
        {count} stopped session{count === 1 ? "" : "s"} still running
      </span>
    </>
  );
}
