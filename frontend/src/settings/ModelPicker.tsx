import { useState } from "react";
import type { ReactNode } from "react";
import { Dropdown, Row, TextInput } from "../ui/primitives.js";
import { ErrorText } from "../ui/ErrorText.js";
import { CLI_MODEL_RE } from "../../../src/shared/model-tiers.js";

export interface ModelOption {
  value: string;
  label?: string;
  /** Which hosts offer it, when not all do. */
  note?: string;
}

const CUSTOM = "__custom__";

// The select + Custom… escape hatch, with no label/description layout of its
// own — issue #1424 pulled this out of ModelPicker (below) so the same
// control fits both a Settings `Row` and the command palette's compact
// options strip. All the behavior (custom-mode detection, draft resync,
// client-side validation) lives here; ModelPicker is now just this wrapped
// in a Row.
export function ModelSelect({
  ariaLabel,
  value,
  options,
  defaultLabel,
  allowCustom,
  onChange,
  small = false,
  stretch = false,
}: {
  ariaLabel: string;
  value: string | null;
  options: ModelOption[];
  defaultLabel: string;
  allowCustom: boolean;
  onChange: (value: string | null) => void;
  // The command palette's options strip is far narrower than a Settings Row —
  // maps to Dropdown's own `small` class.
  small?: boolean;
  // Fills its container instead of shrinking to the longest option.
  stretch?: boolean;
}) {
  const inList = value === null || options.some((o) => o.value === value);
  // `customOpen` is only the user's explicit choice of Custom…. A stored value
  // the list doesn't know (a full model ID, a model newer than the catalog)
  // shows in custom mode via `!inList` instead, derived on every render, so a
  // catalog that finishes loading after mount flips it back to the select.
  const [customOpen, setCustomOpen] = useState(false);
  const [draft, setDraft] = useState(inList ? "" : (value ?? ""));
  const [error, setError] = useState<string | null>(null);

  // Keep the field in step with the stored value when it changes underneath
  // us (settings finishing their load, another tab). Typing doesn't touch
  // `value` until a commit, so this never fights the user's edit. Done during
  // render (React's "adjust state on prop change" pattern), not in an effect.
  const [syncedValue, setSyncedValue] = useState(value);
  if (syncedValue !== value) {
    setSyncedValue(value);
    setDraft(value ?? "");
    setError(null);
  }

  const customMode = allowCustom && (customOpen || !inList);
  const selectValue = customMode ? CUSTOM : (value ?? "");
  const selected = options.find((o) => o.value === value);
  // A stretched closed select clips a long id. The title is the full label.
  const titleText = stretch
    ? customMode
      ? draft.trim() || "Custom…"
      : (selected?.label ?? value ?? defaultLabel)
    : undefined;

  // Only a real list entry or the default may be stored from the select; the
  // custom entry just reveals the text field.
  const handleSelect = (v: string) => {
    setError(null);
    if (v === CUSTOM) {
      // Seed from the stored value so opening Custom… and leaving the field
      // again is a no-op rather than a silent reset to the CLI default.
      setDraft(value ?? "");
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    onChange(v === "" ? null : v);
  };

  // Commit on blur/Enter rather than per keystroke: updateSettings debounces
  // its PATCH, but a half-typed ID would still be saved once the debounce fires.
  const commit = () => {
    const next = draft.trim();
    // Blur fires whenever focus leaves the field, edited or not.
    if (next === (value ?? "")) {
      setError(null);
      return;
    }
    if (next === "") {
      setError(null);
      onChange(null);
      return;
    }
    if (!CLI_MODEL_RE.test(next)) {
      setError("Use letters, digits and . _ : / @ [ ] - only, starting with a letter or digit.");
      return;
    }
    setError(null);
    onChange(next);
  };

  return (
    <div
      className="model-select"
      title={titleText}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        // A Settings Row right-aligns its control column against the label;
        // the palette's compact strip is left-aligned instead, with its own
        // "Model" caption above (CommandPalette.tsx). A stretched
        // select and its custom field share the full width.
        alignItems: stretch ? "stretch" : small ? "flex-start" : "flex-end",
        width: stretch ? "100%" : undefined,
        minWidth: stretch ? 0 : undefined,
      }}
    >
      <Dropdown
        small={small}
        ariaLabel={ariaLabel}
        value={selectValue}
        onChange={handleSelect}
        options={[
          { value: "", label: defaultLabel },
          // The chosen one's note shows under the field, where it is not clipped.
          ...options.map((o) => ({
            value: o.value,
            label: (o.label ?? o.value) + (o.note && o.value !== value ? ` · ${o.note}` : ""),
          })),
          ...(allowCustom ? [{ value: CUSTOM, label: "Custom…" }] : []),
        ]}
      />
      {customMode && (
        <TextInput
          className="ui-input-fill"
          aria-label={`${ariaLabel} (custom model ID)`}
          value={draft}
          placeholder="model ID"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
        />
      )}
      {!customMode && selected?.note && <span className="model-select-note">{selected.note}</span>}
      {error && <ErrorText style={{ paddingLeft: 6 }}>{error}</ErrorText>}
    </div>
  );
}

export function ModelPicker({
  label,
  ariaLabel = label,
  desc,
  value,
  options,
  defaultLabel,
  allowCustom,
  onChange,
  warning,
}: {
  label: string;
  // The visible label repeats across CLIs ("Default model"), so callers pass a
  // distinct accessible name for the select.
  ariaLabel?: string;
  desc?: string;
  value: string | null;
  options: ModelOption[];
  defaultLabel: string;
  allowCustom: boolean;
  onChange: (value: string | null) => void;
  // An advisory note rendered under the row's own description — used by
  // Settings → Agents to say something the dropdown itself cannot: that the
  // reviewer role resolves to the same model as the implementer role, so the
  // reviewer offers no second opinion. It lives in the DESCRIPTION column,
  // not under the control: `.settings-row-control` is `flex-shrink: 0`, so a
  // note there would widen the control column and squeeze the description
  // beside it.
  //
  // Rendered inside an ALWAYS-MOUNTED live region (see below), not
  // conditionally: `role="status"` only reliably announces a change to a
  // region that already existed. A region inserted together with its
  // content is missed by most screen readers — and the note appears exactly
  // when the user changes the dropdown, which is the case this is for.
  warning?: ReactNode;
}) {
  return (
    <Row
      label={label}
      desc={
        <>
          {desc}
          {/* Always mounted so the warning's arrival is announced. Empty and
              inert when there is nothing to say.

              A div, not a span: the live region wraps a block-level note,
              and a span (phrasing content) may not contain one. */}
          <div role="status">{warning}</div>
        </>
      }
    >
      <ModelSelect
        ariaLabel={ariaLabel}
        value={value}
        options={options}
        defaultLabel={defaultLabel}
        allowCustom={allowCustom}
        onChange={onChange}
      />
    </Row>
  );
}
