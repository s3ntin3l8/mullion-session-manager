import { HERMES_REVIEW_OPTION, hermesReviewerAvailable } from "./settings/agentOptions.js";
import { ProjectTaskSettingsFields } from "./ProjectTaskSettingsFields.js";
import { ProjectMultiSelect } from "./ui/ProjectMultiSelect.js";
import { BotIcon, FolderIcon, HostsIcon } from "./ui/icons.js";
import { LOCAL_HOST_ID } from "./api/index.js";
import { PLACEMENT_CAPABILITIES, PLACEMENT_PLATFORMS } from "../../src/shared/constants.js";
import { Dropdown, TextInput } from "./ui/primitives.js";
import {
  CAPABILITY_LABELS,
  PLATFORM_LABELS,
  preProvisionSkipReason,
} from "./createProjectModalUtils.js";
import { BrowseButton, FolderPicker } from "./FolderPicker.js";
import { hostOptionLabel } from "./hostStatus.js";
import {
  CREATE_DIR_CODE,
  DUPLICATE_CODE,
  UNSET_AGENT,
  type CreateProjectModalFormState,
} from "./CreateProjectModal.form.js";

// Issue #4209 — the project's allowed hosts, one checkbox per registered host.
function AllowedHostsField({
  hosts,
  selected,
  onChange,
}: {
  hosts: CreateProjectModalFormState["hosts"];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  // An empty host list is "not loaded" (the `local` row always exists), so
  // nothing can be called removed yet.
  if (hosts.length === 0) return null;
  const rows = [
    ...hosts.map((h) => ({
      id: h.id,
      label: h.id === LOCAL_HOST_ID ? "This machine" : h.name,
    })),
    ...selected
      .filter((id) => !hosts.some((h) => h.id === id))
      .map((id) => ({ id, label: "Removed host" })),
  ];
  return (
    <div className="create-modal-field" role="group" aria-label="Allowed hosts">
      <span className="create-modal-field-hint">Allowed hosts</span>
      {rows.map((row) => (
        <label key={row.id} className="create-modal-dir-confirm-checkbox">
          <input
            type="checkbox"
            checked={selected.includes(row.id)}
            onChange={(e) =>
              onChange(
                e.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id),
              )
            }
          />
          {row.label}
        </label>
      ))}
      <span className="create-modal-field-hint">
        None ticked means any host. A ticked burst host is used too.
      </span>
    </div>
  );
}

function CreateProjectModalPlacementFields({
  autoDetectedHostIds,
  flagAllowBurst,
  flagCapabilities,
  flagHosts,
  flagPlatforms,
  hostId,
  hostPathRows,
  hostPaths,
  hostSuggestions,
  hosts,
  initialHostCwds,
  isEdit,
  placement,
  preProvision,
  preview,
  previewError,
  previewHostName,
  projectHostId,
  remoteHosts,
  setError,
  setFlagAllowBurst,
  setFlagCapabilities,
  setFlagHosts,
  setFlagPlatforms,
  setHostId,
  setHostPaths,
  setPickerPath,
  setPlacement,
  setPreProvision,
}: CreateProjectModalFormState) {
  return (
    <>
      {/* Issue #1726 / roadmap 8.12 — the placement control.
              "Pinned" is today's behaviour exactly (every session runs on
              the project's own host); "automatic" opts the project into the
              placement policy. The control is shown in both modes — a
              project may be switched to automatic before a second host
              exists, and the preview below then explains the fallback
              honestly instead of hiding the option. */}
      <label className="create-modal-field">
        <span className="create-modal-field-label">Where sessions run</span>
        <span className="create-modal-input-row" role="radiogroup" aria-label="Where sessions run">
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="radio"
              name="project-placement"
              checked={placement === "pinned"}
              onChange={() => setPlacement("pinned")}
            />
            On a chosen host
          </label>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="radio"
              name="project-placement"
              checked={placement === "auto"}
              onChange={() => setPlacement("auto")}
            />
            Automatic
          </label>
        </span>
        <span className="create-modal-field-hint">
          {placement === "auto"
            ? "Mullion picks the least loaded eligible host for each new session."
            : "Every session under this project runs on the project's own host."}
        </span>
        {placement === "auto" && (
          <span className="create-modal-field-hint">
            {previewError ? (
              <>Couldn't read the placement preview — {previewError}.</>
            ) : preview ? (
              <>
                Right now a new session would land on{" "}
                <strong>{previewHostName(preview.hostId)}</strong> — {preview.reason}.
                {preview.excluded.length > 0 && (
                  <>
                    {" "}
                    Not considered:{" "}
                    {preview.excluded
                      .map((e) => `${previewHostName(e.hostId)} (${e.reason})`)
                      .join(", ")}
                    .
                  </>
                )}
              </>
            ) : (
              "Reading where a new session would land…"
            )}
          </span>
        )}
      </label>

      {/* Issue #2241 — steering flags: where Auto and agents may place this
              project's work. Edit mode only. A host a person picks is not
              held to them. */}
      {isEdit && (
        <fieldset className="create-modal-field" aria-label="Placement flags">
          <span className="create-modal-field-label">Placement flags</span>
          <span className="create-modal-input-row">
            {PLACEMENT_PLATFORMS.map((p) => (
              <label key={p} className="create-modal-dir-confirm-checkbox">
                <input
                  type="checkbox"
                  checked={flagPlatforms.includes(p)}
                  onChange={(e) =>
                    setFlagPlatforms(
                      PLACEMENT_PLATFORMS.filter((q) =>
                        q === p ? e.target.checked : flagPlatforms.includes(q),
                      ),
                    )
                  }
                />
                {PLATFORM_LABELS[p]}
              </label>
            ))}
          </span>
          <span className="create-modal-field-hint">
            {flagPlatforms.length === 0
              ? "Automatic placement may use a host of any platform."
              : placement === "auto"
                ? `Automatic placement only uses ${flagPlatforms.join(" or ")} hosts. If none is online, a launch is refused and Task Master holds the task.`
                : `Agents can only pick ${flagPlatforms.join(" or ")} hosts. This project is pinned to its own host, and a host you pick yourself is always allowed.`}
          </span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={flagAllowBurst}
              onChange={(e) => setFlagAllowBurst(e.target.checked)}
            />
            Allow burst hosts
          </label>
          <span className="create-modal-field-hint">
            Burst hosts (laptops that are not always on) stay out of Auto and unattended Task Master
            unless this is on. A task's Platform:/Host: line overrides the allowed hosts, platform
            and burst flags.
          </span>
          {PLACEMENT_CAPABILITIES.map((c) => (
            <label key={c} className="create-modal-dir-confirm-checkbox">
              <input
                type="checkbox"
                checked={flagCapabilities.includes(c)}
                onChange={(e) =>
                  setFlagCapabilities(
                    PLACEMENT_CAPABILITIES.filter((q) =>
                      q === c ? e.target.checked : flagCapabilities.includes(q),
                    ),
                  )
                }
              />
              {CAPABILITY_LABELS[c]}
            </label>
          ))}
          <span className="create-modal-field-hint">
            A host known to lack a needed capability is never used by an agent or a task's
            Platform:/Host: line
            {placement === "auto" ? ", nor by automatic placement" : ""}. You can still pick it
            yourself. A host that has not reported its capabilities is still tried.
          </span>
          <AllowedHostsField hosts={hosts} selected={flagHosts} onChange={setFlagHosts} />
          <label className="create-modal-field-hint" htmlFor="pre-provision-mode">
            Pre-provision checkouts
          </label>
          <Dropdown
            id="pre-provision-mode"
            value={Array.isArray(preProvision) ? "some" : preProvision}
            onChange={(v) => setPreProvision(v === "some" ? [] : v)}
            options={[
              { value: "none", label: "None — clone on first use" },
              { value: "all", label: "All eligible hosts" },
              { value: "some", label: "Selected hosts" },
            ]}
          />
          {Array.isArray(preProvision) &&
            hosts
              .filter((h) => h.id !== projectHostId)
              .map((h) => (
                <label key={h.id} className="create-modal-dir-confirm-checkbox">
                  <input
                    type="checkbox"
                    checked={preProvision.includes(h.id)}
                    onChange={(e) =>
                      setPreProvision(
                        e.target.checked
                          ? [...preProvision, h.id]
                          : preProvision.filter((id) => id !== h.id),
                      )
                    }
                  />
                  {h.name}
                </label>
              ))}
          {preProvision !== "none" &&
            hosts
              .filter(
                (h) =>
                  h.id !== projectHostId &&
                  !initialHostCwds[h.id] &&
                  (preProvision === "all" || preProvision.includes(h.id)),
              )
              .map((h) => {
                const reason = preProvisionSkipReason(h, {
                  allowBurst: flagAllowBurst,
                  hosts: flagHosts,
                  platforms: flagPlatforms,
                });
                return reason === null ? null : (
                  <span key={h.id} className="create-modal-field-hint" role="status">
                    {h.id === LOCAL_HOST_ID ? "This machine" : h.name} is skipped: {reason}.
                  </span>
                );
              })}
          <span className="create-modal-field-hint">
            A git project is cloned onto a host the first time something is placed there.
            Pre-provision clones it ahead of time, when the host is online. Needs the host's
            projects roots.
          </span>
        </fieldset>
      )}

      {/* Issue #1951 follow-up — where the project's checkout lives on the
              OTHER hosts. A host with no path here can still run a Git
              project's sessions: Mullion clones it there on first use when
              the host has projects roots (`checkoutFields` in
              placement.ts). Only Placement flags keep a project off a host.
              Edit mode only — a brand-new project exists on exactly one
              host. */}
      {isEdit && hostPathRows.length === 0 && hosts.length > 0 && (
        <div className="create-modal-field">
          <span className="create-modal-field-label">Also lives on</span>
          <span className="create-modal-field-hint">
            No other host is registered. Add one in Settings → Hosts to run this project elsewhere.
          </span>
        </div>
      )}
      {isEdit && hostPathRows.length > 0 && (
        <div className="create-modal-field" role="group" aria-label="Paths on other hosts">
          <span className="create-modal-field-label">Also lives on</span>
          {hostPathRows.map((h) => (
            <label key={h.id} className="create-modal-input-row">
              <HostsIcon size={15} style={{ color: "var(--muted)", flexShrink: 0 }} />
              <span style={{ minWidth: 96, flexShrink: 0 }}>
                {h.id === LOCAL_HOST_ID ? "This machine" : h.name}
                {h.platform ? <span style={{ color: "var(--muted)" }}> · {h.platform}</span> : null}
              </span>
              <input
                className="mono"
                aria-label={`Path on ${h.id === LOCAL_HOST_ID ? "this machine" : h.name}`}
                value={hostPaths[h.id] ?? ""}
                onChange={(e) => {
                  setError(null);
                  setHostPaths((prev) => ({ ...prev, [h.id]: e.target.value }));
                }}
                placeholder="no path set"
              />
              {autoDetectedHostIds.has(h.id) &&
                initialHostCwds[h.id] !== undefined &&
                hostPaths[h.id] === initialHostCwds[h.id] && (
                  <span
                    style={{ color: "var(--muted)", flexShrink: 0 }}
                    title="Mullion filled this path in because the host has a clone with the same origin. Saving keeps it."
                  >
                    auto-detected
                  </span>
                )}
            </label>
          ))}
          {hostPathRows.map((h) => {
            const suggestion = hostSuggestions.find((s) => s.hostId === h.id);
            if (!suggestion || (hostPaths[h.id] ?? "").trim() !== "") return null;
            const hostLabel = h.id === LOCAL_HOST_ID ? "this machine" : h.name;
            return (
              <div
                key={`suggest-${h.id}`}
                className="create-modal-field-hint"
                data-testid={`host-suggestion-${h.id}`}
              >
                Detected on {hostLabel}:{" "}
                {suggestion.candidates.map((c) => (
                  <button
                    key={c.cwd}
                    type="button"
                    className="mono"
                    aria-label={`Use ${c.cwd} on ${hostLabel}`}
                    onClick={() => {
                      setError(null);
                      setHostPaths((prev) => ({ ...prev, [h.id]: c.cwd }));
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      padding: "0 6px 0 0",
                      cursor: "pointer",
                      color: "var(--accent)",
                      textDecoration: "underline",
                    }}
                  >
                    {c.cwd}
                    {c.match === "name" ? " (same name only)" : ""}
                  </button>
                ))}
                {suggestion.ambiguous ? " More than one clone has this project's origin." : ""}
                {suggestion.declined ? " You removed this host's path earlier." : ""}
              </div>
            );
          })}
          <span className="create-modal-field-hint">
            Absolute path of this project's checkout on each host. If a path is empty, Mullion
            clones a Git project there the first time it is needed, when the host has projects
            roots. A project that is not a Git repository only runs on hosts with a path. Continuing
            a session on another host (Continue in…) needs a path there already. To keep a project
            off a host, use Placement flags.
          </span>
        </div>
      )}

      {!isEdit && remoteHosts.length > 0 && placement === "pinned" && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Host</span>
          <span className="create-modal-input-row">
            <HostsIcon size={15} style={{ color: "var(--muted)", flexShrink: 0 }} />
            <Dropdown
              value={hostId}
              onChange={(value) => {
                setHostId(value);
                setPickerPath(null);
              }}
              options={[
                { value: LOCAL_HOST_ID, label: "This machine" },
                ...remoteHosts.map((h) => ({
                  value: h.id,
                  label: hostOptionLabel(h),
                })),
              ]}
            />
          </span>
          <span className="create-modal-field-hint">
            The path below is resolved on the selected host, not this browser's machine.
          </span>
        </label>
      )}
    </>
  );
}

function CreateProjectModalPathFields({
  attachToExisting,
  browse,
  browseHostId,
  closePicker,
  confirm,
  error,
  errorRef,
  gitInit,
  gitInitFailed,
  gitInitSkipped,
  handleNameInput,
  handlePathInput,
  hostId,
  isEdit,
  name,
  nameMade,
  namePathExists,
  namePlaceholder,
  path,
  pathInputRef,
  pickerPath,
  setGitInit,
  submitting,
}: CreateProjectModalFormState) {
  return (
    <>
      <label className="create-modal-field">
        <span className="create-modal-field-label">Repository path</span>
        <span className="create-modal-input-row">
          <FolderIcon size={15} style={{ color: "var(--muted)", flexShrink: 0 }} />
          <input
            ref={pathInputRef}
            className="mono"
            value={path}
            onChange={(e) => handlePathInput(e.target.value)}
            placeholder="~/code/my-project"
            onKeyDown={(e) => {
              if (e.key === "Enter") void confirm();
            }}
          />
          <BrowseButton remote={browseHostId !== LOCAL_HOST_ID} onClick={browse} />
        </span>
      </label>

      {nameMade && !namePathExists && (
        <label className="create-modal-dir-confirm-checkbox">
          <input type="checkbox" checked={gitInit} onChange={(e) => setGitInit(e.target.checked)} />
          Initialize a git repository
        </label>
      )}

      {pickerPath !== null && (
        <FolderPicker
          key={`${browseHostId}:${pickerPath}`}
          hostId={browseHostId === LOCAL_HOST_ID ? undefined : browseHostId}
          initialPath={pickerPath}
          onClose={closePicker}
          onSelect={(selected) => {
            handlePathInput(selected);
            closePicker();
          }}
        />
      )}

      {error && (
        <div className="create-modal-dir-confirm" ref={errorRef} role="alert">
          <span className="create-modal-field-hint error">{error.message}</span>
          {error.code === DUPLICATE_CODE && (
            <>
              {!isEdit &&
                error.existingProjectId !== undefined &&
                error.existingHostId !== hostId && (
                  <button
                    type="button"
                    className="create-modal-dir-confirm-btn"
                    disabled={submitting}
                    onClick={() => void attachToExisting()}
                  >
                    Add as checkout of {error.existingName ?? "the existing project"}
                  </button>
                )}
              <button
                type="button"
                className="create-modal-dir-confirm-btn"
                disabled={submitting}
                onClick={() => void confirm({ allowDuplicate: true })}
              >
                {isEdit ? "Save anyway" : "Create a separate project anyway"}
              </button>
            </>
          )}
          {error.code === CREATE_DIR_CODE && (
            <>
              <label className="create-modal-dir-confirm-checkbox">
                <input
                  type="checkbox"
                  checked={gitInit}
                  onChange={(e) => setGitInit(e.target.checked)}
                />
                Initialize a git repository
              </label>
              <button
                type="button"
                className="create-modal-dir-confirm-btn"
                disabled={submitting}
                onClick={() => void confirm({ createDir: true })}
              >
                Create folder and add project
              </button>
            </>
          )}
        </div>
      )}

      {gitInitFailed && (
        <span className="create-modal-field-hint error">
          {isEdit ? "Project updated" : "Project added"}, but `git init` failed — you can initialize
          it manually later.
        </span>
      )}
      {gitInitSkipped && (
        <span className="create-modal-field-hint error">
          Project added. The folder already existed, so a git repository was not initialized.
        </span>
      )}

      <label className="create-modal-field">
        <span className="create-modal-field-label">Display name</span>
        <span className="create-modal-input-row">
          <input
            value={name}
            onChange={(e) => handleNameInput(e.target.value)}
            placeholder={namePlaceholder}
            onKeyDown={(e) => {
              if (e.key === "Enter") void confirm();
            }}
          />
        </span>
        <span className="create-modal-field-hint">Defaults to the folder name if left blank.</span>
      </label>
    </>
  );
}

function CreateProjectModalEditFields({
  acceptsChildrenFrom,
  acceptsChildrenFromList,
  acceptsMessagesFrom,
  acceptsMessagesFromList,
  agentOptions,
  allowCrossProjectSpawn,
  autoApprove,
  autoTagRelease,
  conventionalCommitTitles,
  crossProjectTargets,
  defaultAgent,
  defaultReviewAgent,
  globalDefaultReviewAgent,
  handleRecheck,
  isEdit,
  launchersLoadError,
  maxAutoReturnRounds,
  autoClaim,
  setAutoClaim,
  maxConcurrentTasks,
  priority,
  setPriority,
  setMaxConcurrentTasks,
  mergeOnApprove,
  optionsWithCurrentValue,
  otherProjects,
  pushTaskBranchOnFailure,
  recheckError,
  recheckInFlight,
  relaySettings,
  setAcceptsChildrenFrom,
  setAcceptsChildrenFromList,
  setAcceptsMessagesFrom,
  setAcceptsMessagesFromList,
  setAllowCrossProjectSpawn,
  setAutoApprove,
  setAutoTagRelease,
  setConventionalCommitTitles,
  setCrossProjectTargets,
  setDefaultAgent,
  setDefaultReviewAgent,
  setLaunchersRetryToken,
  setMaxAutoReturnRounds,
  setMergeOnApprove,
  setPushTaskBranchOnFailure,
  setUnlimitedRounds,
  unlimitedRounds,
}: CreateProjectModalFormState) {
  return (
    <>
      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Default agent</span>
          <span className="create-modal-input-row">
            <BotIcon size={15} style={{ color: "var(--muted)", flexShrink: 0 }} />
            <Dropdown
              value={defaultAgent}
              onChange={setDefaultAgent}
              options={optionsWithCurrentValue(
                [{ value: UNSET_AGENT, label: "Use global default" }, ...agentOptions],
                defaultAgent,
              )}
            />
          </span>
          <span className="create-modal-field-hint">
            Which agent Phase 6 task claims spawn for this project, overriding the global default.
          </span>
          {launchersLoadError && (
            <span className="create-modal-field-hint error">
              Couldn't load this project's detected agents — only the currently configured value is
              shown.{" "}
              <button
                type="button"
                className="create-modal-detected-devserver"
                onClick={() => setLaunchersRetryToken((t) => t + 1)}
              >
                Retry
              </button>
            </span>
          )}
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Default review agent</span>
          <span className="create-modal-input-row">
            <BotIcon size={15} style={{ color: "var(--muted)", flexShrink: 0 }} />
            <Dropdown
              value={defaultReviewAgent}
              onChange={setDefaultReviewAgent}
              options={optionsWithCurrentValue(
                [
                  {
                    value: UNSET_AGENT,
                    label: `Use global default (${globalDefaultReviewAgent})`,
                  },
                  ...(hermesReviewerAvailable(relaySettings) ? [HERMES_REVIEW_OPTION] : []),
                  ...agentOptions,
                ],
                defaultReviewAgent,
              )}
            />
          </span>
          <span className="create-modal-field-hint">
            Optional advisory agent that reviews a task's diff once its worker's turn ends.
          </span>
        </label>
      )}

      {isEdit && (
        <ProjectTaskSettingsFields
          mergeOnApprove={mergeOnApprove}
          onMergeOnApproveChange={setMergeOnApprove}
          autoApprove={autoApprove}
          onAutoApproveChange={setAutoApprove}
          pushTaskBranchOnFailure={pushTaskBranchOnFailure}
          onPushTaskBranchOnFailureChange={setPushTaskBranchOnFailure}
          autoClaim={autoClaim}
          onAutoClaimChange={setAutoClaim}
          maxConcurrentTasks={maxConcurrentTasks}
          onMaxConcurrentTasksChange={setMaxConcurrentTasks}
          priority={priority}
          onPriorityChange={setPriority}
        />
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Coordinator</span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={allowCrossProjectSpawn}
              onChange={(e) => setAllowCrossProjectSpawn(e.target.checked)}
            />
            This project coordinates: its sessions may start child sessions in other projects
          </label>
          <span className="create-modal-field-hint">
            Off by default. A child runs in the target project's repo (on that project's host) and
            inherits this session's unattended posture, so only turn it on for a project whose
            sessions you trust to drive your other projects. It also grants read-only access to the
            sessions and tasks of the projects it reaches that accept it.
          </span>
          {allowCrossProjectSpawn && (
            <>
              <ProjectMultiSelect
                ariaLabel="Projects this coordinator may reach"
                options={otherProjects}
                selected={crossProjectTargets}
                onChange={setCrossProjectTargets}
                emptyLabel="Every project"
                clearWarning="Clearing the list lets this coordinator reach EVERY project."
              />
              <span className="create-modal-field-hint">
                Limit which projects it can reach, or leave it on every project. A project can still
                refuse coordinators below.
              </span>
            </>
          )}
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Accepts children from other projects</span>
          <Dropdown<"any" | "listed" | "none">
            ariaLabel="Accepts children from other projects"
            value={acceptsChildrenFrom}
            onChange={setAcceptsChildrenFrom}
            options={[
              { value: "any", label: "Any coordinator project" },
              { value: "listed", label: "Only the projects I pick" },
              { value: "none", label: "None" },
            ]}
          />
          {acceptsChildrenFrom === "listed" && (
            <ProjectMultiSelect
              ariaLabel="Projects whose coordinators may start children here"
              options={otherProjects}
              selected={acceptsChildrenFromList}
              onChange={setAcceptsChildrenFromList}
              emptyLabel="Pick at least one project"
            />
          )}
          <span className="create-modal-field-hint">
            Whether another project's coordinator may start sessions here. A refused request looks
            the same as a project that does not exist.
          </span>
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Accepts messages from other projects</span>
          <Dropdown<"any" | "listed" | "none">
            ariaLabel="Accepts messages from other projects"
            value={acceptsMessagesFrom}
            onChange={setAcceptsMessagesFrom}
            options={[
              { value: "none", label: "None" },
              { value: "listed", label: "Only the projects I pick" },
              { value: "any", label: "Any coordinator project" },
            ]}
          />
          {acceptsMessagesFrom === "listed" && (
            <ProjectMultiSelect
              ariaLabel="Projects whose coordinators may message a running session here"
              options={otherProjects}
              selected={acceptsMessagesFromList}
              onChange={setAcceptsMessagesFromList}
              emptyLabel="Pick at least one project"
            />
          )}
          <span className="create-modal-field-hint">
            Lets a coordinator project's session send a note to a session already running here. It
            is typed into the session once it is idle, prefixed with where it came from, and cannot
            change the session's permissions. Off by default.
          </span>
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Max automatic rounds</span>
          <TextInput
            type="number"
            min={1}
            placeholder="install default"
            aria-label="Max automatic rounds"
            value={maxAutoReturnRounds}
            disabled={unlimitedRounds}
            onChange={(e) => {
              // 0 is valid but means unlimited, which the checkbox below
              // owns — so typing it flips the checkbox instead of leaving a
              // "0" in a field that reads as a cap.
              if (e.target.value.trim() !== "" && Number(e.target.value) === 0) {
                setUnlimitedRounds(true);
                setMaxAutoReturnRounds("");
                return;
              }
              setMaxAutoReturnRounds(e.target.value);
            }}
          />
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={unlimitedRounds}
              onChange={(e) => setUnlimitedRounds(e.target.checked)}
            />
            Unlimited
          </label>
          <span className="create-modal-field-hint">
            How many times a task may be sent back to its worker automatically — a review that
            requested changes, a red CI check, or an unresolved PR comment. An approved
            review&apos;s suggestions are collected for a later sweep and never start a round. Blank
            uses the install default (Settings → Task Master); tick Unlimited (or type 0) for no
            cap.
          </span>
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Conventional Commits PR titles</span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={conventionalCommitTitles}
              onChange={(e) => setConventionalCommitTitles(e.target.checked)}
            />
            Let the worker write the PR title
          </label>
          {/* Issue #1034 — manual re-check of the release-please
                  auto-enable sweep. The sweep is one-shot, so a repo that
                  adopts release-please AFTER first detection never gets
                  re-probed automatically; this button forces a fresh probe
                  via POST /api/projects/:id/release-please/recheck. Sits
                  next to the checkbox (not as the field's own row), since
                  it's an action on this project, not a property of it. */}
          <button
            type="button"
            className="create-modal-browse-btn"
            disabled={recheckInFlight}
            onClick={() => void handleRecheck()}
          >
            {recheckInFlight ? "Re-checking…" : "Re-check now"}
          </button>
          {recheckError && <span className="create-modal-field-hint error">{recheckError}</span>}
          <span className="create-modal-field-hint">
            Task PRs are squash-merged, so the PR title becomes the commit message on main. Off: the
            title is the GitHub issue title, verbatim — if that isn't prefixed feat:/fix:/… ,
            release-please skips it and cuts no release. On: the worker writes a "type(scope):
            description" title for what it actually changed; an issue title that's already
            conventional is kept either way. Mullion turns this on automatically for a repo it
            detects using release-please — turning it off here sticks, even for that repo. Use
            "Re-check now" after the repo adopts release-please to pick up the change without
            waiting for a fresh install.
          </span>
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Auto-tag release</span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={autoTagRelease}
              onChange={(e) => setAutoTagRelease(e.target.checked)}
            />
            Trigger release-please automatically after a task's PR merges
          </label>
          <span className="create-modal-field-hint">
            Off by default — an unattended release trigger is an explicit opt-in. Requires the repo
            to have a release-please Actions workflow, AND "Merge on approve" above — a task's PR
            merging is what arms this; with merge-on-approve off, nothing ever does.
          </span>
        </label>
      )}
    </>
  );
}

export function CreateProjectModalSections(form: CreateProjectModalFormState) {
  return (
    <>
      <CreateProjectModalPlacementFields {...form} />
      <CreateProjectModalPathFields {...form} />
      <CreateProjectModalEditFields {...form} />
    </>
  );
}
