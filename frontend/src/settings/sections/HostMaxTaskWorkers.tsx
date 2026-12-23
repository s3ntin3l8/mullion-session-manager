import { useState } from "react";
import type { Host } from "../../api/index.js";
import { parseMaxTaskWorkers } from "./maxTaskWorkers.js";

// Issue #4016 — the per-host cap on Task Master workers, on top of the global
// one. Empty = no limit; a whole number >= 1 otherwise. Saved on blur/Enter.

export function HostMaxTaskWorkers({
  host,
  onSave,
}: {
  host: Pick<Host, "id" | "name" | "maxConcurrentTasks">;
  onSave: (limit: number | null) => Promise<unknown>;
}) {
  const stored = host.maxConcurrentTasks ?? null;
  const [text, setText] = useState(stored === null ? "" : String(stored));
  const [error, setError] = useState<string | null>(null);
  // A change from elsewhere (another tab, the server's answer) replaces the
  // draft: adjusted during render, the pattern React documents for state that
  // follows a prop.
  const [seen, setSeen] = useState(stored);
  if (seen !== stored) {
    setSeen(stored);
    setText(stored === null ? "" : String(stored));
    setError(null);
  }

  const commit = () => {
    const parsed = parseMaxTaskWorkers(text);
    if (parsed === undefined) {
      setError("Enter a whole number of 1 or more, or leave it empty for no limit.");
      return;
    }
    setError(null);
    if (parsed === stored) return;
    onSave(parsed).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <label
      style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.65625rem" }}
      title="At most this many Task Master workers run on this host at once. It does not add slots: the global limit (Settings → Task Master → Max concurrent claims) still applies. Empty means only the global limit applies."
    >
      <span style={{ color: "var(--dim)" }}>Max task workers</span>
      <input
        type="number"
        min={1}
        step={1}
        inputMode="numeric"
        aria-label={`Max task workers for ${host.name}`}
        aria-invalid={error !== null}
        placeholder="no limit"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        style={{ width: 64 }}
      />
      {error && (
        <span role="alert" style={{ color: "var(--r)" }}>
          {error}
        </span>
      )}
    </label>
  );
}
