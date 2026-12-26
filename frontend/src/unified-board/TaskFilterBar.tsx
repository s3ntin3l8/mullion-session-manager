import { Fragment, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ClearDoneResult } from "../api/index.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { SearchInput } from "../ui/primitives.js";
import {
  CheckIcon,
  CloseIcon,
  FilterIcon,
  PlusIcon,
  SidebarToggleIcon,
  StatsIcon,
} from "../ui/icons.js";
import { ClearDoneControl } from "./ClearDoneControl.js";
import { FilterPopover } from "./FilterPopover.js";
import { NewTaskForm } from "./NewTaskForm.js";
import { PhoneHostStatus } from "./PhoneHostStatus.js";
import { QuickViewMenu } from "./QuickViewMenu.js";
import { TaskSlotsControl } from "./TaskSlotsControl.js";
import { useSlotsConfig } from "./useSlotsConfig.js";
import { DisplayMenuPanel, ProjectPickerPanel } from "./TaskFilterPanels.js";
import { TaskFilterSections } from "./TaskFilterSections.js";
import { TaskViewsPanel } from "./TaskViewsPanel.js";
import { useTaskViews } from "./useTaskViews.js";
import type { TaskViewsApi } from "./useTaskViews.js";
import {
  NO_EPIC,
  QUICK_VIEWS,
  activeFilterCount,
  clearSearchOnEscape,
  followOption,
  titleValueLabel,
  waitKindLabel,
} from "./taskFilters.js";
import type { TaskFilterApi } from "./useTaskFilters.js";

function FilterToken({
  text,
  removeLabel,
  onRemove,
}: {
  text: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  return (
    <span className="task-token">
      <span className="task-token-text">{text}</span>
      <button type="button" aria-label={removeLabel} onClick={onRemove}>
        <CloseIcon size={10} aria-hidden="true" />
      </button>
    </span>
  );
}

// Re-reads the list each time the menu opens: another device may have changed it.
function ViewsMenuBody({ api, close }: { api: TaskViewsApi; close: () => void }) {
  const { refresh } = api;
  const [onOpen] = useState(() => refresh);
  useEffect(onOpen, [onOpen]);
  return <TaskViewsPanel api={api} onChosen={close} />;
}

// The Task Master board's single filter row (epic #2847, #2840; mockup view
// "1 · Filter bar"): facets toggle, project picker, quick-view tabs, search box,
// Filter menu, Display menu, the worker slots button and New task. Active filters other
// than the text, which the box shows, appear as removable tokens under it. On phone the
// row collapses to [host status] [Needs you] [Select] [Filter] and the filters move into a sheet,
// rendering the same panels inline. That row is the top of the screen there: the
// top bar is not rendered in Tasks mode (#4386), and the slots button is the
// host status button (PhoneHostStatus.tsx). New task is the phone tab bar's New entry there
// (#3288), which opens the same form. A board too narrow for the full row (#4384)
// gets [quick view] [search] [Filter] [Select] [slots] [New task], in two rows while
// stacked, with the phone's filter sheet behind Filter. The search box keeps the key
// "search" in both, so changing width never remounts it mid-typing.
export function TaskFilterBar({
  api,
  projects,
  phone,
  covered = false,
  compact = null,
  facetsShown,
  creating,
  onToggleCreate,
  onOpenStats,
  onOpenHostSettings,
  createTask,
  onCreated,
  clearDoneTasks,
  displayExtra,
  selection,
}: {
  api: TaskFilterApi;
  projects: Array<{ id: number; name: string }>;
  phone: boolean;
  /** The phone's board is under a sidebar view, the Inbox or Settings. */
  covered?: boolean;
  /** Set on a board too narrow for the full toolbar: the layout it shows. */
  compact?: "lanes" | "stacked" | null;
  /** Whether the facets panel is currently open (resolved from the Off/On/Auto setting). */
  facetsShown: boolean;
  creating: boolean;
  onToggleCreate: () => void;
  /** Open the factory stats page (#4484). The phone's entry is its "More" sheet. */
  onOpenStats: () => void;
  /** Open Settings → Hosts, from the slots panel. */
  onOpenHostSettings?: () => void;
  createTask: (projectId: number, title: string) => Promise<unknown>;
  onCreated: () => void;
  clearDoneTasks: (opts?: {
    projectIds?: number[];
    deleteBranches?: boolean;
  }) => Promise<ClearDoneResult>;
  /** More Display entries (group by, card density: #2841). */
  displayExtra?: ReactNode;
  /** The board's multi-select: its "Select" button, and "Select all" while on. */
  selection?: { selecting: boolean; locked: boolean; toggle: () => void; selectAll: () => void };
}) {
  const { filters } = api;
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  // The full toolbar has no sheet: widening the board must not leave it open for
  // the next time the board narrows.
  if (filterSheetOpen && !phone && compact === null) setFilterSheetOpen(false);
  const savedViews = useTaskViews(api);
  const viewName = savedViews.current
    ? `${savedViews.current.name}${savedViews.changed ? " (changed)" : ""}`
    : null;

  const newBtn = (
    // Named and titled "New task" either way: where the filter row is too
    // narrow for the label (#3213, a container query in task-filter-bar.css)
    // it shows only the "+".
    <button
      type="button"
      className="tasks-panel-new-btn"
      aria-label="New task"
      title="New task"
      onClick={onToggleCreate}
    >
      <PlusIcon size={12} strokeLinecap="round" strokeWidth={2.2} aria-hidden="true" />
      <span className="tasks-panel-new-label">New task</span>
    </button>
  );
  const newForm = creating && (
    <NewTaskForm projects={projects} createTask={createTask} onCreated={onCreated} />
  );

  const showProjects = projects.length > 1;
  const projectsPanel = (
    <ProjectPickerPanel
      projects={projects}
      selected={filters.projectIds}
      counts={api.projectCounts}
      recent={api.recentProjectIds}
      onToggle={api.toggleProject}
      onClear={() => api.setProjectIds([])}
      follow={followOption(api, projects, phone)}
    />
  );
  const filterPanel = <TaskFilterSections api={api} />;
  const displayPanel = (
    <DisplayMenuPanel
      hideDone={api.hideDone}
      hideDoneSuppressed={api.hideDone && !api.effectiveHideDone}
      onToggleHideDone={api.toggleHideDone}
      showArchived={filters.showArchived}
      onToggleShowArchived={api.toggleShowArchived}
      facets={api.facets}
      onFacets={api.setFacets}
      // A stacked board never shows the panel, so the setting would do nothing.
      showFacets={!phone && compact !== "stacked"}
      extra={displayExtra}
      clearDone={
        <ClearDoneControl
          activeProjectIds={filters.projectIds}
          awaitingMergeCount={api.awaitingMergeCount}
          clearDoneTasks={clearDoneTasks}
        />
      }
    />
  );
  const selectControls = selection && (
    <>
      {/* "Select" shows as an icon where the row has no room for the word
          (task-filter-bar.css), with the same name and title. */}
      <button
        type="button"
        className={`task-pop-btn task-select-btn${selection.selecting ? " active" : " task-select-btn--idle"}`}
        aria-label={selection.selecting ? "Done" : "Select"}
        title={selection.selecting ? "Done" : "Select tasks"}
        disabled={selection.locked}
        onClick={selection.toggle}
      >
        {!selection.selecting && <CheckIcon size={14} aria-hidden="true" />}
        <span className="task-select-label">{selection.selecting ? "Done" : "Select"}</span>
      </button>
      {selection.selecting && (
        <button
          type="button"
          className="task-pop-btn task-select-btn"
          onClick={selection.selectAll}
        >
          Select all
        </button>
      )}
    </>
  );
  const slotsShown = useSlotsConfig() !== null;
  const statsBtn = (
    <button type="button" className="task-pop-btn task-stats-btn" onClick={onOpenStats}>
      <StatsIcon size={14} aria-hidden="true" />
      Stats
    </button>
  );
  // A local-only install has no host filter to set, so its host rows are not buttons.
  const onPickHost = api.showHostFacet ? (hostId: string) => api.setHosts([hostId]) : undefined;
  const slotsControl = (
    <TaskSlotsControl
      onPickHost={onPickHost}
      onOpenHostSettings={onOpenHostSettings}
      // The compact toolbar has no room for the button, so its panel carries it.
      onOpenStats={compact !== null ? onOpenStats : undefined}
    />
  );
  // One box per layout: in the toolbar row, or first in the phone's filter sheet.
  const searchBox = (
    <SearchInput
      small
      className={phone ? "task-pop-search" : "task-filter-search"}
      placeholder="Search title, issue # or PR #"
      aria-label="Search tasks"
      value={filters.text}
      onChange={(e) => api.setText(e.target.value)}
      onKeyDown={(e) => clearSearchOnEscape(e, filters.text, () => api.setText(""))}
    />
  );
  const quickViews = (
    <div className="task-views" role="group" aria-label="Quick views">
      {QUICK_VIEWS.map((v) => (
        <button
          key={v.id}
          type="button"
          className={`task-view${filters.view === v.id ? " active" : ""}${
            v.id === "needs-me" && api.counts[v.id] > 0 ? " attention" : ""
          }`}
          aria-pressed={filters.view === v.id}
          onClick={() => api.setView(v.id)}
        >
          {v.label} <span className="task-view-n">{api.counts[v.id]}</span>
        </button>
      ))}
    </div>
  );

  // What a saved view names that is gone. It stays selected, so it has to be
  // visible and removable.
  const projectIdsWithout = (id: number) => filters.projectIds.filter((p) => p !== id);
  const missingProjectTokens = api.missing.projectIds.map((id) => (
    <FilterToken
      key={`project-${id}`}
      text="Project no longer exists"
      removeLabel="Remove missing project filter"
      onRemove={() => api.setProjectIds(projectIdsWithout(id))}
    />
  ));
  const epicText = (key: string) =>
    api.missing.epicKeys.includes(key)
      ? "Epic no longer exists"
      : `Epic: ${key === NO_EPIC ? "No epic" : (api.epicOpts.find((o) => o.key === key)?.label ?? key)}`;
  const epicTokens = (keys: string[]) =>
    keys.map((key) => (
      <FilterToken
        key={key}
        text={epicText(key)}
        removeLabel={`Remove epic filter ${epicText(key).replace(/^Epic: /, "")}`}
        onRemove={() => api.toggleEpic(key)}
      />
    ));
  const hostTokens = (ids: string[]) =>
    ids.map((host) => {
      const gone = api.missing.hosts.includes(host);
      const label = api.hostLabel(host);
      return (
        <FilterToken
          key={host}
          text={gone ? "Host no longer exists" : `Host: ${label}`}
          removeLabel={`Remove host filter ${label}`}
          onRemove={() => api.toggleHost(host)}
        />
      );
    });
  const missingCount =
    api.missing.projectIds.length + api.missing.epicKeys.length + api.missing.hosts.length;

  // The phone's and the compact toolbar's Filter button and sheet. The compact
  // toolbar shows the search box and the quick view itself, so neither is in its
  // count or its sheet.
  const count = activeFilterCount(
    phone ? filters : { ...filters, text: "", view: "all" },
    api.hideDone,
  );
  const filterButton = (
    <button
      type="button"
      className="tasks-phone-filter-btn"
      aria-haspopup="dialog"
      aria-label={count > 0 ? `Filter, ${count} active` : "Filter"}
      title="Filter"
      onClick={() => {
        // The sheet's counterpart to ViewsMenuBody's refresh on open.
        savedViews.refresh();
        setFilterSheetOpen(true);
      }}
    >
      <FilterIcon size={18} aria-hidden="true" />
      {count > 0 && (
        <span className="tasks-phone-filter-badge" aria-hidden="true">
          {count}
        </span>
      )}
    </button>
  );
  const filterSheet = (
    <BottomSheet
      open={filterSheetOpen}
      onClose={() => setFilterSheetOpen(false)}
      label="Task filters"
      closeLabel="Close filters"
      title="Filters"
      sheetClassName="tasks-phone-filter-sheet"
      backStack
      portal={false}
    >
      <div className="tasks-phone-filter-body">
        <TaskViewsPanel api={savedViews} />
        {viewName !== null && <div className="task-pop-note">Showing {viewName}</div>}
        {missingCount > 0 && (
          <div className="task-filter-tokens" role="group" aria-label="Missing filters">
            {missingProjectTokens}
            {epicTokens(api.missing.epicKeys)}
            {hostTokens(api.missing.hosts)}
          </div>
        )}
        {phone && searchBox}
        {phone && quickViews}
        {showProjects && projectsPanel}
        {filterPanel}
        {displayPanel}
      </div>
    </BottomSheet>
  );

  if (phone) {
    return (
      <div className="tasks-panel-toolbar tasks-panel-toolbar--phone" inert={covered}>
        <div className="tasks-phone-toolbar-row">
          <PhoneHostStatus
            covered={covered}
            onPickHost={onPickHost}
            onOpenHostSettings={onOpenHostSettings}
          />
          {/* "Needs you" is a filter on the phone, not a lane (#3014): the
              quick view the filter sheet also offers, one tap away. */}
          <button
            type="button"
            className={`tasks-phone-needs-chip${api.counts["needs-me"] > 0 ? " attention" : ""}`}
            aria-pressed={filters.view === "needs-me"}
            onClick={() => api.setView(filters.view === "needs-me" ? "all" : "needs-me")}
          >
            Needs you <span className="task-view-n">{api.counts["needs-me"]}</span>
          </button>
          {selectControls}
          {/* No New task here (#3288): the phone's tab bar has New, which
              opens the same form. The filter button is icon-only, its count
              a badge. */}
          {filterButton}
        </div>
        {newForm}
        {filterSheet}
      </div>
    );
  }

  const projectNames = [
    ...projects.filter((p) => filters.projectIds.includes(p.id)).map((p) => p.name),
    ...api.missing.projectIds.map(() => "Missing project"),
  ].join(", ");
  const projectSummary = api.followActive
    ? `◎ ${projectNames || "All projects"}`
    : filters.projectIds.length === 0
      ? "All projects"
      : filters.projectIds.length <= 2
        ? projectNames
        : `${filters.projectIds.length} projects`;
  const filterDims =
    (filters.epicKeys.length > 0 ? 1 : 0) +
    (filters.agents.length > 0 ? 1 : 0) +
    (filters.hosts.length > 0 ? 1 : 0) +
    (filters.waitKinds.length > 0 ? 1 : 0) +
    (filters.types.length > 0 ? 1 : 0) +
    (filters.areas.length > 0 ? 1 : 0) +
    (filters.unblocking ? 1 : 0);
  const { sort } = api;
  // Not a filter: it is neither counted nor cleared with them.
  const sortText =
    sort.by === "queue"
      ? null
      : `Sorted: ${sort.by === "issue" ? "issue number" : "time in status"}, ${sort.dir} first`;
  // Its own token per project, where no Projects button names the selection.
  const projectTokens = compact
    ? projects
        .filter((p) => filters.projectIds.includes(p.id))
        .map((p) => (
          <FilterToken
            key={`selected-project-${p.id}`}
            text={`Project: ${p.name}`}
            removeLabel={`Remove project filter ${p.name}`}
            onRemove={() => api.setProjectIds(projectIdsWithout(p.id))}
          />
        ))
    : [];

  const filtered = filterDims > 0 || missingCount > 0 || projectTokens.length > 0;

  const fullControls = (
    <>
      <div key="controls" className="task-filter-controls">
        <button
          key="facets"
          type="button"
          className={`task-pop-btn task-facets-toggle${facetsShown ? " active" : ""}`}
          aria-label="Facets panel"
          aria-pressed={facetsShown}
          title="Show or hide the facets panel (state, projects and filters)"
          onClick={() => api.setFacets(facetsShown ? "off" : "on")}
        >
          <SidebarToggleIcon size={14} aria-hidden="true" />
        </button>
        {showProjects && (
          <FilterPopover
            key="projects"
            ariaLabel="Projects"
            buttonLabel={`Projects: ${projectSummary}${api.followActive ? " (following the sidebar)" : ""}`}
            label={projectSummary}
            active={filters.projectIds.length > 0}
          >
            {projectsPanel}
          </FilterPopover>
        )}
        <Fragment key="quick-views">{quickViews}</Fragment>
        <Fragment key="search">{searchBox}</Fragment>
        <FilterPopover
          key="views"
          ariaLabel="Views"
          buttonLabel={viewName === null ? "Views" : `Views: ${viewName}`}
          label={<span className="task-views-label">{viewName ?? "Views"}</span>}
          active={viewName !== null}
          className="task-views-pop"
        >
          {(close) => <ViewsMenuBody api={savedViews} close={close} />}
        </FilterPopover>
        <FilterPopover
          key="filter"
          ariaLabel="Filter"
          buttonLabel={filterDims > 0 ? `Filter ${filterDims} active` : "Filter"}
          label={
            <>
              <FilterIcon size={12} aria-hidden="true" />
              Filter
              {filterDims > 0 && (
                <>
                  {" "}
                  <span className="task-view-n">{filterDims}</span>
                </>
              )}
            </>
          }
          active={filterDims > 0}
        >
          {filterPanel}
        </FilterPopover>
        <FilterPopover key="display" ariaLabel="Display" label="Display">
          {displayPanel}
        </FilterPopover>
        <Fragment key="select">{selectControls}</Fragment>
        <Fragment key="slots">{slotsControl}</Fragment>
        <Fragment key="stats">{statsBtn}</Fragment>
      </div>
      <Fragment key="new">{newBtn}</Fragment>
    </>
  );

  // Stacked, the slots and New task share the quick view's row; in lanes they end
  // the one row. Either way the DOM order is the order on screen.
  const compactEnd = (
    <>
      {slotsControl}
      {!slotsShown && statsBtn}
      {newBtn}
    </>
  );
  const compactControls = (
    <div key="controls" className="task-compact-row">
      <div key="head" className="task-compact-head">
        <QuickViewMenu view={filters.view} counts={api.counts} onPick={api.setView} />
        {compact === "stacked" && compactEnd}
      </div>
      {selection?.selecting ? (
        <Fragment key="selecting">{selectControls}</Fragment>
      ) : (
        <Fragment key="search">{searchBox}</Fragment>
      )}
      {!selection?.selecting && (
        <Fragment key="filter-select">
          {filterButton}
          {selectControls}
        </Fragment>
      )}
      {compact === "lanes" && <Fragment key="end">{compactEnd}</Fragment>}
    </div>
  );

  return (
    <>
      <div className={`task-filter-bar${compact ? ` task-filter-bar--${compact}` : ""}`}>
        <div
          className={`tasks-panel-toolbar ${compact ? "task-compact-toolbar" : "task-filter-row"}`}
        >
          {/* Everything but New task wraps inside this cluster, so New task
              stays on the full row's first line at the right (#3213). */}
          {compact ? compactControls : fullControls}
        </div>
        {(filtered || sortText !== null) && (
          <div
            className="task-filter-tokens"
            role="group"
            aria-label={filtered ? "Active filters" : "Board order"}
          >
            {missingProjectTokens}
            {projectTokens}
            {epicTokens(filters.epicKeys)}
            {filters.agents.map((agent) => (
              <FilterToken
                key={agent}
                text={`Agent: ${agent}`}
                removeLabel={`Remove agent filter ${agent}`}
                onRemove={() => api.toggleAgent(agent)}
              />
            ))}
            {hostTokens(filters.hosts)}
            {filters.unblocking && (
              <FilterToken
                text="Unblocks others"
                removeLabel="Remove unblocks others filter"
                onRemove={() => api.setUnblocking(false)}
              />
            )}
            {filters.waitKinds.map((kind) => (
              <FilterToken
                key={kind}
                text={`Waiting for: ${waitKindLabel(kind)}`}
                removeLabel={`Remove waiting filter ${waitKindLabel(kind)}`}
                onRemove={() => api.toggleWaitKind(kind)}
              />
            ))}
            {filters.types.map((type) => (
              <FilterToken
                key={type}
                text={`Type: ${titleValueLabel(type)}`}
                removeLabel={`Remove type filter ${titleValueLabel(type)}`}
                onRemove={() => api.toggleType(type)}
              />
            ))}
            {filters.areas.map((area) => (
              <FilterToken
                key={area}
                text={`Area: ${titleValueLabel(area)}`}
                removeLabel={`Remove area filter ${titleValueLabel(area)}`}
                onRemove={() => api.toggleArea(area)}
              />
            ))}
            {filtered && (
              <button type="button" className="tasks-panel-filter-clear" onClick={api.clearFilters}>
                Clear all
              </button>
            )}
            {sortText !== null && (
              <FilterToken
                text={sortText}
                removeLabel="Remove sort"
                onRemove={() => api.setSort({ ...sort, by: "queue" })}
              />
            )}
          </div>
        )}
        {newForm}
      </div>
      {compact && filterSheet}
    </>
  );
}
