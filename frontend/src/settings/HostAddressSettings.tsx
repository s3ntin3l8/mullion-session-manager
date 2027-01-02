import { useEffect, useState } from "react";
import { api } from "../api/index.js";
import { ErrorText } from "../ui/ErrorText.js";
import { SettingsGroup, SettingsText } from "../ui/settingsForm.js";
import { AutomationTokensSection } from "./sections/AutomationTokensSection.js";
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
  const stored = current?.source === "setting" ? (current.value ?? "") : "";
  let placeholder = "";
  if (current) {
    placeholder =
      current.value && current.source
        ? `${current.value} (from ${SOURCE_LABEL[current.source]})`
        : "Not set";
  }
  return (
    <SettingsText
      label={field.label}
      desc={field.desc}
      type="url"
      stored={stored}
      placeholder={placeholder}
      // Read-only until the stored value is known: an empty field means "unset".
      readOnly={!current}
      parse={(text) => (text === "" || parseBareOrigin(text) ? text : undefined)}
      invalid="Enter an http(s) address like https://mullion.example.com, without a path."
      onSave={async (value) => {
        await api.patchSettings({ hosts: { [field.key]: value } });
        await onSaved();
      }}
    >
      {stored !== "" && (
        <div className="settings-row-desc">Set here. Clear the field to remove it.</div>
      )}
    </SettingsText>
  );
}

// Settings -> Server: the two operator-set addresses. Saved straight through the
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
    <SettingsGroup title="Access">
      {loadFailed && (
        <ErrorText>Could not load the current addresses. Reopen this page to retry.</ErrorText>
      )}
      {FIELDS.map((field) => (
        <AddressRow key={field.key} field={field} current={addresses?.[field.key]} onSaved={load} />
      ))}
      <AutomationTokensSection />
    </SettingsGroup>
  );
}
