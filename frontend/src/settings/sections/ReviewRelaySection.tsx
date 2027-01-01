import type { ReactNode } from "react";
import { SettingsGroup, SettingsHelp } from "../SettingsForm.js";
import { useEffect, useState } from "react";
import { api, ApiError } from "../../api/index.js";
import type { HermesIntegration, HermesModelOptions, ReviewRun } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import {
  GroupHeading,
  ListRow,
  NumberField,
  Row,
  SecondaryButton,
  Segmented,
  StyledList,
  TextInput,
  Toggle,
} from "../../ui/primitives.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { ConfirmButton } from "../../ui/ConfirmButton.js";
import { formatRelativeAge } from "../../relativeTime.js";
import { ModelPicker } from "../ModelPicker.js";
import {
  PROFILE_DEFAULT_MODEL,
  parseRelayModel,
  relayModelOptions,
  relayModelValue,
} from "../relayModel.js";
import { choiceOptions, settingRange } from "../../../../src/shared/settings-rules.js";

// Hermes review relay (src/services/hermes-review.ts): lets an agent's
// `request_review` ask the Mullion server to POST a review request straight to
// the Hermes API instead of going through a GitHub workflow. The URL/model/
// prompt repo are ordinary settings; the API key is write-only and never
// round-trips through this client (same shape as the GitHub token input), so
// it is managed here with its own fetch rather than through the settings store.

function TextSettingRow({
  label,
  desc,
  value,
  placeholder,
  onCommit,
}: {
  label: string;
  desc: ReactNode;
  value: string;
  placeholder?: string;
  onCommit: (v: string) => void;
}) {
  // Call sites pass `key={value}`, so a value changed from outside (e.g. the
  // settings refetch) remounts this with a fresh draft — no effect needed to
  // sync state from props. The key is PREFIXED with the field's name: an
  // empty value would make the key "", and several of these fields are empty
  // at once — sibling rows with the same key are rejected by React.
  const [draft, setDraft] = useState(value);
  const commit = () => {
    const next = draft.trim();
    if (next !== value) onCommit(next);
  };
  return (
    <Row label={label} desc={desc} align="start">
      <TextInput
        className="ui-input-fill"
        autoComplete="off"
        placeholder={placeholder}
        value={draft}
        aria-label={label}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </Row>
  );
}

// Local draft so typing doesn't PATCH on every keystroke; remounted via `key`
// when the committed value changes (same reasoning as TextSettingRow).
function CooldownField({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(value);
  return (
    <NumberField
      value={draft}
      onChange={setDraft}
      onCommit={onCommit}
      {...settingRange("reviewRelay.cooldownMinutes")}
      suffix="minutes"
    />
  );
}

// A run Hermes can still be asked to stop.
const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);

// Runs this Mullion dispatched (in memory server-side, so a restart empties the
// list). Loaded once and on demand — a review takes minutes, so no polling.
function RecentReviews() {
  const [runs, setRuns] = useState<ReviewRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchRuns = () =>
    api
      .listReviews()
      .then((r) => {
        setRuns(r.runs);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : "Could not load recent reviews");
      });

  // setState only happens in the promise callbacks, never synchronously in the
  // effect body.
  useEffect(() => {
    void fetchRuns();
  }, []);

  const load = () => {
    setLoading(true);
    return fetchRuns().finally(() => setLoading(false));
  };

  const stop = (runId: string) =>
    api
      .stopReview(runId)
      .then(load)
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : "Could not stop the review");
      });

  return (
    <div className="settings-form-group" data-testid="review-relay-recent">
      <GroupHeading
        title="Recent reviews"
        desc="Review runs requested from this Mullion since it last started. Stop cancels a run that is stuck or was requested by mistake."
      />
      {runs && runs.length === 0 && (
        <div style={{ opacity: 0.7, fontSize: "0.75rem" }}>No reviews requested yet.</div>
      )}
      {runs && runs.length > 0 && (
        <StyledList>
          {runs.map((run) => (
            <ListRow
              key={run.runId}
              testId={`review-run-${run.runId}`}
              dot={
                run.status === "completed"
                  ? "on"
                  : ACTIVE_RUN_STATUSES.has(run.status)
                    ? "warn"
                    : "off"
              }
              title={`${run.repo}#${run.number ?? run.prNumber}${
                run.kind === "issue" ? " (issue)" : ""
              }`}
              // Issue #1890 — the app renders times through the shared
              // relative-age formatter ("3m ago", "2h ago"); this row used
              // to render a raw `toLocaleTimeString()`, so one screen showed
              // two different ways of saying when something happened.
              subtitle={`${run.status} · ${formatRelativeAge(
                new Date(run.dispatchedAt).getTime(),
              )}${
                run.error ? ` · ${run.error}` : ""
              }${run.marker && !run.marker.written ? ` · marker not written: ${run.marker.message}` : ""}`}
              trailing={
                ACTIVE_RUN_STATUSES.has(run.status) ? (
                  <ConfirmButton
                    title={`Stop the ${run.kind === "issue" ? "triage" : "review"} of ${
                      run.repo
                    }#${run.number ?? run.prNumber}`}
                    armedLabel="Confirm stop"
                    onConfirm={() => void stop(run.runId)}
                  >
                    Stop
                  </ConfirmButton>
                ) : undefined
              }
            />
          ))}
        </StyledList>
      )}
      <div style={{ marginTop: 8 }}>
        <SecondaryButton onClick={() => void load()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </SecondaryButton>
      </div>
      {error && <ErrorText style={{ marginTop: 8 }}>{error}</ErrorText>}
    </div>
  );
}

export function ReviewRelaySection() {
  const { settings, updateSettings } = useDashboardStore();
  const relay = settings.reviewRelay;
  const [integration, setIntegration] = useState<HermesIntegration | null>(null);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .getHermesIntegration()
      .then(setIntegration)
      .catch(() => setIntegration(null));
  }, []);

  const saveKey = () => {
    const k = key.trim();
    if (!k) return;
    setError(null);
    setSaving(true);
    api
      .setHermesKey(k)
      .then((summary) => {
        setIntegration(summary);
        setKey("");
      })
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : "Could not save the key");
      })
      .finally(() => setSaving(false));
  };

  const clearKey = () => {
    setError(null);
    void api
      .clearHermesKey()
      .then(() => api.getHermesIntegration().then(setIntegration))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  const test = () => {
    setError(null);
    setTestResult(null);
    setTesting(true);
    api
      .testHermesConnection()
      .then(() => setTestResult("Hermes API is reachable"))
      .catch((err: unknown) => {
        setError(err instanceof ApiError ? err.message : "Connection test failed");
      })
      .finally(() => setTesting(false));
  };

  const ready = relay.apiUrl !== "" && !!integration?.hasKey;

  // The model picker's inventory (issue #1775). Re-fetched when the URL or the
  // key changes; `fetched.key` says which of those the answer belongs to, so a
  // stale answer is never shown for the new settings (and no effect has to
  // reset state).
  const optionsKey = ready ? `${relay.apiUrl}|${integration?.updatedAt ?? ""}` : "";
  const [fetched, setFetched] = useState<{ key: string; result: HermesModelOptions } | null>(null);
  useEffect(() => {
    if (!optionsKey) return;
    let cancelled = false;
    api
      .getHermesModelOptions()
      .then((result) => {
        if (!cancelled) setFetched({ key: optionsKey, result });
      })
      .catch(() => {
        if (!cancelled) {
          setFetched({ key: optionsKey, result: { available: false, reason: "unreachable" } });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [optionsKey]);
  const modelOptions = optionsKey && fetched?.key === optionsKey ? fetched.result : null;
  const modelProviders = modelOptions?.available ? modelOptions.providers : [];
  const modelHint = !ready
    ? "Set the API URL and key to load the model list; Custom… works meanwhile."
    : modelOptions === null
      ? "Loading models from Hermes…"
      : modelOptions.available
        ? modelProviders.length === 0
          ? "Hermes has no authenticated provider with models to offer. Use Custom… or set one up on the profile."
          : null
        : modelOptions.reason === "unauthorized"
          ? "Hermes rejected the API key, so the model list could not load. Use Custom…."
          : "Couldn't load the model list from Hermes. Use Custom… to type a model ID.";

  const providerRow = (
    <Row
      label="Reviewer"
      desc="Who handles review requests from agents (mullion review / request_review)."
    >
      <Segmented
        options={choiceOptions("reviewRelay.provider", { none: "None", hermes: "Hermes" })}
        value={relay.provider}
        onChange={(v) => {
          setError(null);
          setTestResult(null);
          updateSettings({ reviewRelay: { provider: v } });
        }}
      />
    </Row>
  );

  return (
    <div className="settings-form" data-testid="review-relay-section">
      <GroupHeading
        title="Review relay"
        desc="Let agents request a pull request review from a reviewer bot with its own GitHub identity, instead of through a GitHub workflow. Agents never see the API key."
      />
      {providerRow}
      {relay.provider === "none" ? (
        <div style={{ opacity: 0.7, fontSize: "0.75rem" }} data-testid="review-relay-none">
          Agents cannot request reviews through Mullion; reviews come from your repository&apos;s
          own workflow.
        </div>
      ) : (
        <>
          <SettingsGroup title="Connection">
            <StyledList>
              <ListRow
                testId="review-relay-row"
                dot={ready ? "on" : "off"}
                title={ready ? "Review relay ready" : "Review relay not configured"}
                subtitle={integration?.hasKey ? "API key set" : "Set the API URL and API key below"}
                trailing={
                  integration?.hasKey ? (
                    <SecondaryButton onClick={clearKey}>Clear key</SecondaryButton>
                  ) : undefined
                }
              />
            </StyledList>
            <TextSettingRow
              label="API URL"
              desc="Base URL of the Hermes API server (a review-bot profile whose GitHub App can post reviews)."
              key={`relay-apiUrl:${relay.apiUrl}`}
              value={relay.apiUrl}
              placeholder="http://hermes.local:8643"
              onCommit={(v) => updateSettings({ reviewRelay: { apiUrl: v } })}
            />
            <Row
              label="API key"
              desc="Stored encrypted on the server; never shown again."
              align="start"
            >
              <div className="settings-form-field-actions">
                <TextInput
                  className="ui-input-fill"
                  type="password"
                  autoComplete="off"
                  placeholder={integration?.hasKey ? "Replace key…" : "Hermes API key"}
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") saveKey();
                  }}
                />
                <SecondaryButton onClick={saveKey} disabled={saving || !key.trim()}>
                  {saving ? "Saving…" : "Save key"}
                </SecondaryButton>
              </div>
            </Row>
            <Row
              label="Task Master reviews"
              desc="Let Task Master use Hermes as a review agent: it then appears as “Hermes” in the review-agent pickers (Settings → Task Master, project settings, task drawer). The Hermes model is the Model setting under Review policy below."
            >
              <Toggle
                ariaLabel="Task Master reviews"
                on={relay.taskMasterReviewer}
                onChange={(v) => updateSettings({ reviewRelay: { taskMasterReviewer: v } })}
              />
            </Row>
            <div style={{ marginTop: 10 }}>
              <SecondaryButton onClick={test} disabled={testing || relay.apiUrl === ""}>
                {testing ? "Testing…" : "Test connection"}
              </SecondaryButton>
              {testResult && (
                <span style={{ marginLeft: 10, fontSize: "0.71875rem", color: "var(--dim)" }}>
                  {testResult}
                </span>
              )}
            </div>
            {error && <ErrorText style={{ marginTop: 8 }}>{error}</ErrorText>}
          </SettingsGroup>
          <SettingsGroup title="Review prompts">
            <TextSettingRow
              label="Prompt repository"
              desc="Optional. Public owner/repo holding a custom prompt for GitHub-side reviews (the relay); leave empty for Mullion's built-in prompt. Task Master reviews always use Mullion's own prompt, whichever agent runs them (Hermes included)."
              key={`relay-promptRepo:${relay.promptRepo}`}
              value={relay.promptRepo}
              placeholder="owner/repo"
              onCommit={(v) => updateSettings({ reviewRelay: { promptRepo: v } })}
            />
            <TextSettingRow
              label="Prompt path"
              desc="Path of the review prompt inside that repository."
              key={`relay-promptPath:${relay.promptPath}`}
              value={relay.promptPath}
              onCommit={(v) => updateSettings({ reviewRelay: { promptPath: v } })}
            />
          </SettingsGroup>
          <SettingsGroup title="Triage prompts">
            <TextSettingRow
              label="Triage prompt repository"
              desc="Optional. Public owner/repo holding a custom issue-triage prompt; leave empty for Mullion's built-in triage prompt."
              key={`relay-triagePromptRepo:${relay.triagePromptRepo}`}
              value={relay.triagePromptRepo}
              placeholder="owner/repo"
              onCommit={(v) => updateSettings({ reviewRelay: { triagePromptRepo: v } })}
            />
            <TextSettingRow
              label="Triage prompt path"
              desc="Path of the issue-triage prompt inside that repository."
              key={`relay-triagePromptPath:${relay.triagePromptPath}`}
              value={relay.triagePromptPath}
              onCommit={(v) => updateSettings({ reviewRelay: { triagePromptPath: v } })}
            />
          </SettingsGroup>
          <SettingsGroup title="Review policy">
            <ModelPicker
              label="Model"
              ariaLabel="Review relay model"
              desc="Profile default uses the model priority configured on the Hermes profile. Any other entry overrides that chain for relay runs only."
              warning={modelHint}
              value={relayModelValue(relay.model, relay.modelProvider)}
              options={relayModelOptions(modelProviders)}
              defaultLabel={`Profile default (${PROFILE_DEFAULT_MODEL})`}
              allowCustom
              onChange={(v) =>
                updateSettings({ reviewRelay: parseRelayModel(v, modelProviders, relay) })
              }
            />
            <TextSettingRow
              label="Reviewer bot login"
              desc={
                <SettingsHelp summary="Match the bot used by your review workflow. Empty disables delta review.">
                  The GitHub login of the bot that posts the review and the triage comment. Only its
                  landed reviews set the base of the next round — the shared Hermes workflow applies
                  the same rule, so the two must agree — and only its comments count as a triage
                  reply. Empty accepts any bot in the status shown here, but then no delta base is
                  derived and every round reviews the whole diff.
                </SettingsHelp>
              }
              key={`relay-reviewerBotLogin:${relay.reviewerBotLogin}`}
              value={relay.reviewerBotLogin}
              placeholder="name[bot]"
              onCommit={(v) => updateSettings({ reviewRelay: { reviewerBotLogin: v } })}
            />
            <TextSettingRow
              label="Ledger check-run name"
              desc={
                <SettingsHelp summary="Must match the workflow’s ledger name. A mismatch can cause duplicate reviews.">
                  The check run that records which commit a review round covered. It must match the
                  shared Hermes workflow's hermes-review-ledger-name (default “Hermes review”);
                  leave it empty if the workflow runs with hermes-review-ledger: off. If the two
                  differ, the relay and the workflow derive different bases for the same pull
                  request and silently stop deduplicating (the same range can be reviewed twice);
                  nothing detects it.
                </SettingsHelp>
              }
              key={`relay-ledgerName:${relay.ledgerName}`}
              value={relay.ledgerName}
              placeholder="Hermes review (empty = off)"
              onCommit={(v) => updateSettings({ reviewRelay: { ledgerName: v } })}
            />
            <Row
              label="After an approval"
              desc={
                <SettingsHelp summary="Choose whether new commits can be reviewed after approval.">
                  What a review request does once the review bot has approved the pull request.
                  “Refuse” answers 409 so the agent applies the bot's remaining suggestions and
                  pushes without another round (small fixes rarely change the verdict, and
                  re-reviewing them only breeds more nits). “Re-review” reviews every new head
                  commit. An agent can still pass force when its change grew beyond the suggestions
                  or you asked for another look.
                </SettingsHelp>
              }
            >
              <Segmented
                options={choiceOptions("reviewRelay.reReviewAfterApproval", {
                  refuse: "Refuse",
                  allow: "Re-review",
                })}
                value={relay.reReviewAfterApproval}
                onChange={(v) => updateSettings({ reviewRelay: { reReviewAfterApproval: v } })}
              />
            </Row>
            <Row
              label="Cooldown"
              desc="Minimum time between two requests for the same target — the same commit for a review, the same issue for a triage."
            >
              <CooldownField
                key={relay.cooldownMinutes}
                value={relay.cooldownMinutes}
                onCommit={(v) => updateSettings({ reviewRelay: { cooldownMinutes: v } })}
              />
            </Row>
          </SettingsGroup>
          {ready && <RecentReviews />}
        </>
      )}
    </div>
  );
}
