// The form parts every settings page is built from (#5000); the project
// settings can use them too. Rows are primitives' `Row`.
import { useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { clampSetting, settingRange } from "../../../src/shared/settings-rules.js";
import { ErrorText } from "./ErrorText.js";
import { ChevronRightIcon } from "./icons.js";
import { Eyebrow, NumberField, Row, TextInput } from "./primitives.js";

export function SettingsForm({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className="settings-form" data-testid={testId}>
      {children}
    </div>
  );
}

export function SettingsGroup({
  title,
  desc,
  testId,
  children,
}: {
  title: string;
  desc?: ReactNode;
  testId?: string;
  /** None where the group is only its title and description. */
  children?: ReactNode;
}) {
  return (
    <section className="settings-form-group" aria-label={title} data-testid={testId}>
      <Eyebrow title={title} desc={desc} />
      {children}
    </section>
  );
}

export function SettingsHelp({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <>
      {summary}
      <details className="settings-form-help">
        <summary>More details</summary>
        {children}
      </details>
    </>
  );
}

/** A row that opens to show what is rarely used. */
export function SettingsMore({
  label,
  desc,
  lazy = false,
  testId,
  children,
}: {
  label: string;
  desc?: ReactNode;
  /** Mounts the content on first opening only, e.g. where it polls. */
  lazy?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="settings-more"
      data-testid={testId}
      onToggle={(e) => e.currentTarget.open && setOpened(true)}
    >
      <summary>
        <span className="settings-row-text">
          <span className="settings-row-label">{label}</span>
          {desc && <span className="settings-row-desc">{desc}</span>}
        </span>
        <ChevronRightIcon size={14} />
      </summary>
      <div className="settings-more-body">{(!lazy || opened) && children}</div>
    </details>
  );
}

/**
 * A typed value that saves on blur or Enter; the first Escape drops the draft.
 * `parse` answers undefined for an invalid entry. A save that fails keeps what
 * was typed and says why under the label.
 */
export function SettingsText<T extends string | number | null = string>({
  label,
  desc,
  stored,
  parse = (text) => text as T,
  invalid = "That value is not valid.",
  suffix,
  onSave,
  children,
  ...input
}: {
  label: string;
  desc?: ReactNode;
  stored: T;
  parse?: (text: string) => T | undefined;
  invalid?: string;
  suffix?: string;
  onSave: (value: T) => unknown;
  /** Under the field. */
  children?: ReactNode;
} & Pick<ComponentProps<"input">, "type" | "placeholder" | "min" | "max" | "readOnly">) {
  // null = untouched, so the input follows what the server has stored.
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The value being saved: Enter and then Tab must not send it twice. A newer
  // value waits for it, so the last one typed is the one that stays.
  const saving = useRef<T | undefined>(undefined);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const commit = () => {
    if (text === null) return;
    const value = parse(text.trim());
    if (value === undefined) {
      setError(invalid);
      return;
    }
    setError(null);
    if (value === stored && saving.current === undefined) {
      setText(null);
      return;
    }
    if (value === saving.current) return;
    saving.current = value;
    // Keeps what was typed while the save was running.
    const done = () => setText((now) => (now === text ? null : now));
    const failed = (err: unknown) => {
      if (saving.current === value) setError(err instanceof Error ? err.message : String(err));
    };
    const settle = () => {
      if (saving.current === value) saving.current = undefined;
    };
    queue.current = queue.current
      .then(() => onSave(value))
      .then(done, failed)
      .finally(settle);
  };

  const number = input.type === "number";
  const boxed = number || !!suffix;
  const Field = boxed ? "input" : TextInput;
  return (
    <Row label={label} desc={error ? <ErrorText>{error}</ErrorText> : desc}>
      <div className="settings-form-field-stack">
        <div className={boxed ? "settings-numberfield" : undefined}>
          <Field
            {...input}
            className={boxed ? undefined : "ui-input-fill"}
            style={boxed ? { width: number ? 74 : 180 } : undefined}
            inputMode={number ? "numeric" : undefined}
            autoComplete="off"
            spellCheck={false}
            aria-label={label}
            aria-invalid={error !== null}
            value={String(text ?? stored ?? "")}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              // Closing a dialog would blur, and so save, the draft.
              if (e.key === "Escape" && text !== null) {
                e.stopPropagation();
                setText(null);
                setError(null);
              }
            }}
          />
          {suffix && <span className="settings-numberfield-suffix">{suffix}</span>}
        </div>
        {children}
      </div>
    </Row>
  );
}

/**
 * A number setting with the limits of `SETTING_RULES`. It saves when committed,
 * not on every keystroke: a cleared field reads 0, which can mean "no limit".
 */
export function SettingsNumber({
  setting,
  value,
  suffix,
  onCommit,
  ...field
}: {
  setting: Parameters<typeof clampSetting>[0];
  value: number;
  /** A function says the unit of the value being typed. */
  suffix: string | ((value: number) => string);
  onCommit: (value: number) => void;
} & Pick<ComponentProps<typeof NumberField>, "width" | "decimal" | "ariaLabel">) {
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value;
  return (
    <NumberField
      {...field}
      {...settingRange(setting)}
      value={shown}
      suffix={typeof suffix === "string" ? suffix : suffix(shown)}
      onChange={setDraft}
      onCommit={(next) => {
        setDraft(null);
        onCommit(clampSetting(setting, next));
      }}
    />
  );
}
