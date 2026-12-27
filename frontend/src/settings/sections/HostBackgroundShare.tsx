import { useState } from "react";
import type { Host } from "../../api/index.js";
import {
  backgroundCpuCores,
  borrowCeiling,
  DEFAULT_BACKGROUND_BORROW_PERCENT,
  DEFAULT_BACKGROUND_CPU_PERCENT,
  DEFAULT_BACKGROUND_MEMORY_PERCENT,
  isBackgroundPercent,
  MAX_BACKGROUND_PERCENT,
  MIN_BACKGROUND_PERCENT,
} from "../../../../src/shared/background-pool.js";

// Issue #4205 — the share of a host's cores and memory that all its background
// sessions get together. Empty = the default. Saved on blur/Enter.

type ShareKey = "backgroundCpuPercent" | "backgroundMemoryPercent" | "backgroundCpuBorrowPercent";
type SharePatch = Partial<Record<ShareKey, number | null>>;

const TOOLTIP =
  "All Task Master workers and child sessions on this host share at most this much. " +
  `Your own sessions are not limited. Empty means ${DEFAULT_BACKGROUND_CPU_PERCENT}%.`;

const UNENFORCED_TOOLTIP =
  "Here this value only sets the number of test workers for Task Master workers and child " +
  `sessions. Empty means ${DEFAULT_BACKGROUND_CPU_PERCENT}%.`;

const BORROW_TOOLTIP =
  "While the rest of the host is idle, background sessions may use up to this much. " +
  `Empty means ${DEFAULT_BACKGROUND_BORROW_PERCENT}%.`;

/** Empty is null (the default); undefined means the text is not a valid value. */
function parsePercent(text: string): number | null | undefined {
  if (text.trim() === "") return null;
  const value = Number(text);
  return isBackgroundPercent(value) ? value : undefined;
}

/** A field's text, replaced by a change of the stored value from elsewhere. */
function usePercentDraft(stored: number | null) {
  const [text, setText] = useState(stored === null ? "" : String(stored));
  const [error, setError] = useState<string | null>(null);
  // As in HostMaxTaskWorkers.
  const [seen, setSeen] = useState(stored);
  if (seen !== stored) {
    setSeen(stored);
    setText(stored === null ? "" : String(stored));
    setError(null);
  }
  return { text, setText, error, setError, stored, parsed: parsePercent(text) };
}

function PercentField({
  label,
  hostName,
  draft,
  fallback,
  onSave,
  tooltip = TOOLTIP,
}: {
  label: string;
  hostName: string;
  draft: ReturnType<typeof usePercentDraft>;
  fallback: number;
  onSave: (percent: number | null) => Promise<unknown>;
  tooltip?: string;
}) {
  const { text, setText, error, setError, stored, parsed } = draft;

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
      title={tooltip}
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
    | "name"
    | "platform"
    | "capacity"
    | "backgroundCpuPercent"
    | "backgroundMemoryPercent"
    | "backgroundCpuBorrowPercent"
  >;
  onSave: (patch: SharePatch) => Promise<unknown>;
}) {
  // macOS cannot enforce the limit; a Windows host says whether it does, and
  // limits CPU only.
  const platform = host.platform ?? host.capacity?.platform;
  const windows = platform === "win32";
  const enforced =
    platform !== "darwin" && (!windows || host.capacity?.backgroundCpuLimit === true);
  const cores = host.capacity?.logicalCores;
  const cpuDraft = usePercentDraft(host.backgroundCpuPercent ?? null);
  const borrowDraft = usePercentDraft(host.backgroundCpuBorrowPercent ?? null);
  const memoryDraft = usePercentDraft(host.backgroundMemoryPercent ?? null);
  const noteStyle = { fontSize: "0.65625rem", color: "var(--dim)" };

  const guaranteedField = (
    <PercentField
      label="Guaranteed for tasks"
      hostName={host.name}
      draft={cpuDraft}
      fallback={DEFAULT_BACKGROUND_CPU_PERCENT}
      onSave={(percent) => onSave({ backgroundCpuPercent: percent })}
      tooltip={enforced ? TOOLTIP : UNENFORCED_TOOLTIP}
    />
  );
  if (!enforced) {
    return (
      <>
        {guaranteedField}
        <span style={noteStyle}>Here this value only sets the number of test workers.</span>
      </>
    );
  }

  let counts: string | null = null;
  // An invalid draft has no counts.
  if (cores && cpuDraft.parsed !== undefined && borrowDraft.parsed !== undefined) {
    const low = backgroundCpuCores(cores, cpuDraft.parsed ?? DEFAULT_BACKGROUND_CPU_PERCENT);
    const high = borrowCeiling(cores, low, borrowDraft.parsed ?? DEFAULT_BACKGROUND_BORROW_PERCENT);
    counts =
      `${low} of ${cores} cores guaranteed` +
      (high > low ? `, up to ${high} when the rest is idle.` : ", no borrowing.");
  }

  return (
    <>
      {guaranteedField}
      <PercentField
        label="May borrow up to"
        hostName={host.name}
        draft={borrowDraft}
        fallback={DEFAULT_BACKGROUND_BORROW_PERCENT}
        onSave={(percent) => onSave({ backgroundCpuBorrowPercent: percent })}
        tooltip={BORROW_TOOLTIP}
      />
      <span style={noteStyle}>
        {counts && `${counts} `}The same value in both turns borrowing off.
      </span>
      {!windows && (
        <PercentField
          label="Background memory"
          hostName={host.name}
          draft={memoryDraft}
          fallback={DEFAULT_BACKGROUND_MEMORY_PERCENT}
          onSave={(percent) => onSave({ backgroundMemoryPercent: percent })}
        />
      )}
    </>
  );
}
