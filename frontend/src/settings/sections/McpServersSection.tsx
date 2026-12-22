import { useState } from "react";
import type { FormEvent } from "react";
import type { McpServerEntry } from "../../../../src/shared/types.js";
import { api } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { ConfirmButton } from "../../ui/ConfirmButton.js";
import { ErrorText } from "../../ui/ErrorText.js";
import {
  AddButton,
  ListRow,
  Row,
  SecondaryButton,
  Segmented,
  StyledList,
  TextInput,
  Toggle,
} from "../../ui/primitives.js";
import { SettingsForm, SettingsGroup } from "../SettingsForm.js";

type ServerKind = "command" | "url";

interface KeyValuePair {
  id: number;
  key: string;
  value: string;
}

interface ServerDraft {
  name: string;
  kind: ServerKind;
  enabled: boolean;
  command: string;
  argsText: string;
  envPairs: KeyValuePair[];
  url: string;
  headerPairs: KeyValuePair[];
}

let nextPairId = 1;

function toPairs(record: Record<string, string> | undefined): KeyValuePair[] {
  return Object.entries(record ?? {}).map(([key, value]) => ({
    id: nextPairId++,
    key,
    value,
  }));
}

function emptyDraft(): ServerDraft {
  return {
    name: "",
    kind: "command",
    enabled: true,
    command: "",
    argsText: "",
    envPairs: [],
    url: "",
    headerPairs: [],
  };
}

function draftFromEntry(name: string, entry: McpServerEntry): ServerDraft {
  if ("command" in entry) {
    return {
      name,
      kind: "command",
      enabled: entry.enabled,
      command: entry.command,
      argsText: (entry.args ?? []).join("\n"),
      envPairs: toPairs(entry.env),
      url: "",
      headerPairs: [],
    };
  }
  return {
    name,
    kind: "url",
    enabled: entry.enabled,
    command: "",
    argsText: "",
    envPairs: [],
    url: entry.url,
    headerPairs: toPairs(entry.headers),
  };
}

function pairsToRecord(pairs: KeyValuePair[]): Record<string, string> | undefined {
  const active = pairs.filter((p) => p.key.trim() !== "" || p.value !== "");
  if (active.length === 0) return undefined;
  return Object.fromEntries(active.map((p) => [p.key.trim(), p.value]));
}

function buildEntry(draft: ServerDraft): McpServerEntry {
  if (draft.kind === "command") {
    const args = draft.argsText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const env = pairsToRecord(draft.envPairs);
    return {
      enabled: draft.enabled,
      command: draft.command.trim(),
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
    };
  }
  const headers = pairsToRecord(draft.headerPairs);
  return {
    enabled: draft.enabled,
    url: draft.url.trim(),
    ...(headers ? { headers } : {}),
  };
}

function summarizeEntry(entry: McpServerEntry): string {
  const parts: string[] = [];
  if ("command" in entry) {
    const cmd = [entry.command, ...(entry.args ?? [])].join(" ");
    parts.push(cmd);
    const envCount = Object.keys(entry.env ?? {}).length;
    if (envCount > 0) parts.push(`${envCount} env`);
  } else {
    parts.push(entry.url);
    const headerCount = Object.keys(entry.headers ?? {}).length;
    if (headerCount > 0) parts.push(`${headerCount} ${headerCount === 1 ? "header" : "headers"}`);
  }
  if (!entry.enabled) parts.push("disabled");
  return parts.join(" · ");
}

function KeyValueEditor({
  label,
  addLabel,
  keyPlaceholder,
  valuePlaceholder,
  pairs,
  onChange,
  disabled,
}: {
  label: string;
  addLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  pairs: KeyValuePair[];
  onChange: (next: KeyValuePair[]) => void;
  disabled: boolean;
}) {
  return (
    <div className="settings-form-field-stack">
      {pairs.length > 0 && (
        <div className="settings-mcp-kv-list">
          {pairs.map((pair, idx) => (
            <div key={pair.id} className="settings-mcp-kv-row">
              <TextInput
                small
                aria-label={`${label} key ${idx + 1}`}
                placeholder={keyPlaceholder}
                autoComplete="off"
                spellCheck={false}
                value={pair.key}
                disabled={disabled}
                onChange={(e) => {
                  const next = pairs.map((p) =>
                    p.id === pair.id ? { ...p, key: e.target.value } : p,
                  );
                  onChange(next);
                }}
              />
              <TextInput
                small
                aria-label={`${label} value ${idx + 1}`}
                placeholder={valuePlaceholder}
                autoComplete="off"
                spellCheck={false}
                value={pair.value}
                disabled={disabled}
                onChange={(e) => {
                  const next = pairs.map((p) =>
                    p.id === pair.id ? { ...p, value: e.target.value } : p,
                  );
                  onChange(next);
                }}
              />
              <SecondaryButton
                disabled={disabled}
                onClick={() => onChange(pairs.filter((p) => p.id !== pair.id))}
              >
                Remove
              </SecondaryButton>
            </div>
          ))}
        </div>
      )}
      <SecondaryButton
        disabled={disabled}
        onClick={() => onChange([...pairs, { id: nextPairId++, key: "", value: "" }])}
      >
        {addLabel}
      </SecondaryButton>
    </div>
  );
}

export function McpServersSection() {
  const servers = useDashboardStore((s) => s.settings.mcpServers ?? {});
  const names = Object.keys(servers).sort();

  const [editing, setEditing] = useState<{
    originalName: string | null;
    draft: ServerDraft;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const persist = async (next: Record<string, McpServerEntry>): Promise<boolean> => {
    const saved = await api.patchSettings({ mcpServers: next });
    useDashboardStore.setState((s) => ({
      settings: { ...s.settings, mcpServers: saved.mcpServers ?? {} },
    }));
    return true;
  };

  const openAdd = () => {
    setListError(null);
    setFormError(null);
    setEditing({ originalName: null, draft: emptyDraft() });
  };

  const openEdit = (name: string) => {
    const entry = servers[name];
    if (!entry) return;
    setListError(null);
    setFormError(null);
    setEditing({ originalName: name, draft: draftFromEntry(name, entry) });
  };

  const handleToggle = async (name: string, enabled: boolean) => {
    const entry = servers[name];
    if (!entry || saving) return;
    setListError(null);
    setSaving(true);
    try {
      await persist({ ...servers, [name]: { ...entry, enabled } });
    } catch (err: unknown) {
      setListError(err instanceof Error ? err.message : "Could not update MCP server.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (saving) return;
    setListError(null);
    setSaving(true);
    const next = { ...servers };
    delete next[name];
    try {
      await persist(next);
      if (editing?.originalName === name) setEditing(null);
    } catch (err: unknown) {
      setListError(err instanceof Error ? err.message : "Could not delete MCP server.");
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing || saving) return;
    const trimmedName = editing.draft.name.trim();
    if (trimmedName !== editing.originalName && Object.hasOwn(servers, trimmedName)) {
      setFormError(`An MCP server named "${trimmedName}" already exists.`);
      return;
    }
    const entries: Array<[string, McpServerEntry]> = Object.entries(servers).filter(
      ([name]) => name !== editing.originalName,
    );
    entries.push([trimmedName, buildEntry(editing.draft)]);
    const next = Object.fromEntries(entries);

    setFormError(null);
    setSaving(true);
    try {
      await persist(next);
      setEditing(null);
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Could not save MCP server.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="mcp-servers-section">
      <SettingsForm>
        <SettingsGroup
          title="Shared MCP servers"
          desc={
            "Extra MCP servers added beside Mullion's own server for Claude Code and Codex. " +
            "Changes apply to newly started sessions."
          }
        >
          <p className="settings-mcp-note">
            Local server commands run on the session's host (the remote agent host for remote-hosted
            sessions, not the primary). In environment variables and HTTP headers, prefer{" "}
            <code>{"${VAR}"}</code> references—resolved from the session host's environment—over
            literal secrets. The name <code>mullion</code> is reserved.
          </p>

          {names.length === 0 ? (
            <div className="settings-mcp-empty">No shared MCP servers configured yet.</div>
          ) : (
            <StyledList>
              {names.map((name) => {
                const entry = servers[name];
                return (
                  <ListRow
                    key={name}
                    testId={`mcp-server-row-${name}`}
                    dot={entry.enabled ? "on" : "off"}
                    title={<span className="settings-mcp-name">{name}</span>}
                    subtitle={summarizeEntry(entry)}
                    trailing={
                      <div className="settings-mcp-actions">
                        <Toggle
                          size="small"
                          on={entry.enabled}
                          disabled={saving}
                          ariaLabel={`Enable ${name}`}
                          onChange={(enabled) => void handleToggle(name, enabled)}
                        />
                        <SecondaryButton disabled={saving} onClick={() => openEdit(name)}>
                          Edit
                        </SecondaryButton>
                        <ConfirmButton
                          variant="danger"
                          title={`Delete MCP server "${name}"`}
                          armedLabel="Delete"
                          disabled={saving}
                          onConfirm={() => void handleDelete(name)}
                        >
                          Delete
                        </ConfirmButton>
                      </div>
                    }
                  />
                );
              })}
            </StyledList>
          )}

          {listError && <ErrorText style={{ marginTop: 8 }}>{listError}</ErrorText>}

          {!editing && (
            <div style={{ marginTop: 12 }}>
              <AddButton onClick={openAdd}>Add MCP server</AddButton>
            </div>
          )}
        </SettingsGroup>

        {editing && (
          <SettingsGroup
            title={editing.originalName ? `Edit "${editing.originalName}"` : "Add MCP server"}
          >
            <form onSubmit={(e) => void handleSubmit(e)}>
              <Row
                label="Name"
                desc="Lowercase letters, digits, hyphens, or underscores (1–64 characters)."
                align="start"
              >
                <TextInput
                  aria-label="Name"
                  className="ui-input-fill"
                  placeholder="docs"
                  autoComplete="off"
                  spellCheck={false}
                  value={editing.draft.name}
                  disabled={saving}
                  onChange={(e) =>
                    setEditing({ ...editing, draft: { ...editing.draft, name: e.target.value } })
                  }
                />
              </Row>

              <Row label="Transport" desc="Run a local command or connect to an HTTP(S) URL.">
                <Segmented<ServerKind>
                  options={[
                    { value: "command", label: "Command" },
                    { value: "url", label: "URL" },
                  ]}
                  value={editing.draft.kind}
                  disabled={saving}
                  onChange={(kind) => setEditing({ ...editing, draft: { ...editing.draft, kind } })}
                />
              </Row>

              <Row
                label="Enabled"
                desc="Disabled servers stay saved but are not passed to new sessions."
              >
                <Toggle
                  on={editing.draft.enabled}
                  disabled={saving}
                  onChange={(enabled) =>
                    setEditing({ ...editing, draft: { ...editing.draft, enabled } })
                  }
                />
              </Row>

              {editing.draft.kind === "command" ? (
                <>
                  <Row
                    label="Command"
                    desc="Executable to run on the session's host."
                    align="start"
                  >
                    <TextInput
                      aria-label="Command"
                      className="ui-input-fill"
                      placeholder="npx"
                      autoComplete="off"
                      spellCheck={false}
                      value={editing.draft.command}
                      disabled={saving}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          draft: { ...editing.draft, command: e.target.value },
                        })
                      }
                    />
                  </Row>

                  <Row
                    label="Arguments"
                    desc="Optional command arguments, one per line."
                    align="start"
                  >
                    <textarea
                      className="settings-mcp-textarea"
                      aria-label="Arguments"
                      placeholder={"-y\n@example/docs-mcp"}
                      spellCheck={false}
                      value={editing.draft.argsText}
                      disabled={saving}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          draft: { ...editing.draft, argsText: e.target.value },
                        })
                      }
                    />
                  </Row>

                  <Row
                    label="Environment variables"
                    desc={
                      <>
                        Prefer <code>{"${VAR}"}</code> references over literal secrets.
                      </>
                    }
                    align="start"
                  >
                    <KeyValueEditor
                      label="Environment variable"
                      addLabel="Add variable"
                      keyPlaceholder="API_KEY"
                      valuePlaceholder="${API_KEY}"
                      pairs={editing.draft.envPairs}
                      disabled={saving}
                      onChange={(envPairs) =>
                        setEditing({ ...editing, draft: { ...editing.draft, envPairs } })
                      }
                    />
                  </Row>
                </>
              ) : (
                <>
                  <Row label="URL" desc="Streamable HTTP endpoint (http or https)." align="start">
                    <TextInput
                      type="url"
                      aria-label="URL"
                      className="ui-input-fill"
                      placeholder="https://example.com/mcp"
                      autoComplete="off"
                      spellCheck={false}
                      value={editing.draft.url}
                      disabled={saving}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          draft: { ...editing.draft, url: e.target.value },
                        })
                      }
                    />
                  </Row>

                  <Row
                    label="Headers"
                    desc={
                      <>
                        Prefer <code>{"${VAR}"}</code> references over literal secrets.
                      </>
                    }
                    align="start"
                  >
                    <KeyValueEditor
                      label="Header"
                      addLabel="Add header"
                      keyPlaceholder="Authorization"
                      valuePlaceholder="Bearer ${API_TOKEN}"
                      pairs={editing.draft.headerPairs}
                      disabled={saving}
                      onChange={(headerPairs) =>
                        setEditing({ ...editing, draft: { ...editing.draft, headerPairs } })
                      }
                    />
                  </Row>
                </>
              )}

              {formError && <ErrorText style={{ marginTop: 8 }}>{formError}</ErrorText>}

              <div className="settings-mcp-form-actions">
                <button type="submit" className="settings-secondary-btn" disabled={saving}>
                  {saving ? "Saving…" : "Save"}
                </button>
                <SecondaryButton
                  disabled={saving}
                  onClick={() => {
                    setEditing(null);
                    setFormError(null);
                  }}
                >
                  Cancel
                </SecondaryButton>
              </div>
            </form>
          </SettingsGroup>
        )}
      </SettingsForm>
    </div>
  );
}
