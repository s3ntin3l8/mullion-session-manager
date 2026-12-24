import { useCallback, useEffect, useMemo, useState } from "react";
import type { Host, Task } from "../api/index.js";
import { hasRemoteHosts } from "../lib/hostBadge.js";
import {
  STORAGE_KEYS,
  readBool,
  readJSON,
  readString,
  removeItem,
  writeBool,
  writeJSON,
  writeString,
} from "../lib/persistedState.js";
import { isAwaitingMerge } from "./awaitingMerge.js";
import {
  NO_EPIC,
  agentOptions,
  areaKeyOf,
  epicOptions,
  facetTasks,
  NO_HOST,
  hostFilterLabel,
  isFacetsSetting,
  isQuickView,
  isWaitKind,
  noEpicCount,
  quickViewCounts,
  titleOptions,
  typeKeyOf,
  unblockCounts,
} from "./taskFilters.js";
import type { FacetsSetting, QuickView, TaskFilters } from "./taskFilters.js";
import type { TaskWaitKind } from "../../../src/shared/types.js";
import { isCardDensity, isGroupBy } from "./taskLanes.js";
import { readChosenView, readViewFilters, writeChosenView } from "./savedViews.js";
import { QUEUE_ORDER, readTaskSort } from "../tasksBoard.js";
import type { TaskSort } from "../tasksBoard.js";
import { isPlainObject } from "../../../src/shared/is-plain-object.js";
import type { SavedTaskView } from "../../../src/shared/saved-task-views.js";
import { LOCAL_HOST_ID } from "../../../src/shared/constants.js";
import type { CardDensity, GroupBy } from "./taskLanes.js";

const NO_SESSIONS: Array<{ id: number; resolvedHostId: string }> = [];
const NO_HOSTS: Host[] = [];
const NO_STRINGS: string[] = [];
const MAX_RECENT_PROJECTS = 5;
const ALL_LOADED = { projects: true, epics: true, hosts: true };

function stringArray(raw: unknown): string[] | null {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : null;
}

interface Initial {
  view: QuickView;
  epicKeys: string[];
  /** The legacy (pre-#2840) keys were the source of `view` or `epicKeys`. */
  migrated: boolean;
}

// The old board kept "Blocked only", "Awaiting merge" and the "Phase" select as
// three separate keys. They are now one quick view and the epic filter. Read the
// new keys first; fall back to the legacy ones only when a new key is unset, so a
// user with any saved filter sees the equivalent state after upgrading.
function readInitial(): Initial {
  const storedView = readString(STORAGE_KEYS.taskQuickView, "");
  let view: QuickView = isQuickView(storedView) ? storedView : "all";
  let migrated = false;
  if (!isQuickView(storedView)) {
    if (readBool(STORAGE_KEYS.taskAwaitingMergeOnly, false)) {
      view = "awaiting-merge";
      migrated = true;
    } else if (readBool(STORAGE_KEYS.taskBlockedOnlyFilter, false)) {
      view = "blocked";
      migrated = true;
    }
  }
  let epicKeys = stringArray(readJSON<unknown>(STORAGE_KEYS.taskEpicFilter, null));
  if (epicKeys === null) {
    const legacy = readString(STORAGE_KEYS.taskParentFilter, "");
    epicKeys = legacy === "" ? [] : [legacy];
    if (legacy !== "") migrated = true;
  }
  return { view, epicKeys, migrated };
}

/**
 * The board's filter state: every filter dimension, persisted where the old board
 * persisted it, plus the derived lists the bar, the facets panel and the board need.
 * `visibleTasks` is what the columns render; `tasks` itself must stay the store's
 * full list (see taskFilters.ts on reorder safety).
 */
export function useTaskFilters(
  tasks: Task[],
  projects: Array<{ id: number }>,
  // The project the right sidebar follows (store.followedProjectId), or null.
  followedProjectId: number | null = null,
  // For the host facet: the worker session of a task names its host.
  sessions: Array<{ id: number; resolvedHostId: string }> = NO_SESSIONS,
  hosts: Host[] = NO_HOSTS,
  // Until a list has loaded, an id it lacks is not yet a deleted one.
  loaded = ALL_LOADED,
) {
  // Read once; the migration's writes happen in the effect below, not in render.
  const [initial] = useState(readInitial);
  const [selectedProjectIds, setSelectedProjectIds] = useState<number[]>(() => {
    const raw = readJSON<unknown>(STORAGE_KEYS.taskProjectFilter, []);
    return Array.isArray(raw) ? raw.filter((x): x is number => typeof x === "number") : [];
  });
  // #2858 — while on, the project filter is exactly the followed project and the saved
  // selection above is left alone, so turning it off brings that selection back.
  const [followSidebar, setFollowSidebarState] = useState(() =>
    readBool(STORAGE_KEYS.taskFollowSidebar, false),
  );
  const [recentProjectIds, setRecentProjectIds] = useState<number[]>(() => {
    const raw = readJSON<unknown>(STORAGE_KEYS.taskRecentProjects, []);
    return Array.isArray(raw) ? raw.filter((x): x is number => typeof x === "number") : [];
  });
  const [view, setViewState] = useState<QuickView>(initial.view);
  const [selectedEpicKeys, setSelectedEpicKeys] = useState<string[]>(initial.epicKeys);
  const [selectedAgents, setSelectedAgents] = useState<string[]>(
    () => stringArray(readJSON<unknown>(STORAGE_KEYS.taskAgentFilter, [])) ?? [],
  );
  const [selectedHosts, setSelectedHosts] = useState<string[]>(
    () => stringArray(readJSON<unknown>(STORAGE_KEYS.taskHostFilter, [])) ?? [],
  );
  const [selectedWaitKinds, setSelectedWaitKinds] = useState<TaskWaitKind[]>(() =>
    (stringArray(readJSON<unknown>(STORAGE_KEYS.taskWaitFilter, [])) ?? []).filter(isWaitKind),
  );
  const [selectedTypes, setSelectedTypes] = useState<string[]>(
    () => stringArray(readJSON<unknown>(STORAGE_KEYS.taskTypeFilter, [])) ?? [],
  );
  const [selectedAreas, setSelectedAreas] = useState<string[]>(
    () => stringArray(readJSON<unknown>(STORAGE_KEYS.taskAreaFilter, [])) ?? [],
  );
  const [unblocking, setUnblockingState] = useState(() =>
    readBool(STORAGE_KEYS.taskUnblocking, false),
  );
  // #4226 — the saved view chosen on this browser.
  const [chosen, setChosen] = useState(readChosenView);
  const [text, setText] = useState(() => chosen?.text ?? "");
  const pinned = chosen?.filters;
  const [hideDone, setHideDone] = useState(() => readBool(STORAGE_KEYS.taskHideDone, false));
  const [showArchived, setShowArchived] = useState(() =>
    readBool(STORAGE_KEYS.taskShowArchived, false),
  );
  const [facets, setFacetsState] = useState<FacetsSetting>(() => {
    const raw = readString(STORAGE_KEYS.taskFacets, "");
    return isFacetsSetting(raw) ? raw : "off";
  });

  // #2841 — display preferences, not filters: how the columns are grouped into lanes
  // and how roomy a card is. Neither narrows the board.
  const [groupBy, setGroupByState] = useState<GroupBy>(() => {
    const raw = readString(STORAGE_KEYS.taskGroupBy, "");
    return isGroupBy(raw) ? raw : "none";
  });
  // What is shown only, never the stored order, so not a filter either.
  const [sort, setSortState] = useState<TaskSort>(() => {
    const raw = readJSON<unknown>(STORAGE_KEYS.taskSort, null);
    return isPlainObject(raw) ? readTaskSort(raw.by, raw.dir) : QUEUE_ORDER;
  });
  const [density, setDensityState] = useState<CardDensity>(() => {
    const raw = readString(STORAGE_KEYS.taskDensity, "");
    return isCardDensity(raw) ? raw : "compact";
  });

  // One-time migration of the legacy keys: write the new ones, drop the old ones.
  useEffect(() => {
    if (!initial.migrated) return;
    writeString(STORAGE_KEYS.taskQuickView, initial.view);
    writeJSON(STORAGE_KEYS.taskEpicFilter, initial.epicKeys);
    removeItem(STORAGE_KEYS.taskBlockedOnlyFilter);
    removeItem(STORAGE_KEYS.taskAwaitingMergeOnly);
    removeItem(STORAGE_KEYS.taskParentFilter);
  }, [initial]);
  useEffect(() => {
    writeBool(STORAGE_KEYS.taskHideDone, hideDone);
  }, [hideDone]);
  useEffect(() => {
    writeBool(STORAGE_KEYS.taskShowArchived, showArchived);
  }, [showArchived]);
  useEffect(() => {
    writeChosenView(chosen && { ...chosen, text });
  }, [chosen, text]);

  // Ids and keys of things that have since vanished (a deleted project, an epic whose
  // last child was re-parented) are dropped here rather than left to blank the board
  // with no visible way back. Derived, never written back: a project that reappears
  // keeps its saved selection.
  const knownProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  // Following only counts while there is a followed project that still exists (none
  // before a project loads, or on phone while no panel has focus); otherwise the saved selection applies as if the
  // option were off, so there is never a "following nothing" state.
  const followedId =
    followedProjectId !== null && knownProjectIds.has(followedProjectId) ? followedProjectId : null;
  const followActive = followSidebar && followedId !== null;
  const activeProjectIds = useMemo(
    () =>
      followActive && followedId !== null
        ? [followedId]
        : selectedProjectIds.filter(
            (id) => knownProjectIds.has(id) || pinned?.projectIds.includes(id),
          ),
    [followActive, followedId, selectedProjectIds, knownProjectIds, pinned],
  );
  const allEpicOpts = useMemo(() => epicOptions(tasks), [tasks]);
  const allNoEpic = useMemo(() => noEpicCount(tasks), [tasks]);
  const activeEpicKeys = useMemo(
    () =>
      selectedEpicKeys.filter(
        (k) =>
          (k === NO_EPIC && allNoEpic > 0) ||
          allEpicOpts.some((o) => o.key === k) ||
          pinned?.epicKeys.includes(k),
      ),
    [selectedEpicKeys, allEpicOpts, allNoEpic, pinned],
  );
  // The `all*` lists are every value on any task: what a saved selection is checked
  // against. The options the menus show are narrowed by `facetTasks` below.
  const allAgentOpts = useMemo(() => agentOptions(tasks), [tasks]);
  const activeAgents = useMemo(
    () =>
      selectedAgents.filter(
        (a) => allAgentOpts.some((o) => o.value === a) || pinned?.agents.includes(a),
      ),
    [selectedAgents, allAgentOpts, pinned],
  );

  // Unlike the other facets, a saved host that no longer exists is NOT dropped: it
  // matches nothing and stays removable until the user resets filters. With no remote
  // host registered the facet is hidden, so the saved selection is ignored too.
  const remoteHosts = hasRemoteHosts(hosts);
  const activeHosts = useMemo(() => {
    if (remoteHosts) return selectedHosts;
    const kept = selectedHosts.filter((h) => pinned?.hosts.includes(h));
    return kept.length > 0 ? kept : NO_STRINGS;
  }, [remoteHosts, selectedHosts, pinned]);

  // A token's text: the host's name, or the bare id once the host is gone.
  const hostLabel = useCallback((id: string) => hostFilterLabel(id, hosts), [hosts]);

  const allTypeOpts = useMemo(() => titleOptions(tasks, typeKeyOf), [tasks]);
  const allAreaOpts = useMemo(() => titleOptions(tasks, areaKeyOf), [tasks]);
  const activeTypes = useMemo(
    () =>
      selectedTypes.filter(
        (v) => allTypeOpts.some((o) => o.value === v) || pinned?.types.includes(v),
      ),
    [selectedTypes, allTypeOpts, pinned],
  );
  const activeAreas = useMemo(
    () =>
      selectedAreas.filter(
        (v) => allAreaOpts.some((o) => o.value === v) || pinned?.areas.includes(v),
      ),
    [selectedAreas, allAreaOpts, pinned],
  );
  const unblocks = useMemo(() => unblockCounts(tasks), [tasks]);

  const filters: TaskFilters = useMemo(
    () => ({
      projectIds: activeProjectIds,
      view,
      epicKeys: activeEpicKeys,
      agents: activeAgents,
      hosts: activeHosts,
      waitKinds: selectedWaitKinds,
      types: activeTypes,
      areas: activeAreas,
      unblocking,
      text,
      showArchived,
    }),
    [
      activeProjectIds,
      view,
      activeEpicKeys,
      activeAgents,
      activeHosts,
      selectedWaitKinds,
      activeTypes,
      activeAreas,
      unblocking,
      text,
      showArchived,
    ],
  );

  const {
    scoped,
    visible: visibleTasks,
    ...facetOptions
  } = useMemo(
    () => facetTasks(tasks, filters, { sessions, hosts, unblocks, epics: allEpicOpts }),
    [tasks, filters, sessions, hosts, unblocks, allEpicOpts],
  );
  const counts = useMemo(() => quickViewCounts(scoped), [scoped]);
  // Done tasks Clear done would drop that still have an open PR (in the project filter),
  // surfaced in its confirmation.
  const awaitingMergeCount = useMemo(
    () =>
      tasks.filter(
        (t) =>
          isAwaitingMerge(t) &&
          (activeProjectIds.length === 0 || activeProjectIds.includes(t.projectId)),
      ).length,
    [tasks, activeProjectIds],
  );

  const setView = useCallback((next: QuickView) => {
    setViewState(next);
    writeString(STORAGE_KEYS.taskQuickView, next);
  }, []);
  const setFollowSidebar = useCallback((next: boolean) => {
    setFollowSidebarState(next);
    writeBool(STORAGE_KEYS.taskFollowSidebar, next);
  }, []);
  // Any explicit project choice ends following and keeps what the picker was showing.
  const setProjectIds = useCallback(
    (ids: number[]) => {
      setSelectedProjectIds(ids);
      writeJSON(STORAGE_KEYS.taskProjectFilter, ids);
      setFollowSidebar(false);
    },
    [setFollowSidebar],
  );
  const toggleProject = useCallback(
    (id: number) => {
      const next = activeProjectIds.includes(id)
        ? activeProjectIds.filter((p) => p !== id)
        : [...activeProjectIds, id];
      setProjectIds(next);
      if (next.includes(id)) {
        const recent = [id, ...recentProjectIds.filter((p) => p !== id)].slice(
          0,
          MAX_RECENT_PROJECTS,
        );
        setRecentProjectIds(recent);
        writeJSON(STORAGE_KEYS.taskRecentProjects, recent);
      }
    },
    [activeProjectIds, recentProjectIds, setProjectIds],
  );
  const setEpicKeys = useCallback((keys: string[]) => {
    setSelectedEpicKeys(keys);
    writeJSON(STORAGE_KEYS.taskEpicFilter, keys);
  }, []);
  const toggleEpic = useCallback(
    (key: string) => {
      const next = activeEpicKeys.includes(key)
        ? activeEpicKeys.filter((k) => k !== key)
        : [...activeEpicKeys, key];
      setEpicKeys(next);
    },
    [activeEpicKeys, setEpicKeys],
  );
  const setAgents = useCallback((next: string[]) => {
    setSelectedAgents(next);
    writeJSON(STORAGE_KEYS.taskAgentFilter, next);
  }, []);
  const setWaitKinds = useCallback((next: TaskWaitKind[]) => {
    setSelectedWaitKinds(next);
    writeJSON(STORAGE_KEYS.taskWaitFilter, next);
  }, []);
  const setTypes = useCallback((next: string[]) => {
    setSelectedTypes(next);
    writeJSON(STORAGE_KEYS.taskTypeFilter, next);
  }, []);
  const setAreas = useCallback((next: string[]) => {
    setSelectedAreas(next);
    writeJSON(STORAGE_KEYS.taskAreaFilter, next);
  }, []);
  const toggleAgent = useCallback(
    (value: string) => {
      const next = activeAgents.includes(value)
        ? activeAgents.filter((a) => a !== value)
        : [...activeAgents, value];
      setAgents(next);
    },
    [activeAgents, setAgents],
  );
  const setHosts = useCallback((next: string[]) => {
    setSelectedHosts(next);
    writeJSON(STORAGE_KEYS.taskHostFilter, next);
  }, []);
  const toggleHost = useCallback(
    (value: string) =>
      setHosts(
        activeHosts.includes(value)
          ? activeHosts.filter((h) => h !== value)
          : [...activeHosts, value],
      ),
    [activeHosts, setHosts],
  );
  const toggleWaitKind = useCallback(
    (value: TaskWaitKind) => {
      const next = selectedWaitKinds.includes(value)
        ? selectedWaitKinds.filter((k) => k !== value)
        : [...selectedWaitKinds, value];
      setWaitKinds(next);
    },
    [selectedWaitKinds, setWaitKinds],
  );
  const toggleType = useCallback(
    (value: string) => {
      const next = activeTypes.includes(value)
        ? activeTypes.filter((v) => v !== value)
        : [...activeTypes, value];
      setTypes(next);
    },
    [activeTypes, setTypes],
  );
  const toggleArea = useCallback(
    (value: string) => {
      const next = activeAreas.includes(value)
        ? activeAreas.filter((v) => v !== value)
        : [...activeAreas, value];
      setAreas(next);
    },
    [activeAreas, setAreas],
  );
  const setUnblocking = useCallback((next: boolean) => {
    setUnblockingState(next);
    writeBool(STORAGE_KEYS.taskUnblocking, next);
  }, []);
  const setFacets = useCallback((next: FacetsSetting) => {
    setFacetsState(next);
    writeString(STORAGE_KEYS.taskFacets, next);
  }, []);
  const setGroupBy = useCallback((next: GroupBy) => {
    setGroupByState(next);
    writeString(STORAGE_KEYS.taskGroupBy, next);
  }, []);
  const setSort = useCallback((next: TaskSort) => {
    setSortState(next);
    writeJSON(STORAGE_KEYS.taskSort, next);
  }, []);
  const setDensity = useCallback((next: CardDensity) => {
    setDensityState(next);
    writeString(STORAGE_KEYS.taskDensity, next);
  }, []);
  // Everything that narrows the board, but not the display settings (hide done, archived,
  // facets), which are preferences rather than filters.
  const clearFilters = useCallback(() => {
    setProjectIds([]);
    setViewState("all");
    writeString(STORAGE_KEYS.taskQuickView, "all");
    setEpicKeys([]);
    setAgents([]);
    setHosts([]);
    setWaitKinds([]);
    setTypes([]);
    setAreas([]);
    setUnblocking(false);
    setText("");
  }, [
    setProjectIds,
    setEpicKeys,
    setAgents,
    setHosts,
    setWaitKinds,
    setTypes,
    setAreas,
    setUnblocking,
  ]);

  // Replaces the whole filter state, the grouping, the sort and Hide Done with the view's.
  const applyView = useCallback(
    (saved: SavedTaskView) => {
      const next = readViewFilters(saved.filters);
      setProjectIds(next.projectIds);
      setView(next.view);
      setEpicKeys(next.epicKeys);
      setAgents(next.agents);
      setHosts(next.hosts);
      setWaitKinds(next.waitKinds);
      setTypes(next.types);
      setAreas(next.areas);
      setUnblocking(next.unblocking);
      setText(next.text);
      setShowArchived(next.showArchived);
      setHideDone(saved.hideDone);
      setGroupBy(saved.groupBy);
      setSort(readTaskSort(saved.sortBy, saved.sortDir));
      setChosen({ id: saved.id, filters: next, text: next.text });
    },
    [
      setProjectIds,
      setView,
      setEpicKeys,
      setAgents,
      setHosts,
      setWaitKinds,
      setTypes,
      setAreas,
      setUnblocking,
      setGroupBy,
      setSort,
    ],
  );

  // The current filters are now what view `id` holds.
  const chooseView = useCallback((id: string, next: TaskFilters) => {
    setChosen({ id, filters: next, text: next.text });
  }, []);

  // Selected values that name something which is gone; only a saved view keeps one.
  const missing = useMemo(
    () => ({
      projectIds: loaded.projects ? activeProjectIds.filter((id) => !knownProjectIds.has(id)) : [],
      epicKeys: loaded.epics
        ? activeEpicKeys.filter((k) => k !== NO_EPIC && !allEpicOpts.some((o) => o.key === k))
        : [],
      hosts: loaded.hosts
        ? activeHosts.filter(
            (id) => id !== NO_HOST && id !== LOCAL_HOST_ID && !hosts.some((h) => h.id === id),
          )
        : [],
    }),
    [
      loaded.projects,
      loaded.epics,
      loaded.hosts,
      activeProjectIds,
      knownProjectIds,
      activeEpicKeys,
      allEpicOpts,
      activeHosts,
      hosts,
    ],
  );

  return {
    filters,
    visibleTasks,
    applyView,
    chooseView,
    chosenViewId: chosen?.id ?? null,
    missing,
    scoped,
    counts,
    /** Each filter's options and counts (and `projectCounts`): see `facetTasks`. */
    ...facetOptions,
    awaitingMergeCount,
    /** The "follow the sidebar's project" option: its setting, and the project it would
     * follow (null when there is none, so the option has nothing to offer). */
    followSidebar,
    /** The option is on AND there is a project to follow, so it is narrowing the board. */
    followActive,
    followedProjectId: followedId,
    setFollowSidebar,
    hostLabel,
    /** The host facet is only offered when a remote host is registered. */
    showHostFacet: remoteHosts,
    /** `unblockCounts` over the whole list: the cards' "Unblocks N" and the sort. */
    unblocks,
    toggleWaitKind,
    toggleType,
    toggleArea,
    setUnblocking,
    recentProjectIds,
    hideDone,
    // Hiding Done would hide exactly what the Awaiting merge view asks for.
    effectiveHideDone: hideDone && view !== "awaiting-merge",
    facets,
    setView,
    setProjectIds,
    toggleProject,
    toggleEpic,
    setEpicKeys,
    toggleAgent,
    toggleHost,
    setHosts,
    setAgents,
    setWaitKinds,
    setTypes,
    setAreas,
    setText,
    toggleHideDone: () => setHideDone((v) => !v),
    toggleShowArchived: () => setShowArchived((v) => !v),
    setFacets,
    groupBy,
    setGroupBy,
    sort,
    setSort,
    density,
    setDensity,
    clearFilters,
  };
}

export type TaskFilterApi = ReturnType<typeof useTaskFilters>;
