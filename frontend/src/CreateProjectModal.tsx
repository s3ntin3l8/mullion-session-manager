import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  HERMES_REVIEW_OPTION,
  hermesReviewerAvailable,
  withCurrentReviewAgent,
} from "./settings/agentOptions.js";
import { ProjectMultiSelect } from "./ui/ProjectMultiSelect.js";
import { FolderIcon, HostsIcon, BotIcon } from "./ui/icons.js";
import { api, ApiError, LOCAL_HOST_ID, MAX_HOST_CWDS, normalizeAgentId } from "./api/index.js";
import type {
  Host,
  HostCheckoutSuggestion,
  HostCwdsMeta,
  Launcher,
  PlacementConstraints,
  PreProvision,
  PlacementMode,
  PlacementPreview,
} from "./api/index.js";
import {
  PLACEMENT_CAPABILITIES,
  PLACEMENT_PLATFORMS,
  type PlacementCapability,
  type PlacementPlatform,
} from "../../src/shared/constants.js";
import { isAbsoluteHostPath } from "../../src/shared/host-path.js";
import { useAsyncData } from "./hooks/useAsyncData.js";
import { useDashboardStore } from "./store/index.js";
import { Dropdown, TextInput } from "./ui/primitives.js";
import {
  PLATFORM_LABELS,
  CAPABILITY_LABELS,
  sameIds,
  normalizeHostPaths,
  sameHostPaths,
  slugifyProjectName,
  trailingSegment,
} from "./createProjectModalUtils.js";
import { BrowseButton, FolderPicker } from "./FolderPicker.js";
import { Modal } from "./ui/Modal.js";
import { COARSE_POINTER_QUERY } from "./lib/layoutTier.js";
import { hostOptionLabel } from "./hostStatus.js";

// Empty string represents "unset" (fall through to the next precedence
// tier) in the Dropdown below, which is string-only — converted to/from
// `null` at the CreateProjectModal boundary.
const UNSET_AGENT = "";

// The one 400 `code` (see project-dir.ts / projects.ts) that unlocks the
// "Create folder" affordance below — every other code (parent missing, path
// is a file, symlink, permission denied, remote-host-unsupported) is a dead
// end shown as plain error text, deliberately: offering to build a
// directory tree for a typo'd path is exactly what leaf-only creation is
// meant to prevent.
const CREATE_DIR_CODE = "PROJECT_DIR_MISSING";

// Issue #2231 — the repo already has a project (409). Offers attaching this
// checkout to it, or retrying with `allowDuplicate`.
const DUPLICATE_CODE = "DUPLICATE_PROJECT";

interface CreateProjectModalProps {
  onClose: () => void;
  // `hostId` is only ever passed to `onCreate` in "create" mode (see the
  // host selector below) — a project's host can't change after creation
  // (issue #26: cwd is host-specific), so "edit" callers ignore it.
  // `devServerUrl` is the reverse: only ever meaningful in "edit" mode (see
  // the field below) — `null` clears a previously-set value, `undefined`
  // (create mode) means "not applicable, ignore this argument".
  //
  // A single options object rather than positional params: `createDir`/
  // `gitInit` (confirm-first directory creation) made an already-six-deep
  // positional list untenable.
  onCreate: (values: {
    name: string;
    cwd: string;
    hostId?: string;
    devServerUrl?: string | null;
    // Phase 6 Task Master (6.5/#218) — agent-selection precedence tiers 2
    // (defaultAgent) and the review agent's only tier (defaultReviewAgent).
    // Edit mode only, same "not applicable in create mode" framing as
    // devServerUrl above.
    defaultAgent?: string | null;
    defaultReviewAgent?: string | null;
    // Merge-on-approve / auto-approve — per-project only, no install-wide
    // tier, same edit-mode-only framing as the two fields above. `null`/
    // `false` both mean off; the modal always sends a plain boolean.
    mergeOnApprove?: boolean | null;
    autoApprove?: boolean | null;
    // #2110 — a "coordinator" project: its sessions may start child sessions
    // in other projects. Per-project, edit-mode only, off by default.
    allowCrossProjectSpawn?: boolean | null;
    // #2123 / #2124 — which projects a coordinator reaches (empty = all) and
    // whether this project takes children from other projects' coordinators.
    crossProjectTargets?: number[] | null;
    acceptsChildrenFrom?: "any" | "listed" | "none" | null;
    acceptsChildrenFromList?: number[] | null;
    // #2270 — whether other projects' coordinators may message a running session here.
    acceptsMessagesFrom?: "any" | "listed" | "none" | null;
    acceptsMessagesFromList?: number[] | null;
    // #756 — per-project override of the auto-return round cap. `null`
    // means "use the install default" — the modal sends `null` when the
    // field is left blank, never `0` (the API rejects a cap below 1).
    maxAutoReturnRounds?: number | null;
    // #761 — per-project only, no install-wide tier, same edit-mode-only
    // framing as mergeOnApprove/autoApprove above.
    conventionalCommitTitles?: boolean | null;
    // #744 — per-project only, no install-wide tier, same posture as
    // conventionalCommitTitles above.
    autoTagRelease?: boolean | null;
    // Confirm-first directory creation — only ever sent once the user has
    // clicked "Create folder" below, in response to a PROJECT_DIR_MISSING
    // rejection. `gitInit` only has an effect when `createDir` is also set.
    createDir?: boolean;
    gitInit?: boolean;
    // Issue #2231 — set on the retry after a 409 DUPLICATE_PROJECT.
    allowDuplicate?: boolean;
    // Issue #1726 / roadmap 8.12 — the placement mode. Sent in BOTH modes:
    // on create it rides the same opts bag as createDir/gitInit, and on
    // edit it is a plain patch field. `undefined` means "not applicable"
    // (the create path passes it through, the edit path patches it).
    placement?: PlacementMode;
    // Issue #1951 follow-up — where this project's checkout lives on OTHER
    // hosts (`projects.hostCwds`). Edit mode only, and only present when the
    // map actually changed: the API's PATCH REPLACES the whole map, so
    // `undefined` ("leave it alone") must stay distinguishable from `{}`
    // ("it lives nowhere else").
    hostCwds?: Record<string, string>;
    // Issue #2241 — the placement steering flags. Edit mode only, and only
    // present when they changed (a PATCH replaces them wholesale).
    placementConstraints?: PlacementConstraints;
    // Checkouts to clone ahead of the first placement. Edit mode only, and
    // only present when changed.
    preProvision?: PreProvision;
  }) => Promise<{ dirCreated?: boolean; gitInitialized?: boolean } | undefined>;
  // Phase 4d: this same modal doubles as "Edit project" (kebab menu on a
  // project row), pre-filled with the project's current name/cwd — a
  // project has no edit surface otherwise. `onCreate` still fires with
  // (name, cwd) either way; the caller decides create vs. update.
  mode?: "create" | "edit";
  initialName?: string;
  initialPath?: string;
  // Issue #28 — pre-fills the dev-server field, edit mode only (a brand-new
  // project has nothing running yet to point this at).
  initialDevServerUrl?: string | null;
  // Issue #28 phase 7 — a port the backend spotted in a running dock
  // session's own startup banner. Only ever offered as a one-click
  // suggestion (see the button below); never written into `devServerUrl`
  // without the user clicking it, even when this prop changes underneath
  // an already-open modal.
  detectedDevServerPort?: string | null;
  // Registered hosts (issue #26) — the selector only renders in "create"
  // mode, and only once a remote host actually exists, so a single-host
  // deployment sees no extra UI at all.
  hosts?: Host[];
  // Phase 6 Task Master (6.5/#218) — edit mode only. `projectId` is needed
  // to fetch this project's own detected agent launchers for the two
  // dropdowns below; a brand-new project has no launchers detected yet.
  projectId?: number;
  initialDefaultAgent?: string | null;
  initialDefaultReviewAgent?: string | null;
  initialMergeOnApprove?: boolean | null;
  initialAutoApprove?: boolean | null;
  initialAllowCrossProjectSpawn?: boolean | null;
  initialCrossProjectTargets?: number[] | null;
  initialAcceptsChildrenFrom?: "any" | "listed" | "none" | null;
  initialAcceptsChildrenFromList?: number[] | null;
  initialAcceptsMessagesFrom?: "any" | "listed" | "none" | null;
  initialAcceptsMessagesFromList?: number[] | null;
  initialMaxAutoReturnRounds?: number | null;
  initialConventionalCommitTitles?: boolean | null;
  initialAutoTagRelease?: boolean | null;
  // Issue #1726 / roadmap 8.12 — the project's placement mode. Defaults to
  // "pinned", which is every existing project's mode (and the column's
  // default), so a project opened without this prop behaves exactly as
  // before.
  initialPlacement?: PlacementMode;
  // Issue #2241 — the project's steering flags. Absent = none (any platform,
  // no burst hosts).
  initialPlacementConstraints?: PlacementConstraints;
  // Which hosts get a Mullion-managed clone ahead of the first placement.
  initialPreProvision?: PreProvision;
  // Issue #1951 follow-up — edit mode only. The project's own host (its path
  // is `initialPath`, so it never gets a row of its own) and the per-host
  // paths it already has on others.
  projectHostId?: string;
  initialHostCwds?: Record<string, string>;
  // Issue #2090 — which of those paths were auto-detected (not yet saved by
  // an operator): they carry an "auto-detected" badge, and saving the dialog
  // acknowledges them.
  initialHostCwdsMeta?: HostCwdsMeta;
  // #3071 — "embedded": the form fills the surface it is rendered in (the
  // New session launcher's body) with a Back control, instead of opening a
  // dialog over it. `onClose` is then "back".
  surface?: "modal" | "embedded";
  // #3244 — content shown first in the form's body, above its fields (the
  // launcher's "Choose from N discovered repositories" row).
  lead?: ReactNode;
}

export function CreateProjectModal({
  onClose,
  onCreate,
  mode = "create",
  initialName = "",
  initialPath = "",
  hosts = [],
  projectId,
  initialDefaultAgent = null,
  initialDefaultReviewAgent = null,
  initialMergeOnApprove = null,
  initialAutoApprove = null,
  initialAllowCrossProjectSpawn = null,
  initialCrossProjectTargets = null,
  initialAcceptsChildrenFrom = null,
  initialAcceptsChildrenFromList = null,
  initialAcceptsMessagesFrom = null,
  initialAcceptsMessagesFromList = null,
  initialMaxAutoReturnRounds = null,
  initialConventionalCommitTitles = null,
  initialAutoTagRelease = null,
  initialPlacement = "pinned",
  initialPlacementConstraints,
  initialPreProvision = "none",
  projectHostId = LOCAL_HOST_ID,
  initialHostCwds = {},
  initialHostCwdsMeta,
  surface = "modal",
  lead,
}: CreateProjectModalProps) {
  const [path, setPath] = useState(initialPath);
  const [pickerPath, setPickerPath] = useState<string | null>(null);
  const projectRoot = useDashboardStore((s) => s.settings?.projectRoots[0]);
  // Issue #2901 — has the user taken the path into their own hands? Until
  // they do, the Display name drives it (see `handleNameInput`). The autofill
  // itself never sets this: it is the NAME that moved the path, not the user.
  const [pathEdited, setPathEdited] = useState(false);
  // True while the path in the field is one the Display name generated
  // ("<base>/<slug>"): the user asked for that folder by naming the project, so
  // adding the project creates it instead of failing with "does not exist".
  const [pathFromName, setPathFromName] = useState(false);
  const [name, setName] = useState(initialName);
  const [namePlaceholder, setNamePlaceholder] = useState("my-project");
  const [hostId, setHostId] = useState(LOCAL_HOST_ID);
  // Issue #1726 / roadmap 8.12 — the placement mode ("pinned" | "auto") and
  // the LIVE preview of where a new session would land. The preview is a
  // now-reading, not a promise: load moves between the preview and the
  // spawn, which is why the UI says "right now".
  const [placement, setPlacement] = useState<PlacementMode>(initialPlacement);
  // Issue #2241 — the steering flags being edited. An empty platform set = any.
  const [flagPlatforms, setFlagPlatforms] = useState<PlacementPlatform[]>(
    initialPlacementConstraints?.platform ?? [],
  );
  const [flagAllowBurst, setFlagAllowBurst] = useState(
    initialPlacementConstraints?.allowBurst ?? false,
  );
  const [flagCapabilities, setFlagCapabilities] = useState<PlacementCapability[]>(
    initialPlacementConstraints?.capabilities ?? [],
  );
  const [preProvision, setPreProvision] = useState<PreProvision>(initialPreProvision);
  const [preview, setPreview] = useState<PlacementPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Issue #1951 follow-up — the per-host paths being edited, keyed by host id.
  const [hostPaths, setHostPaths] = useState<Record<string, string>>(initialHostCwds);
  // Issue #2090 — clones of this project the primary found on the other hosts.
  // Purely advisory: a failed or slow lookup just means no "Detected" line.
  const [hostSuggestions, setHostSuggestions] = useState<HostCheckoutSuggestion[]>([]);
  const [defaultAgent, setDefaultAgent] = useState(initialDefaultAgent ?? UNSET_AGENT);
  const [defaultReviewAgent, setDefaultReviewAgent] = useState(
    initialDefaultReviewAgent ?? UNSET_AGENT,
  );
  const [mergeOnApprove, setMergeOnApprove] = useState(initialMergeOnApprove ?? false);
  const [autoApprove, setAutoApprove] = useState(initialAutoApprove ?? false);
  const [allowCrossProjectSpawn, setAllowCrossProjectSpawn] = useState(
    initialAllowCrossProjectSpawn ?? false,
  );
  const [crossProjectTargets, setCrossProjectTargets] = useState<number[]>(
    initialCrossProjectTargets ?? [],
  );
  const [acceptsChildrenFrom, setAcceptsChildrenFrom] = useState<"any" | "listed" | "none">(
    initialAcceptsChildrenFrom ?? "any",
  );
  const [acceptsChildrenFromList, setAcceptsChildrenFromList] = useState<number[]>(
    initialAcceptsChildrenFromList ?? [],
  );
  const [acceptsMessagesFrom, setAcceptsMessagesFrom] = useState<"any" | "listed" | "none">(
    initialAcceptsMessagesFrom ?? "none",
  );
  const [acceptsMessagesFromList, setAcceptsMessagesFromList] = useState<number[]>(
    initialAcceptsMessagesFromList ?? [],
  );
  // The other projects, for the pickers. The store is the one list of them.
  const allProjects = useDashboardStore((s) => s.projects);
  const otherProjects = useMemo(
    () =>
      allProjects
        .filter((p) => p.id !== projectId)
        .map((p) => ({ id: p.id, name: p.name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allProjects, projectId],
  );
  // String state, not number — an empty field means "use the install
  // default" (sent as `null`, never `0`/NaN), and a controlled number
  // input can't natively represent "no value typed yet" the way a string
  // one can.
  const [maxAutoReturnRounds, setMaxAutoReturnRounds] = useState(
    initialMaxAutoReturnRounds !== null && initialMaxAutoReturnRounds !== 0
      ? String(initialMaxAutoReturnRounds)
      : "",
  );
  // 0 means unlimited, which an empty field cannot say (empty = inherit), so
  // unlimited is its own checkbox rather than a magic number to type.
  const [unlimitedRounds, setUnlimitedRounds] = useState(initialMaxAutoReturnRounds === 0);
  const [conventionalCommitTitles, setConventionalCommitTitles] = useState(
    initialConventionalCommitTitles ?? false,
  );
  const [autoTagRelease, setAutoTagRelease] = useState(initialAutoTagRelease ?? false);
  const [agentLaunchers, setAgentLaunchers] = useState<Launcher[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{
    message: string;
    code?: string;
    existingProjectId?: number;
    existingName?: string;
    existingHostId?: string;
  } | null>(null);
  // The error block sits right under the path field, far above the Save
  // button on a tall edit form (Dev server and the rest are below it), so a
  // failed save used to look like nothing happened (issue #2082). Bring it
  // into view whenever a new error is set.
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);
  // Only rendered inside the PROJECT_DIR_MISSING confirm block below — it's
  // the only moment it has any effect, and a permanently-visible checkbox
  // that usually does nothing invites "why didn't it init?" reports.
  const [gitInit, setGitInit] = useState(false);
  // Distinct from `error`: the project WAS created successfully, but the
  // git-init the user asked for as part of that failed — a non-blocking
  // notice, not a rejected submit.
  const [gitInitFailed, setGitInitFailed] = useState(false);
  // Hermes review, PR #477 — a failed fetch used to leave both dropdowns
  // silently showing only "Use global default"/"None" with no indication
  // anything went wrong, and (independently) a saved defaultAgent that
  // wasn't among the currently-detected launchers had no matching <option>
  // at all — the <select> would then display its first option while state
  // still held the real, different value, misleading the user into thinking
  // "Use global default" was already selected.
  const [launchersLoadError, setLaunchersLoadError] = useState(false);
  const [launchersRetryToken, setLaunchersRetryToken] = useState(0);
  // Issue #1034 — the manual re-check affordance for release-please
  // detection. Distinct from `submitting` (the full save-submit spinner)
  // because the re-check is its own round-trip and can race with other
  // edits; a separate boolean keeps the Re-check button disabled until the
  // round trip resolves, without also blocking the rest of the modal.
  const [recheckInFlight, setRecheckInFlight] = useState(false);
  const [recheckError, setRecheckError] = useState<string | null>(null);
  const isEdit = mode === "edit";
  const pathInputRef = useRef<HTMLInputElement>(null);
  // #3287 — on a touch device, focusing the path field as Add project opens
  // brings the on-screen keyboard up at once and scrolls the form to the
  // field, past whatever leads it (the launcher's discovered-repositories
  // row). Decided once, as the form opens: a pointer change while it is open
  // must not pull focus into the field.
  const [coarseAtOpen] = useState(() => window.matchMedia(COARSE_POINTER_QUERY).matches);
  const remoteHosts = hosts.filter((h) => h.id !== LOCAL_HOST_ID);
  // Every registered host the project is NOT pinned to: those are the ones it
  // may also live on. (A remote-hosted project can also live on this machine.)
  const hostPathRows = hosts.filter((h) => h.id !== projectHostId);
  // Issue #2090 — ask the primary where this project already has a clone on the
  // other hosts, once the dialog is open on an existing project. Advisory only,
  // so a failure is silent.
  const lookupSuggestions = isEdit && projectId !== undefined && hostPathRows.length > 0;
  useEffect(() => {
    if (!lookupSuggestions || projectId === undefined) return;
    let cancelled = false;
    api
      .getHostSuggestions(projectId)
      .then((res) => {
        if (!cancelled) setHostSuggestions(res.hosts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [lookupSuggestions, projectId]);
  const autoDetectedHostIds = new Set(initialHostCwdsMeta?.auto ?? []);
  // The host's name for the preview line — the local host is "this machine"
  // in the UI (its API row is named "Local").
  const previewHostName = (id: string) =>
    id === LOCAL_HOST_ID ? "this machine" : (hosts.find((h) => h.id === id)?.name ?? id);
  // #741 — the install-wide review-agent default this project's own unset
  // option falls through to (TaskMasterSection's Default review agent),
  // shown in the "Use global default (…)" label below.
  const relaySettings = useDashboardStore((s) => s.settings?.reviewRelay);
  const globalDefaultReviewAgent =
    useDashboardStore((s) => s.settings?.taskMaster?.defaultReviewAgent) || "none";

  useAsyncData(
    () => {
      // Guarded by `enabled` below — `projectId` is always defined here.
      if (projectId === undefined) return Promise.reject(new Error("unreachable: no projectId"));
      return api.listProjectActions(projectId);
    },
    (launchers) => setAgentLaunchers(launchers.filter((l) => l.kind === "agent")),
    () => setLaunchersLoadError(true),
    [isEdit, projectId, launchersRetryToken],
    {
      enabled: isEdit && projectId !== undefined,
      // Clears a stale error from a previous fetch/retry before this one
      // resolves — same "reset then fetch" shape as SkillsPanel.tsx's own
      // fetchSkills effect.
      onStart: () => setLaunchersLoadError(false),
    },
  );

  // The placement PREVIEW — issue #1726 / roadmap 8.12.
  //
  // One question, two shapes: a project that exists is asked about by its
  // id, and a project that does not exist yet (this modal, in create mode) is
  // asked about with the would-be host and mode. Both go to the server's
  // ONE decision function, so the answer is what would actually happen.
  //
  // The mode asked about is the one the user PICKED, never the project's
  // stored one: turning the mode ON is the whole point of this control, so
  // asking the stored mode would answer the opposite of the question.
  useAsyncData(
    () => {
      if (isEdit && projectId !== undefined) return api.getPlacementPreview(projectId, placement);
      // Create mode: the host the project would be pinned to. The preview
      // only cares about the mode in this path, but the host travels along
      // so the server can fall back to it.
      return api.previewPlacement({ hostId, placement });
    },
    (result) => {
      setPreview(result);
      setPreviewError(null);
    },
    () => {
      setPreview(null);
      setPreviewError("could not read the placement preview");
    },
    [placement, isEdit, projectId, hostId],
    {
      enabled: placement === "auto",
      onStart: () => setPreviewError(null),
    },
  );

  // Deduped by the bare agent name (KNOWN_AGENTS-shaped) — a project can
  // define its own launcher with the same underlying binary as a detected
  // one (e.g. a custom .crs/actions.json override), and defaultAgent stores
  // only the bare name, not a launcher id.
  const agentOptions = Array.from(
    new Map(agentLaunchers.map((l) => [normalizeAgentId(l.id), l.title])).entries(),
  ).map(([value, label]) => ({ value, label }));

  // Ensures the <select>'s current value always has a matching <option> —
  // otherwise a saved value the fetch above didn't happen to return (a
  // detection miss, a load failure, or an agent since uninstalled) makes the
  // browser silently fall back to displaying the first option while state
  // still holds the real value underneath.
  function optionsWithCurrentValue(
    options: { value: string; label: string }[],
    current: string,
  ): { value: string; label: string }[] {
    if (current === UNSET_AGENT || options.some((o) => o.value === current)) return options;
    return withCurrentReviewAgent(options, current);
  }

  // Writes a path into the field, with the same bookkeeping a typed path
  // gets: the Display name's placeholder follows the path's trailing segment,
  // and a stale error / "Create folder" confirmation never survives a new
  // path.
  const applyPath = (value: string) => {
    setPath(value);
    setNamePlaceholder(trailingSegment(value));
    // A stale "Create folder" affordance (or git-init-failed notice) must
    // never apply to a newly typed path.
    setError(null);
    setGitInitFailed(false);
    setGitInit(false);
  };

  // A path the USER typed (or picked with Browse…): from here on the path is
  // theirs, and the Display name never touches it again (issue #2901).
  const handlePathInput = (value: string) => {
    setPathEdited(true);
    setPathFromName(false);
    applyPath(value);
  };

  // Issue #2901 — the Display name fills the path in: with the base project
  // folder prefilled, typing a name makes the path "<base>/<name>", so the
  // user does not retype the folder they already picked. The result is shown
  // in the path field itself, and can be overwritten there at any time.
  const handleNameInput = (value: string) => {
    setName(value);
    // Editing a project renames it; it never moves its checkout.
    if (isEdit) return;
    // The user took the path over — it is theirs now.
    if (pathEdited) return;
    // `initialPath` is this machine's base project folder (the user's
    // `projectRoots`); it says nothing about where a checkout lives on
    // another host.
    if (hostId !== LOCAL_HOST_ID) return;
    const base = initialPath.replace(/\/+$/, "");
    if (!base) return;
    const slug = slugifyProjectName(value);
    applyPath(slug ? `${base}/${slug}` : base);
    setPathFromName(Boolean(slug));
  };

  const browseHostId = isEdit ? projectHostId : hostId;
  const browse = () => setPickerPath(path.trim() || projectRoot?.trim() || "~");
  const closePicker = () => {
    setPickerPath(null);
    pathInputRef.current?.focus();
  };

  const confirm = async (opts?: { createDir?: boolean; allowDuplicate?: boolean }) => {
    if (submitting) return;
    // A name-generated path is created on add; a path the user typed or picked
    // is never created without the explicit "Create folder" confirmation.
    const createDir = Boolean(opts?.createDir) || (!isEdit && pathFromName);
    const trimmedPath = path.trim();
    if (!trimmedPath) {
      // Say why nothing was saved, rather than only moving focus (#2082).
      setError({ message: "Repository path is required." });
      pathInputRef.current?.focus();
      return;
    }
    const finalName = name.trim() || trailingSegment(trimmedPath);
    // Issue #1951 follow-up — only hosts that still exist are sent (the API
    // refuses the whole PATCH on an unknown host id), and only when the map
    // really changed, because PATCH replaces it.
    const knownHostIds = new Set(hostPathRows.map((h) => h.id));
    const editedHostPaths = normalizeHostPaths(
      Object.fromEntries(
        Object.entries(hostPaths).filter(([hostKey]) => knownHostIds.has(hostKey)),
      ),
    );
    if (isEdit) {
      const relative = Object.entries(editedHostPaths).find(([, v]) => !isAbsoluteHostPath(v));
      if (relative) {
        setError({
          message: `The path on ${previewHostName(relative[0])} must be absolute (start with "/" or a drive letter like "D:\\").`,
        });
        return;
      }
      if (Object.keys(editedHostPaths).length > MAX_HOST_CWDS) {
        setError({ message: `A project can list at most ${MAX_HOST_CWDS} other hosts.` });
        return;
      }
      if (
        acceptsMessagesFrom === "listed" &&
        !acceptsMessagesFromList.some((id) => otherProjects.some((p) => p.id === id))
      ) {
        setError({
          message: 'Pick at least one project to accept messages from, or choose "None".',
        });
        return;
      }
      if (
        acceptsChildrenFrom === "listed" &&
        !acceptsChildrenFromList.some((id) => otherProjects.some((p) => p.id === id))
      ) {
        setError({
          message: 'Pick at least one project to accept children from, or choose "None".',
        });
        return;
      }
    }
    // `hosts` starts empty in the store and stays empty when the host list
    // fails to load. Then NO entry is "known", every stored path would be
    // dropped as belonging to a vanished host, and a plain rename would PATCH
    // `hostCwds: {}` and silently wipe the map — with the rows hidden, so the
    // user never sees it. Without a host list there is nothing to compare
    // against: leave the map alone.
    //
    // Issue #2090 — an auto-detected path is acknowledged by SAVING the map, so
    // while any is still flagged the map is sent even when nothing was edited.
    const hostCwdsChanged =
      isEdit &&
      hosts.length > 0 &&
      // Only a flag for a host this dialog actually shows counts: one for a host
      // that was deleted (or that the project moved off) would otherwise send the
      // map on an unedited save, and every mapped host missing from the host list
      // reads as removed and declined.
      ([...autoDetectedHostIds].some((id) => knownHostIds.has(id)) ||
        !sameHostPaths(editedHostPaths, normalizeHostPaths(initialHostCwds)));
    // Issue #2241 — only a changed set of flags is sent.
    const flagsChanged =
      flagAllowBurst !== (initialPlacementConstraints?.allowBurst ?? false) ||
      flagPlatforms.join(",") !== (initialPlacementConstraints?.platform ?? []).join(",") ||
      flagCapabilities.join(",") !== (initialPlacementConstraints?.capabilities ?? []).join(",");
    const preProvisionChanged =
      JSON.stringify(preProvision) !== JSON.stringify(initialPreProvision);
    setSubmitting(true);
    setError(null);
    try {
      // Issue #2090 — PATCH replaces the whole map, and the dialog's copy is as
      // old as the moment it was opened. If the auto-detect sweep has added a
      // host since, that host is missing from what we are about to send and the
      // server would read it as REMOVED (and decline it). So before sending,
      // read the project again and keep any host it gained that the user did not
      // set themselves. A failed read just falls back to the dialog's own map.
      let hostCwdsToSend: Record<string, string> | undefined = hostCwdsChanged
        ? editedHostPaths
        : undefined;
      if (hostCwdsToSend && projectId !== undefined) {
        try {
          const latest = await api.getProject(projectId);
          for (const [hostKey, latestPath] of Object.entries(latest?.hostCwds ?? {})) {
            if (
              latestPath &&
              knownHostIds.has(hostKey) &&
              initialHostCwds[hostKey] === undefined &&
              !editedHostPaths[hostKey]
            ) {
              hostCwdsToSend = { ...hostCwdsToSend, [hostKey]: latestPath };
            }
          }
        } catch {
          // keep the dialog's own map
        }
      }
      const result = await onCreate({
        name: finalName,
        cwd: trimmedPath,
        hostId: isEdit ? undefined : hostId,
        defaultAgent: isEdit ? (defaultAgent === UNSET_AGENT ? null : defaultAgent) : undefined,
        defaultReviewAgent: isEdit
          ? defaultReviewAgent === UNSET_AGENT
            ? null
            : defaultReviewAgent
          : undefined,
        mergeOnApprove: isEdit ? mergeOnApprove : undefined,
        autoApprove: isEdit ? autoApprove : undefined,
        allowCrossProjectSpawn: isEdit ? allowCrossProjectSpawn : undefined,
        // Sent only when changed, so saving an unrelated field never rewrites them. An
        // empty target selection means "every project" (null on the wire).
        crossProjectTargets:
          isEdit &&
          allowCrossProjectSpawn &&
          !sameIds(crossProjectTargets, initialCrossProjectTargets)
            ? crossProjectTargets
            : undefined,
        acceptsChildrenFrom:
          isEdit && acceptsChildrenFrom !== (initialAcceptsChildrenFrom ?? "any")
            ? acceptsChildrenFrom
            : undefined,
        acceptsChildrenFromList:
          isEdit &&
          acceptsChildrenFrom === "listed" &&
          !sameIds(acceptsChildrenFromList, initialAcceptsChildrenFromList)
            ? acceptsChildrenFromList
            : undefined,
        acceptsMessagesFrom:
          isEdit && acceptsMessagesFrom !== (initialAcceptsMessagesFrom ?? "none")
            ? acceptsMessagesFrom
            : undefined,
        acceptsMessagesFromList:
          isEdit &&
          acceptsMessagesFrom === "listed" &&
          !sameIds(acceptsMessagesFromList, initialAcceptsMessagesFromList)
            ? acceptsMessagesFromList
            : undefined,
        maxAutoReturnRounds: isEdit
          ? unlimitedRounds
            ? 0
            : maxAutoReturnRounds.trim() === ""
              ? null
              : Number(maxAutoReturnRounds)
          : undefined,
        conventionalCommitTitles: isEdit ? conventionalCommitTitles : undefined,
        autoTagRelease: isEdit ? autoTagRelease : undefined,
        // Issue #1726 / roadmap 8.12 — the placement mode rides along in
        // both modes: on create it goes in the same opts bag as
        // createDir/gitInit, on edit it is a plain patch field.
        placement,
        ...(hostCwdsToSend ? { hostCwds: hostCwdsToSend } : {}),
        ...(isEdit && flagsChanged
          ? {
              placementConstraints: {
                platform: flagPlatforms,
                allowBurst: flagAllowBurst,
                capabilities: flagCapabilities,
              },
            }
          : {}),
        ...(isEdit && preProvisionChanged ? { preProvision } : {}),
        ...(createDir ? { createDir: true, gitInit } : {}),
        ...(opts?.allowDuplicate ? { allowDuplicate: true } : {}),
      });
      // `gitInitialized: false` alone is ambiguous — it also means "never
      // attempted" (the directory already existed, e.g. a concurrent
      // create between the initial 400 and this retry, so the backend
      // skips git init entirely). `dirCreated` disambiguates: git init only
      // ever runs when this request actually created the directory, so
      // `dirCreated && gitInitialized === false` is specifically "attempted
      // and failed".
      if (createDir && gitInit && result?.dirCreated && result.gitInitialized === false) {
        setSubmitting(false);
        setGitInitFailed(true);
        return;
      }
      // Reset before onClose rather than relying on the parent to unmount
      // this component synchronously — it usually does, but nothing here
      // should depend on that to avoid a stuck disabled button.
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      setError({
        message: err instanceof ApiError ? err.message : "Could not add project",
        code: err instanceof ApiError ? err.code : undefined,
        ...(err instanceof ApiError && err.code === DUPLICATE_CODE
          ? {
              existingProjectId: err.body?.existingProjectId as number | undefined,
              existingName: err.body?.existingName as string | undefined,
              existingHostId: err.body?.existingHostId as string | undefined,
            }
          : {}),
      });
    }
  };

  // Issue #2231 — "Add as checkout of <project>": record this path under the
  // existing project's host instead of creating a second project. Create mode
  // only, and only for a remote-or-other host than the project's own — the
  // server refuses the project's own host and says so.
  const attachToExisting = async () => {
    if (submitting || error?.existingProjectId === undefined) return;
    setSubmitting(true);
    try {
      await api.attachHostCheckout(error.existingProjectId, hostId, path.trim());
      void useDashboardStore
        .getState()
        .refreshProjects()
        .catch(() => {});
      setSubmitting(false);
      onClose();
    } catch (err) {
      setSubmitting(false);
      setError({ message: err instanceof ApiError ? err.message : "Could not add checkout" });
    }
  };

  // Issue #1034 — manual re-check of release-please detection. Edit-mode
  // only: there's no project row to re-check before the project exists.
  // Refetches the project list on success so the sidebar/GitHubPanel see
  // the new `conventionalCommitTitles` value without needing a separate
  // store-update call from this component (the sidebar's own edit-modal
  // caller already does this through updateProject's refreshProjects
  // fire-and-forget; a direct call here covers the case where the user
  // opens the modal from elsewhere — Settings, the kebab menu, etc.).
  const handleRecheck = async () => {
    if (projectId === undefined) return;
    setRecheckInFlight(true);
    setRecheckError(null);
    try {
      await api.recheckReleasePlease(projectId);
      void useDashboardStore
        .getState()
        .refreshProjects()
        .catch(() => {});
    } catch (err) {
      console.debug("[CreateProjectModal] release-please recheck failed", err);
      setRecheckError(
        err instanceof ApiError ? err.message : "Could not re-check release-please status",
      );
    } finally {
      setRecheckInFlight(false);
    }
  };

  return (
    <Modal
      surface={surface}
      // Embedded, Back and Escape wait for a create or save in flight, as its
      // Cancel does. (The dialog keeps its existing close behaviour.)
      closeDisabled={surface === "embedded" && submitting}
      onClose={onClose}
      icon={<FolderIcon size={16} />}
      title={isEdit ? "Edit project" : "Add project"}
      subtitle={
        isEdit ? "Update this project's name or path." : "Point Mullion at a local repository."
      }
      // The repository path is the field the dialog exists to fill in, so
      // it takes initial focus rather than the close button the focus trap
      // would otherwise pick (it comes first in DOM order). Not when adding
      // under a coarse pointer (#3287): the close (or Back) button takes it,
      // the keyboard stays down and the view opens at its top. The launcher
      // then hands focus to its discovered-repositories row when it shows.
      initialFocusRef={coarseAtOpen && !isEdit ? undefined : pathInputRef}
      footer={
        <>
          <span className="create-modal-footer-hint">
            {isEdit
              ? "Already-open sessions keep their current directory until restarted."
              : "Mullion will scan for launchers & tasks after adding."}
          </span>
          {gitInitFailed ? (
            <button className="create-modal-submit" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              <button className="create-modal-cancel" disabled={submitting} onClick={onClose}>
                Cancel
              </button>
              <button
                className="create-modal-submit"
                disabled={submitting}
                onClick={() => void confirm()}
              >
                {submitting
                  ? isEdit
                    ? "Saving…"
                    : "Adding…"
                  : isEdit
                    ? "Save changes"
                    : "Add project"}
              </button>
            </>
          )}
        </>
      }
    >
      {lead}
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

      {/* Issue #2241 — steering flags: where Auto may place this project's
              work. Edit mode only. A task's Platform:/Host: line overrides
              them, and they only bite on automatic placement. */}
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
                : `Only ${flagPlatforms.join(" or ")} hosts can be chosen for a launch. This project is pinned to its own host, so the flag does not steer untargeted launches.`}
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
            unless this is on. A task's Platform:/Host: line overrides the platform and burst flags.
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
            A host known to lack a needed capability is never used for a targeted launch or a task's
            Platform:/Host: line
            {placement === "auto" ? ", nor by automatic placement" : ""}. A host that has not
            reported its capabilities is still tried.
          </span>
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
          <span className="create-modal-field-hint">
            A git project is cloned onto a host the first time something is placed there.
            Pre-provision clones it ahead of time, when the host is online. Needs the host's
            projects roots.
          </span>
        </fieldset>
      )}

      {/* Issue #1951 follow-up — where the project's checkout lives on the
              OTHER hosts. This is what makes a host a candidate at all, for
              automatic placement and for an explicit "spawn on this host /
              platform": a session runs in a directory, so a host with no
              path here is never chosen. Edit mode only — a brand-new project
              exists on exactly one host. */}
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
                placeholder="not on this host"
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
            Absolute path of this project's checkout on each host. A host with no path here is never
            chosen to run its sessions — automatically or when a session asks for a host or
            platform. The checkout must already exist there.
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
        <label className="create-modal-field">
          <span className="create-modal-field-label">Merge on approve</span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={mergeOnApprove}
              onChange={(e) => setMergeOnApprove(e.target.checked)}
            />
            Merge a task's PR automatically once it's approved
          </label>
          <span className="create-modal-field-hint">
            Approving a task requests a merge; it lands once GitHub's checks are green and the
            branch is up to date. Off by default — approving still just opens the PR otherwise.
          </span>
        </label>
      )}

      {isEdit && (
        <label className="create-modal-field">
          <span className="create-modal-field-label">Auto-approve</span>
          <label className="create-modal-dir-confirm-checkbox">
            <input
              type="checkbox"
              checked={autoApprove}
              onChange={(e) => setAutoApprove(e.target.checked)}
            />
            Approve a task automatically on a clean review and green CI
          </label>
          <span className="create-modal-field-hint">
            Needs a review agent configured above — no review agent means no verdict, so a task
            never auto-approves. Combined with merge on approve, a task can go from claimed to
            merged with no human click.
          </span>
        </label>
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
            review&apos;s suggestions never count. Blank uses the install default (Settings → Task
            Master); tick Unlimited (or type 0) for no cap.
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
    </Modal>
  );
}
