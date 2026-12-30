// Reusable Settings-modal control primitives — ported 1:1 from the
// reference design's SettingsBody.dc.html (see the plan's "Design — the
// shell" section for the full spec each of these was built against).
// Every section in Settings.tsx composes these instead of raw
// `<select>`/`<input>` elements.
//
// Moved out of settings/ — most importers are non-Settings components. The
// `settings-*` class-name prefix below is kept as historical: renaming 130
// `.settings-*` rules in styles.css for a file move is pure
// visual-regression risk for zero functional gain.
import { createContext, useContext, useId, useRef, useState } from "react";
import type { ComponentPropsWithRef, MouseEvent, ReactNode } from "react";
import { useCoarsePointer } from "../lib/layoutTier.js";
import { DropdownListbox } from "./DropdownListbox.js";
import type { DropdownAction } from "./DropdownListbox.js";

/**
 * What a control inside a Row needs in order to name itself.
 *
 * `labelId` is the id of the Row's *visible* label element, so a control can
 * point `aria-labelledby` straight at it and the visible text becomes the
 * accessible name — which is also what WCAG 2.5.3 "Label in Name" wants.
 * `name` is set only when the caller overrode the visible text with an
 * explicit `ariaLabel` (the key-chip rows in InputSection, whose visible
 * label is a keyboard shortcut rather than the setting's name); an explicit
 * name then takes precedence over `aria-labelledby`.
 *
 * A `<label for>` was deliberately not used here. The control lives in a
 * sibling subtree (`.settings-row-control`) rather than inside the label
 * element, so `for` could only work by way of a generated id, and not every
 * control is labelable at all — `Segmented` renders a
 * `<div role="radiogroup">`, for which `for` would be invalid HTML.
 * `aria-labelledby` references the same visible text and is valid for every
 * control type.
 *
 * `aria-labelledby` rather than a copied-in `aria-label`: the browser
 * computes the name from what is actually RENDERED, and deriving the text
 * in JS would have to re-implement that render, so it can only ever be an
 * approximation of it. An earlier cut of this did derive the text and
 * hand it down as an `aria-label`, falling back to `aria-labelledby` when
 * the derivation came out empty — so a label whose text comes from a
 * child component's own render was named correctly then too. There is one
 * way of naming a control now, rather than two, and no JS
 * re-implementation of the render to keep in step with it.
 */
type RowLabelContextValue = {
  labelId: string;
  name?: string;
};

const RowLabelContext = createContext<RowLabelContextValue | null>(null);

/**
 * The accessible-name props for a control inside a Row.
 *
 * Returns `aria-label` when there is an explicit name (the control's own
 * `ariaLabel` prop, or the Row's), and `aria-labelledby` pointing at the
 * visible label otherwise. A control that is neither inside a Row nor given
 * an explicit name gets neither — which is exactly the defect this whole
 * mechanism exists to prevent, so the a11y test asserts it does not happen.
 */
function useControlLabel(explicit?: string) {
  const row = useContext(RowLabelContext);
  const name = explicit?.trim() ? explicit : row?.name;
  return {
    "aria-label": name,
    "aria-labelledby": name ? undefined : row?.labelId,
  };
}

export function Row({
  label,
  desc,
  children,
  align = "center",
  ariaLabel,
}: {
  label: ReactNode;
  desc?: ReactNode;
  children: ReactNode;
  // Reference rows whose control sits beside a two-line description
  // (Theme, Terminal font) top-align instead of center-align.
  align?: "center" | "start";
  // Overrides the accessible name derived from the visible label. Needed
  // where the visible label is not the setting's name — e.g. the
  // key-conflict rows in InputSection, whose label is the "Ctrl + R" chip
  // and whose desc ("Reverse search") is what the setting is actually
  // called.
  ariaLabel?: string;
}) {
  const labelId = useId();
  const explicit = ariaLabel?.trim() ? ariaLabel : undefined;
  // The context carries ONLY the explicit override. The visible label is
  // named through `aria-labelledby` pointing at `labelId`, so the name the
  // control gets is the text the browser actually renders — not a copy of
  // it computed here.
  const ctx: RowLabelContextValue = { labelId, name: explicit };
  return (
    <div className={`settings-row${align === "start" ? " align-start" : ""}`}>
      <div className="settings-row-text">
        <div className="settings-row-label" id={labelId}>
          {label}
        </div>
        {desc && <div className="settings-row-desc">{desc}</div>}
      </div>
      <div className="settings-row-control">
        <RowLabelContext.Provider value={ctx}>{children}</RowLabelContext.Provider>
      </div>
    </div>
  );
}

export function GroupHeading({ title, desc }: { title: ReactNode; desc?: ReactNode }) {
  return (
    <div className="settings-group-heading">
      <div className="settings-group-title">{title}</div>
      {desc && <div className="settings-group-desc">{desc}</div>}
    </div>
  );
}

export function Eyebrow({ title, desc }: { title: ReactNode; desc?: ReactNode }) {
  return (
    <div className="settings-eyebrow-block">
      <div className="settings-eyebrow">{title}</div>
      {desc && <div className="settings-eyebrow-desc">{desc}</div>}
    </div>
  );
}

export function Toggle({
  on,
  onChange,
  size = "default",
  testId,
  ariaLabel,
  disabled,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  size?: "default" | "small";
  // Same stable query hook as ListRow's own `testId` (Hermes review, PR
  // #36) — a Toggle's DOM shape is an implementation detail component
  // tests shouldn't couple to via class-name/`.closest()` queries.
  testId?: string;
  // Overrides the name the enclosing Row would otherwise supply. Leave it
  // off for a Row-hosted Toggle: the Row's visible label is then the
  // accessible name, which is what a screen reader needs to tell 30-odd
  // identical toggle buttons apart.
  ariaLabel?: string;
  // SkillsPanel, PR #469, round 4 — surfaces an in-flight toggle so it
  // can't be double-clicked into a racing second write, without needing
  // every caller to duplicate a disabled-state class/style.
  disabled?: boolean;
}) {
  const label = useControlLabel(ariaLabel);
  return (
    <button
      type="button"
      className={`settings-toggle${on ? " on" : ""}${size === "small" ? " small" : ""}`}
      onClick={() => onChange(!on)}
      aria-pressed={on}
      data-testid={testId}
      {...label}
      disabled={disabled}
    >
      <span className="settings-toggle-knob" />
    </button>
  );
}

/**
 * A segmented control, exposed as a radio group.
 *
 * The selection used to be carried by the `.active` CSS class alone, so a
 * screen reader heard a row of identical buttons with no indication of
 * which one was selected. `role="radiogroup"` + `role="radio"` +
 * `aria-checked` fixes that, and the arrow keys / Home / End move the
 * selection — which is the behaviour the radio role implies, so it is
 * implemented rather than half-announced.
 *
 * Only the selected radio is in the tab order (roving tabindex), per the
 * WAI-ARIA radio group pattern: one Tab stop for the whole group, arrows
 * to move within it.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled,
}: {
  options: Array<{ value: T; label: ReactNode }>;
  value: T;
  onChange: (v: T) => void;
  // Overrides the name the enclosing Row would otherwise supply.
  ariaLabel?: string;
  // Locks the whole group (e.g. while an operation that depends on the
  // selection is in flight): every radio is disabled, so nothing looks
  // operable and arrow keys cannot move focus.
  disabled?: boolean;
}) {
  const label = useControlLabel(ariaLabel);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = options.findIndex((o) => o.value === value);
  // If `value` matches no option, fall back to the first one for the tab
  // stop — otherwise every radio would be tabIndex={-1} and the group
  // would be unreachable by keyboard.
  const tabbableIndex = selectedIndex >= 0 ? selectedIndex : 0;
  // Which radio currently has focus. The arrow keys move relative to the
  // FOCUSED radio, not to `value`: this component is controlled, and a
  // parent that batches its state update would otherwise make two quick
  // arrow presses compute from the same stale `value` and jump two steps.
  const focusedRef = useRef(tabbableIndex);

  const select = (index: number) => {
    const opt = options[index];
    if (!opt) return;
    onChange(opt.value);
    // Focusing the new radio also updates focusedRef through its onFocus.
    refs.current[index]?.focus();
  };

  return (
    <div
      className="settings-segmented"
      role="radiogroup"
      {...label}
      onKeyDown={(e) => {
        if (options.length === 0) return;
        const current = focusedRef.current;
        switch (e.key) {
          case "ArrowRight":
          case "ArrowDown":
            e.preventDefault();
            select((current + 1) % options.length);
            break;
          case "ArrowLeft":
          case "ArrowUp":
            e.preventDefault();
            select((current - 1 + options.length) % options.length);
            break;
          case "Home":
            e.preventDefault();
            select(0);
            break;
          case "End":
            e.preventDefault();
            select(options.length - 1);
            break;
          default:
            break;
        }
      }}
    >
      {options.map((opt, i) => (
        <button
          key={opt.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={opt.value === value}
          disabled={disabled}
          tabIndex={i === tabbableIndex ? 0 : -1}
          className={`settings-segmented-btn${opt.value === value ? " active" : ""}`}
          onFocus={() => {
            focusedRef.current = i;
          }}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function Slider({
  min,
  max,
  step = 1,
  value,
  onChange,
  format,
  ariaLabel,
}: {
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (v: number) => void;
  format: (v: number) => string;
  // Overrides the name the enclosing Row would otherwise supply.
  ariaLabel?: string;
}) {
  const label = useControlLabel(ariaLabel);
  return (
    <div className="settings-slider-row">
      <input
        type="range"
        className="settings-slider"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        {...label}
        // The raw number is meaningless without its unit ("12" vs "12 px"),
        // so the formatted text is what gets announced.
        aria-valuetext={format(value)}
      />
      {/* The bubble restates aria-valuetext visually; announcing it twice
          would just be noise. */}
      <span className="settings-slider-bubble" aria-hidden="true">
        {format(value)}
      </span>
    </div>
  );
}

export function NumberField({
  value,
  onChange,
  onCommit,
  suffix,
  width = 74,
  min,
  max,
  ariaLabel,
  decimal = false,
}: {
  value: number;
  onChange: (v: number) => void;
  // Optional: fires on blur/Enter instead of on every keystroke. Additive —
  // callers that omit it keep today's every-keystroke `onChange` behavior
  // unchanged. Lets a caller show live typing feedback via local draft state
  // while deferring the actual commit (e.g. a debounced settings PATCH)
  // until editing finishes, so a transient in-progress value (like a
  // momentarily-cleared field reading 0) never gets persisted.
  onCommit?: (v: number) => void;
  suffix: string;
  width?: number;
  min?: number;
  max?: number;
  // Overrides the name the enclosing Row would otherwise supply.
  ariaLabel?: string;
  // For a field that takes fractions. A browser reports a half-typed "1." as
  // "", which a controlled number would turn into 0 and write back over the
  // text, so the field keeps its own text until blur, and an empty one commits
  // nothing.
  decimal?: boolean;
}) {
  const label = useControlLabel(ariaLabel);
  const [text, setText] = useState<string | null>(null);
  return (
    <div className="settings-numberfield">
      <input
        type="number"
        style={{ width }}
        value={text ?? value}
        step={decimal ? "any" : undefined}
        min={min}
        max={max}
        onChange={(e) => {
          if (decimal) setText(e.target.value);
          if (decimal && e.target.value === "") return;
          const n = Number(e.target.value);
          if (!Number.isNaN(n)) onChange(n);
        }}
        onBlur={(e) => {
          if (decimal) setText(null);
          if (!onCommit || (decimal && e.target.value === "")) return;
          const n = Number(e.target.value);
          if (!Number.isNaN(n)) onCommit(n);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        {...label}
        // The bare number means nothing without its unit, so the unit rides
        // along in the announced value.
        aria-valuetext={`${value}${suffix}`}
      />
      <span className="settings-numberfield-suffix" aria-hidden="true">
        {suffix}
      </span>
    </div>
  );
}

// The value a native select gives the action row (`action` below). Not a
// value any caller uses: picking it runs the action instead of `onChange`.
const DROPDOWN_ACTION_VALUE = "__dropdown-action__";

// #3245: under a fine pointer the open list is the app's own (DropdownListbox,
// the Dock's list); under a coarse pointer it stays a native <select>, so a
// phone or tablet keeps its system picker. The closed field looks the same
// either way: both carry `.ui-dropdown-field`, which the stylesheets target.
export function Dropdown<T extends string>({
  options,
  value,
  onChange,
  small = false,
  ariaLabel,
  title,
  className,
  id,
  disabled,
  action,
}: {
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  value: T;
  onChange: (v: T) => void;
  small?: boolean;
  // Overrides the name the enclosing Row would otherwise supply.
  ariaLabel?: string;
  title?: string;
  // Layout modifier for the wrapper (width, flex) — never colours.
  className?: string;
  // Forwarded to the field, so an external <label htmlFor> can name it.
  id?: string;
  disabled?: boolean;
  // A command row after the options ("Add project…"): set apart in the
  // styled list, the last <option> of a native one. Picking it runs
  // `onSelect` and leaves the value alone.
  action?: DropdownAction;
}) {
  const label = useControlLabel(ariaLabel);
  const coarse = useCoarsePointer();
  return (
    <div className={`settings-dropdown${small ? " small" : ""}${className ? ` ${className}` : ""}`}>
      {coarse ? (
        <select
          id={id}
          className="ui-dropdown-field"
          disabled={disabled}
          value={value}
          onChange={(e) => {
            if (action && e.target.value === DROPDOWN_ACTION_VALUE) action.onSelect();
            else onChange(e.target.value as T);
          }}
          title={title}
          {...label}
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </option>
          ))}
          {action && <option value={DROPDOWN_ACTION_VALUE}>{action.label}</option>}
        </select>
      ) : (
        <DropdownListbox
          options={options}
          value={value}
          onChange={onChange}
          action={action}
          id={id}
          title={title}
          disabled={disabled}
          ariaLabel={label["aria-label"]}
          ariaLabelledBy={label["aria-labelledby"]}
        />
      )}
    </div>
  );
}

type InputProps = Omit<ComponentPropsWithRef<"input">, "size"> & {
  small?: boolean;
};

function inputClass(small: boolean | undefined, extra: string | undefined, base = "ui-input") {
  return [base, small ? "small" : "", extra ?? ""].filter(Boolean).join(" ");
}

// Themed single-line text field. Everything else (type, min, placeholder,
// aria-label, ...) passes through to the native input.
export function TextInput({ small, className, type = "text", ...rest }: InputProps) {
  return <input type={type} className={inputClass(small, className)} {...rest} />;
}

// A text field with type="search" and a themed clear button.
export function SearchInput({ small, className, ...rest }: InputProps) {
  return <input type="search" className={inputClass(small, className)} {...rest} />;
}

export function ListRow({
  icon,
  dot,
  title,
  subtitle,
  trailing,
  footer,
  unavailable = false,
  stacked = false,
  testId,
}: {
  icon?: ReactNode;
  // "warn" is additive (issue #246's degraded-host heartbeat state) — every
  // existing caller only ever passes "on"/"off"/undefined.
  dot?: "on" | "off" | "warn";
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  // Controls on their own full-width line under the row, for what does not fit
  // beside the title (#4205). Takes no space while it renders nothing.
  footer?: ReactNode;
  unavailable?: boolean;
  // Puts the subtitle on its own full-width line under the title (long
  // values like a system-image package path wrap instead of ellipsizing).
  // Additive — every existing caller leaves it off and keeps the one-line
  // side-by-side layout.
  stacked?: boolean;
  // Optional, stable query hook for tests — a row's DOM shape (which wraps
  // its title in an extra <span>, etc.) is an implementation detail
  // component tests shouldn't couple to via `.closest(".settings-list-row")`
  // (Hermes review, PR #36).
  testId?: string;
}) {
  return (
    <div
      className={`settings-list-row${unavailable ? " unavailable" : ""}${stacked ? " stacked" : ""}`}
      data-testid={testId}
    >
      {icon && <span className="settings-list-row-icon">{icon}</span>}
      {dot && <span className={`settings-status-dot ${dot}`} />}
      <span className="settings-list-row-title">{title}</span>
      {subtitle && <span className="settings-list-row-subtitle">{subtitle}</span>}
      {trailing && <span className="settings-list-row-trailing">{trailing}</span>}
      {footer && <div className="settings-list-row-footer">{footer}</div>}
    </div>
  );
}

export function StyledList({ children }: { children: ReactNode }) {
  return <div className="settings-list">{children}</div>;
}

export function SecondaryButton({
  onClick,
  onBlur,
  icon,
  children,
  disabled,
  className,
  type = "button",
  ariaLabel,
}: {
  ariaLabel?: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  onBlur?: () => void;
  icon?: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  type?: "button" | "submit" | "reset";
}) {
  return (
    <button
      type={type}
      className={`settings-secondary-btn${className ? ` ${className}` : ""}`}
      onClick={onClick}
      onBlur={onBlur}
      disabled={disabled}
      aria-label={ariaLabel}
    >
      {icon}
      {children}
    </button>
  );
}

export function AddButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className="settings-add-btn" onClick={onClick}>
      {children}
    </button>
  );
}
