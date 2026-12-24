import { useState } from "react";
import type { Host } from "../../api/index.js";
import {
  backgroundCpuCores,
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
  isBackgroundPercent,
  MAX_BACKGROUND_PERCENT,
  MIN_BACKGROUND_PERCENT,
} from "../../../../src/shared/background-pool.js";

// Issue #4205 — the share of a host's cores and memory that all its background
// sessions get together. Empty = the default. Saved on blur/Enter.

type ShareKey = "backgroundCpuPercent" | "backgroundMemoryPercent";
type SharePatch = Partial<Record<ShareKey, number | null>>;

const TOOLTIP =
  "All Task Master workers and child sessions on this host share at most this much. " +
  `Your own sessions are not limited. Empty means ${DEFAULT_BACKGROUND_CPU_PERCENT}%.`;

/** Empty is null (the default); undefined means the text is not a valid value. */
function parsePercent(text: string): number | null | undefined {
  if (text.trim() === "") return null;
  const value = Number(text);
  return isBackgroundPercent(value) ? value : undefined;
}

function PercentField({
  label,
  hostName,
  stored,
  fallback,
  onSave,
  hint,
}: {
  label: string;
  hostName: string;
  stored: number | null;
  fallback: number;
  onSave: (percent: number | null) => Promise<unknown>;
  hint?: (percent: number) => string;
}) {
  const [text, setText] = useState(stored === null ? "" : String(stored));
  const [error, setError] = useState<string | null>(null);
  // A change from elsewhere replaces the draft (see HostMaxTaskWorkers).
  const [seen, setSeen] = useState(stored);
  if (seen !== stored) {
    setSeen(stored);
    setText(stored === null ? "" : String(stored));
    setError(null);
  }
  const parsed = parsePercent(text);

  const commit = () => {
    // A number input reports "" for text it cannot read, which parses as
    // "use the default" — the same as a cleared field.
    if (parsed === undefined) {
      setError(
        `Enter a whole number from ${MIN_BACKGROUND_PERCENT} to ${MAX_BACKGROUND_PERCENT}, ` +
          `or leave it empty for ${fallback}%.`,
      );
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
      title={TOOLTIP}
    >
      <span style={{ color: "var(--dim)" }}>{label}</span>
      <input
        type="number"
        min={MIN_BACKGROUND_PERCENT}
        max={MAX_BACKGROUND_PERCENT}
        step={1}
        inputMode="numeric"
        aria-label={`${label} for ${hostName}`}
        aria-invalid={error !== null}
        placeholder={String(fallback)}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        style={{ width: 48 }}
      />
      <span style={{ color: "var(--dim)" }}>%</span>
      {hint && parsed !== undefined && (
        <span style={{ color: "var(--dim)", marginLeft: 4 }}>{hint(parsed ?? fallback)}</span>
      )}
      {error && (
        <span role="alert" style={{ color: "var(--r)" }}>
          {error}
        </span>
      )}
    </label>
  );
}

export function HostBackgroundShare({
  host,
  onSave,
}: {
  host: Pick<
    Host,
    "name" | "platform" | "capacity" | "backgroundCpuPercent" | "backgroundMemoryPercent"
  >;
  onSave: (patch: SharePatch) => Promise<unknown>;
}) {
  // macOS and Windows cannot enforce the limit.
  const platform = host.platform ?? host.capacity?.platform;
  if (platform === "darwin" || platform === "win32") return null;
  const cores = host.capacity?.logicalCores;

  return (
    <>
      <PercentField
        label="Background CPU"
        hostName={host.name}
        stored={host.backgroundCpuPercent ?? null}
        fallback={DEFAULT_BACKGROUND_CPU_PERCENT}
        onSave={(percent) => onSave({ backgroundCpuPercent: percent })}
        hint={
          cores ? (percent) => `${backgroundCpuCores(cores, percent)} of ${cores} cores` : undefined
        }
      />
      <PercentField
        label="Background memory"
        hostName={host.name}
        stored={host.backgroundMemoryPercent ?? null}
        fallback={DEFAULT_BACKGROUND_MEMORY_PERCENT}
        onSave={(percent) => onSave({ backgroundMemoryPercent: percent })}
      />
    </>
  );
}
