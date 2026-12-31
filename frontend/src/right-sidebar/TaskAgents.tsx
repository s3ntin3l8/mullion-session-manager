import { useEffect, useRef, useState } from "react";
import { api, normalizeAgentId } from "../api/index.js";
import type { Launcher, Task, TaskPlacementPreview } from "../api/index.js";
import { commandToBinary } from "../cliLogos.js";
import { ORCHESTRATOR } from "../featureBuild.js";
import { useAsyncData } from "../hooks/useAsyncData.js";
import { describeTaskHost, hasRemoteHosts, hostDisplayName } from "../lib/hostBadge.js";
import { taskModelLabel } from "../models/defaultTaskModel.js";
import { commandModelCli } from "../models/modelCatalogs.js";
import {
  HERMES_REVIEW_OPTION,
  hermesReviewerAvailable,
  withCurrentReviewAgent,
} from "../settings/agentOptions.js";
import { useDashboardStore } from "../store/index.js";
import {
  canChooseHost,
  isAgentConfigEditable,
  isReviewerEditable,
  isReviewerOnlyStatus,
  resolveTaskAgents,
} from "../taskActionRules.js";
import { TaskModelControls } from "../TaskModelControls.js";
import { ErrorText } from "../ui/ErrorText.js";
import { Dropdown } from "../ui/primitives.js";

// The per-task agent and model overrides, back in the task sidebar after the
// epic #2847 redesign dropped them: Worker and Reviewer rows in Details show
// the effective value and where it comes from, and "Edit" unfolds the
// dropdowns in place (the old panel's Agent, Review agent, Model, Small model
// and Reviewer model). Collapsed by default, so the dropdowns exist only when
// the user asks for them. Once a worker has claimed the task only the Reviewer
// part stays editable, between reviews (#4624).

const UNSET_AGENT = "";
const EDITOR_ID = "sb-agent-editor";

type Source = "task" | "issue" | "default";

function sourceOf(task: string | null, issue: string | null): Source {
  return task ? "task" : issue ? "issue" : "default";
}

function SourceTag({ source }: { source: Source }) {
  return (
    <span className="sb-dim sb-agent-src">
      {source === "task" && <span className="sb-ov-dot" title="Set on this task" aria-hidden />}(
      {source})
    </span>
  );
}

export function TaskAgents({ task }: { task: Task }) {
  const settings = useDashboardStore((s) => s.settings);
  const projects = useDashboardStore((s) => s.projects);
  const hosts = useDashboardStore((s) => s.hosts);
  const sessionsLoaded = useDashboardStore((s) => s.sessionsLoaded);
  const workerSession = useDashboardStore((s) =>
    s.sessions.find((session) => session.id === task.sessionId),
  );
  const updateTask = useDashboardStore((s) => s.updateTask);
  const [open, setOpen] = useState(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Edit and Done are separate buttons in separate blocks, so the one that was
  // clicked unmounts: move focus to where the user goes next. Not on mount.
  const toggled = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [launchers, setLaunchers] = useState<Launcher[]>([]);
  const [preview, setPreview] = useState<TaskPlacementPreview | null>(null);

  const editable = isAgentConfigEditable(task);
  const reviewerEditable = isReviewerEditable(task);
  const reviewerOnly = reviewerEditable && !editable;
  // An editor that had to close stays closed until Edit is clicked again.
  if (open && !reviewerEditable) setOpen(false);
  const unfolded = open && reviewerEditable;
  useEffect(() => {
    if (!toggled.current) return;
    if (unfolded)
      editorRef.current?.querySelector<HTMLElement>(".ui-dropdown-field, input")?.focus();
    // Edit is gone when the task stopped being editable mid-edit: land on the host.
    else (editRef.current ?? rootRef.current)?.focus();
  }, [unfolded]);
  // The agent list is only needed once the dropdowns exist.
  useAsyncData(
    () => api.listProjectActions(task.projectId),
    (all) => setLaunchers(all.filter((l) => l.kind === "agent")),
    (e) =>
      setError(
        e instanceof Error ? `Could not load agents: ${e.message}` : "Could not load agents",
      ),
    [task.projectId],
    { enabled: unfolded },
  );

  const project = projects?.find((p) => p.id === task.projectId);
  const fleet = hosts ?? [];
  const multiHost = hasRemoteHosts(fleet);
  const hostChoosable = canChooseHost(task);
  // Before a claim, ask the backend where the worker would land RIGHT NOW: the
  // same placement the claim runs. Re-asked whenever an input to it changes.
  useAsyncData(
    () => api.taskPlacementPreview(task.id),
    setPreview,
    () => setPreview(null),
    [
      task.id,
      task.hostOverride,
      task.body,
      task.agent,
      task.reviewAgent,
      project?.hostId,
      project?.placement,
      project?.hostCwds,
      project?.placementConstraints,
      project?.defaultAgent,
      project?.defaultReviewAgent,
    ],
    { enabled: hostChoosable && multiHost, onStart: () => setPreview(null) },
  );
  const host = describeTaskHost(task, workerSession, project, hosts ?? [], sessionsLoaded) ?? {
    label: "this machine",
    detailsLabel: "this machine",
    title: "Runs on this machine",
  };
  const { projectDefaultAgent, projectDefaultReviewAgent, workerAgent, reviewAgent } =
    resolveTaskAgents(task, project, settings);
  const hermes = reviewAgent === HERMES_REVIEW_OPTION.value;
  const reviewerAgent = reviewAgent === "none" || hermes ? null : reviewAgent;

  const workerCli = commandModelCli(workerAgent);
  const reviewerCli = reviewerAgent === null ? null : commandModelCli(reviewerAgent);
  // A started worker shows the model the server saw it run on: a round may have
  // its own, which the browser cannot work out.
  const started = !editable && (task.sessionId !== null || task.workerRoundModel !== null);
  const ran = started ? task.workerRoundModel : undefined;
  const workerModel =
    workerCli && ran !== null
      ? taskModelLabel(workerCli, "worker", task, settings, task.modelOverride, ran)
      : (ran ?? null);
  const workerWord = task.featureMode ? ORCHESTRATOR : "Worker";
  const aWorker = task.featureMode ? "an orchestrator" : "a worker";
  const reviewerModel = reviewerCli
    ? taskModelLabel(reviewerCli, "reviewer", task, settings, task.reviewerModel)
    : null;

  const workerName =
    !editable && task.agentCommand ? commandToBinary(task.agentCommand) : workerAgent;
  const reviewerName = hermes ? "Hermes" : reviewAgent;

  const hermesAvailable = hermesReviewerAvailable(settings?.reviewRelay);
  const agentOptions = Array.from(
    new Map(launchers.map((l) => [normalizeAgentId(l.id), l.title])).entries(),
  ).map(([value, label]) => ({ value, label }));
  const withCurrent = (options: { value: string; label: string }[], current: string) =>
    current === UNSET_AGENT || options.some((o) => o.value === current)
      ? options
      : withCurrentReviewAgent(options, current);

  const unsetAgentLabel = task.issueAgent
    ? `${task.issueAgent} (from issue)`
    : `Project default (${projectDefaultAgent})`;
  const unsetReviewLabel = task.issueReviewAgent
    ? `${task.issueReviewAgent === "none" ? "None (disabled)" : task.issueReviewAgent} (from issue)`
    : `Project default (${projectDefaultReviewAgent === "none" ? "None" : projectDefaultReviewAgent})`;

  const hostSource: Source = task.hostOverride
    ? "task"
    : task.issuePlacementRequirement
      ? "issue"
      : "default";
  const unsetHostLabel = task.issuePlacementRequirement
    ? "From the issue"
    : project?.placement === "auto"
      ? "Project default (auto)"
      : `Project default (${hostDisplayName(project?.hostId ?? "local", fleet)})`;
  const hostOptions = [
    { value: UNSET_AGENT, label: unsetHostLabel },
    ...fleet
      .filter((h) => !h.approvalPending || h.id === task.hostOverride)
      .map((h) => ({ value: h.id, label: hostDisplayName(h.id, fleet) })),
  ];
  // The host the row's label already names (a chosen or pinned host), so the
  // preview's "→ host" is shown only when it adds something: auto, an issue
  // requirement, or a claim that would not start.
  const labelHostId =
    task.hostOverride ??
    (!task.issuePlacementRequirement && project && project.placement !== "auto"
      ? project.hostId
      : null);
  const previewText =
    preview === null
      ? null
      : preview.hostId !== null
        ? preview.hostId === labelHostId
          ? null
          : `→ ${hostDisplayName(preview.hostId, fleet)}`
        : preview.wouldWait
          ? "waits for a host"
          : "no eligible host";
  // Placement reasons name hosts by id; a remote host's id is a UUID.
  const previewReason = (preview?.reason ?? "").replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
    (id) => hostDisplayName(id, fleet),
  );

  const save = async (patch: Parameters<typeof updateTask>[1]) => {
    setError(null);
    try {
      await updateTask(task.id, patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    }
  };

  const editButton = (
    <button
      type="button"
      ref={editRef}
      className="sb-link sb-agent-edit"
      aria-expanded={false}
      aria-controls={EDITOR_ID}
      onClick={() => {
        toggled.current = true;
        setOpen(true);
      }}
    >
      Edit
    </button>
  );

  return (
    <div className="sb-agents" ref={rootRef} tabIndex={-1}>
      {(!unfolded || reviewerOnly) && (
        <dl className="sb-kv">
          <dt>{workerWord}</dt>
          <dd>
            {workerName}
            {workerModel ? ` · ${workerModel}` : ""}{" "}
            <SourceTag source={sourceOf(task.agent, task.issueAgent)} />
            {editable && editButton}
          </dd>
          {!unfolded && (
            <>
              <dt>Reviewer</dt>
              <dd>
                {reviewerName}
                {reviewerModel ? ` · ${reviewerModel}` : ""}{" "}
                <SourceTag source={sourceOf(task.reviewAgent, task.issueReviewAgent)} />
                {reviewerOnly && editButton}
              </dd>
            </>
          )}
          <dt>Host</dt>
          <dd title={host.title}>
            {host.detailsLabel ?? host.label}
            {hostChoosable && multiHost && (
              <>
                {" "}
                <SourceTag source={hostSource} />
                {previewText && (
                  <span
                    className="sb-dim sb-host-preview"
                    title={`If claimed now: ${previewReason}`}
                  >
                    {" "}
                    {previewText}
                  </span>
                )}
              </>
            )}
          </dd>
        </dl>
      )}
      {!editable && (
        <p className="sb-dim sb-agent-lock">
          {!isReviewerOnlyStatus(task)
            ? `Locked once ${aWorker} has claimed the task. Retry it, or move it to Backlog, to change.`
            : reviewerEditable
              ? `The ${workerWord.toLowerCase()} and host are locked once ${aWorker} has claimed the task. Only the reviewer can still be changed.`
              : `The ${workerWord.toLowerCase()} and host are locked, and a review is running or starting. Wait for it or stop it to change the reviewer.`}
        </p>
      )}
      {unfolded && (
        <div className="sb-agent-editor" id={EDITOR_ID} ref={editorRef}>
          {editable && (
            <>
              <div className="sb-agent-grp">{workerWord}</div>
              <div className="sb-agent-fld">
                <span className="sb-agent-lbl">Agent</span>
                <Dropdown
                  small
                  ariaLabel={`${workerWord} agent`}
                  value={task.agent ?? UNSET_AGENT}
                  onChange={(val) => save({ agent: val === UNSET_AGENT ? null : val })}
                  options={withCurrent(
                    [{ value: UNSET_AGENT, label: unsetAgentLabel }, ...agentOptions],
                    task.agent ?? UNSET_AGENT,
                  )}
                />
              </div>
              <TaskModelControls
                task={task}
                workerAgent={workerAgent}
                reviewerAgent={reviewerAgent}
                settings={settings}
                onUpdate={(patch) => updateTask(task.id, patch)}
                section="worker"
                workerWord={workerWord}
                variant="sidebar"
              />
            </>
          )}
          <div className="sb-agent-grp">Reviewer</div>
          <div className="sb-agent-fld">
            <span className="sb-agent-lbl">Agent</span>
            <Dropdown
              small
              ariaLabel="Review agent"
              value={task.reviewAgent ?? UNSET_AGENT}
              onChange={(val) => save({ reviewAgent: val === UNSET_AGENT ? null : val })}
              options={withCurrent(
                [
                  { value: UNSET_AGENT, label: unsetReviewLabel },
                  { value: "none", label: "None (disabled)" },
                  ...(hermesAvailable ? [HERMES_REVIEW_OPTION] : []),
                  ...agentOptions,
                ],
                task.reviewAgent ?? UNSET_AGENT,
              )}
            />
          </div>
          {hermes ? (
            <p className="sb-dim sb-agent-hint">Hermes picks its own model.</p>
          ) : (
            <TaskModelControls
              task={task}
              workerAgent={workerAgent}
              reviewerAgent={reviewerAgent}
              settings={settings}
              onUpdate={(patch) => updateTask(task.id, patch)}
              section="reviewer"
              variant="sidebar"
            />
          )}
          {editable && multiHost && !hostChoosable && (
            <>
              <div className="sb-agent-grp">Host</div>
              <p className="sb-dim sb-agent-hint">
                Its retry resumes the branch on the host it ran on. Start it fresh to place it anew.
              </p>
            </>
          )}
          {multiHost && hostChoosable && (
            <>
              <div className="sb-agent-grp">Host</div>
              <div className="sb-agent-fld">
                <span className="sb-agent-lbl">Runs on</span>
                <Dropdown
                  small
                  ariaLabel="Host"
                  value={task.hostOverride ?? UNSET_AGENT}
                  onChange={(val) => save({ hostOverride: val === UNSET_AGENT ? null : val })}
                  options={hostOptions}
                />
              </div>
              {preview && (
                <p className="sb-dim sb-agent-hint" role="status">
                  {preview.hostId !== null
                    ? `If claimed now: ${hostDisplayName(preview.hostId, fleet)}.`
                    : `If claimed now: ${preview.wouldWait ? "it waits for a host" : "it would be refused"} — ${previewReason}.`}
                </p>
              )}
            </>
          )}
          {error && <ErrorText>{error}</ErrorText>}
          <div className="sb-agent-done">
            <button
              type="button"
              className="sb-link"
              aria-expanded
              aria-controls={EDITOR_ID}
              onClick={() => {
                toggled.current = true;
                setOpen(false);
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
