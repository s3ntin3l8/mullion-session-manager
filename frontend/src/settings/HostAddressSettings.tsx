import { useEffect, useState } from "react";
import { api } from "../api/index.js";
import { GroupHeading, Row, TextInput } from "../ui/primitives.js";
import { ErrorText } from "../ui/ErrorText.js";
import { SettingsForm } from "./SettingsForm.js";
import { parseBareOrigin } from "../../../src/shared/pairing-link.js";
import type { HostAddresses } from "../../../src/shared/api-types/settings.js";

type AddressKey = keyof HostAddresses;

const SOURCE_LABEL = {
  setting: "this setting",
  publicUrl: "Dashboard URL",
  request: "this request",
} as const;

const FIELDS: { key: AddressKey; label: string; desc: string }[] = [
  {
    key: "publicUrl",
    label: "Dashboard URL",
    desc: "Where people open the dashboard, including the link agents show. Agents cache it for up to an hour.",
  },
  {
    key: "agentUrl",
    label: "Agent pairing address",
    desc: "Where new pairing links tell a host to connect, if not the dashboard URL; SSH bridge codes use it only when set here. Paired hosts keep theirs.",
  },
];

function AddressRow({
  field,
  current,
  onSaved,
}: {
  field: (typeof FIELDS)[number];
  current: HostAddresses[AddressKey] | undefined;
  onSaved: () => Promise<void>;
}) {
  // null = untouched, so the input follows what the server has stored.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const stored = current?.source === "setting" ? (current.value ?? "") : "";

  const commit = async () => {
    if (draft === null || saving) return;
    const value = draft.trim();
    if (value === stored) {
      setDraft(null);
      setError(null);
      return;
    }
    if (value !== "" && !parseBareOrigin(value)) {
      setError("Enter an http(s) address like https://mullion.example.com, without a path.");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await api.patchSettings({ hosts: { [field.key]: value } });
      await onSaved();
      setDraft(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not save the address.");
    } finally {
      setSaving(false);
    }
  };

  let placeholder = "";
  if (current) {
    placeholder =
      current.value && current.source
        ? `${current.value} (from ${SOURCE_LABEL[current.source]})`
        : "Not set";
  }

  return (
    <Row label={field.label} desc={field.desc} align="start">
      <div className="settings-form-field-stack">
        <TextInput
          type="url"
          aria-label={field.label}
          aria-invalid={error !== null}
          value={draft ?? stored}
          placeholder={placeholder}
          spellCheck={false}
          // Read-only until the stored value is known (an empty field must
          // mean "unset"), and while saving so newer typing is not discarded.
          readOnly={!current || saving}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === "Enter") void commit();
          }}
        />
        {stored !== "" && (
          <div className="settings-row-desc">Set here. Clear the field to remove it.</div>
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </Row>
  );
}

// Settings -> Hosts: the two operator-set addresses. Saved straight through the
// API (not the store's debounced updateSettings, which only shows a toast) so a
// refused value is shown next to its field.
export function HostAddressSettings() {
  const [addresses, setAddresses] = useState<HostAddresses | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const load = () =>
    api.getHostAddresses().then(
      (next) => {
        setAddresses(next);
        setLoadFailed(false);
      },
      () => {
        setAddresses(null);
        setLoadFailed(true);
      },
    );
  useEffect(() => {
    void load();
  }, []);

  return (
    <SettingsForm>
      <GroupHeading title="Addresses" />
      {loadFailed && (
        <ErrorText>Could not load the current addresses. Reopen this page to retry.</ErrorText>
      )}
      {FIELDS.map((field) => (
        <AddressRow key={field.key} field={field} current={addresses?.[field.key]} onSaved={load} />
      ))}
    </SettingsForm>
  );
}
