import { useState } from "react";
import type { ReactNode } from "react";
import type { ClearDoneResult } from "../api/index.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { SearchInput } from "../ui/primitives.js";
import { CheckIcon, CloseIcon, FilterIcon, PlusIcon, SidebarToggleIcon } from "../ui/icons.js";
import { ClearDoneControl } from "./ClearDoneControl.js";
import { FilterPopover } from "./FilterPopover.js";
import { NewTaskForm } from "./NewTaskForm.js";
import { TaskSlotsControl } from "./TaskSlotsControl.js";
import { DisplayMenuPanel, FilterMenuPanel, ProjectPickerPanel } from "./TaskFilterPanels.js";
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
      {text}
      <button type="button" aria-label={removeLabel} onClick={onRemove}>
        <CloseIcon size={10} aria-hidden="true" />
      </button>
    </span>
  );
}

// The Task Master board's single filter row (epic #2847, #2840; mockup view
// "1 · Filter bar"): facets toggle, project picker, quick-view tabs, search box,
// Filter menu, Display menu, the worker slots button and New task. Active filters other
// than the text, which the box shows, appear as removable tokens under it. On phone the
// row collapses to [Needs you] [slots] [Filter] and the filters move into a sheet,
// rendering the same panels inline; New task is the phone tab bar's New entry there
// (#3288), which opens the same form.
export function TaskFilterBar({
  api,
  projects,
  phone,
  facetsShown,
  creating,
  onToggleCreate,
  createTask,
  onCreated,
  clearDoneTasks,
  displayExtra,
  selection,
}: {
  api: TaskFilterApi;
  projects: Array<{ id: number; name: string }>;
  phone: boolean;
  /** Whether the facets panel is currently open (resolved from the Off/On/Auto setting). */
  facetsShown: boolean;
  creating: boolean;
  onToggleCreate: () => void;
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
  const filterPanel = (
    <FilterMenuPanel
      epicOpts={api.epicOpts}
      noEpic={api.noEpic}
      selectedEpics={filters.epicKeys}
      onToggleEpic={api.toggleEpic}
      agentOpts={api.agentOpts}
      selectedAgents={filters.agents}
      onToggleAgent={api.toggleAgent}
      hostOpts={api.hostOpts}
      selectedHosts={filters.hosts}
      onToggleHost={api.showHostFacet ? api.toggleHost : undefined}
      waitOpts={api.waitOpts}
      selectedWaitKinds={filters.waitKinds}
      onToggleWaitKind={api.toggleWaitKind}
      typeOpts={api.typeOpts}
      selectedTypes={filters.types}
      onToggleType={api.toggleType}
      areaOpts={api.areaOpts}
      selectedAreas={filters.areas}
      onToggleArea={api.toggleArea}
      unblocking={filters.unblocking}
      onUnblocking={api.setUnblocking}
    />
  );
  const displayPanel = (
    <DisplayMenuPanel
      hideDone={api.hideDone}
      hideDoneSuppressed={api.hideDone && !api.effectiveHideDone}
      onToggleHideDone={api.toggleHideDone}
      showArchived={filters.showArchived}
      onToggleShowArchived={api.toggleShowArchived}
      facets={api.facets}
      onFacets={api.setFacets}
      showFacets={!phone}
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
  // A local-only install has no host filter to set, so its host rows are not buttons.
  const slotsControl = (
    <TaskSlotsControl
      phone={phone}
      onPickHost={api.showHostFacet ? (hostId) => api.setHosts([hostId]) : undefined}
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

  if (phone) {
    const count = activeFilterCount(filters, api.hideDone);
    return (
      <div className="tasks-panel-toolbar tasks-panel-toolbar--phone">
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
        {slotsControl}
        {selectControls}
        {/* No New task here (#3288): the phone's tab bar has New, which
            opens the same form. The filter button is icon-only, its count
            a badge. */}
        <button
          type="button"
          className="tasks-phone-filter-btn"
          aria-haspopup="dialog"
          aria-label={count > 0 ? `Filter, ${count} active` : "Filter"}
          title="Filter"
          onClick={() => setFilterSheetOpen(true)}
        >
          <FilterIcon size={18} aria-hidden="true" />
          {count > 0 && (
            <span className="tasks-phone-filter-badge" aria-hidden="true">
              {count}
            </span>
          )}
        </button>
        {newForm}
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
            {searchBox}
            {quickViews}
            {showProjects && projectsPanel}
            {filterPanel}
            {displayPanel}
          </div>
        </BottomSheet>
      </div>
    );
  }

  const projectNames = projects
    .filter((p) => filters.projectIds.includes(p.id))
    .map((p) => p.name)
    .join(", ");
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
  const epicLabel = (key: string) =>
    key === NO_EPIC ? "No epic" : (api.epicOpts.find((o) => o.key === key)?.label ?? key);

  return (
    <div className="task-filter-bar">
      <div className="tasks-panel-toolbar task-filter-row">
        {/* Everything but New task wraps inside this cluster, so New task
            stays on the row's first line at the right (#3213). */}
        <div className="task-filter-controls">
          <button
            type="button"
            className={`task-pop-btn task-facets-toggle${facetsShown ? " active" : ""}`}
            aria-label="Facets panel"
            aria-pressed={facetsShown}
            title="Show or hide the facets panel (state, projects, epics)"
            onClick={() => api.setFacets(facetsShown ? "off" : "on")}
          >
            <SidebarToggleIcon size={14} aria-hidden="true" />
          </button>
          {showProjects && (
            <FilterPopover
              ariaLabel="Projects"
              buttonLabel={`Projects: ${projectSummary}${api.followActive ? " (following the sidebar)" : ""}`}
              label={projectSummary}
              active={filters.projectIds.length > 0}
            >
              {projectsPanel}
            </FilterPopover>
          )}
          {quickViews}
          {searchBox}
          <FilterPopover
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
          <FilterPopover ariaLabel="Display" label="Display">
            {displayPanel}
          </FilterPopover>
          {selectControls}
          {slotsControl}
        </div>
        {newBtn}
      </div>
      {filterDims > 0 && (
        <div className="task-filter-tokens" role="group" aria-label="Active filters">
          {filters.epicKeys.map((key) => (
            <span key={key} className="task-token">
              Epic: {epicLabel(key)}
              <button
                type="button"
                aria-label={`Remove epic filter ${epicLabel(key)}`}
                onClick={() => api.toggleEpic(key)}
              >
                <CloseIcon size={10} aria-hidden="true" />
              </button>
            </span>
          ))}
          {filters.agents.map((agent) => (
            <span key={agent} className="task-token">
              Agent: {agent}
              <button
                type="button"
                aria-label={`Remove agent filter ${agent}`}
                onClick={() => api.toggleAgent(agent)}
              >
                <CloseIcon size={10} aria-hidden="true" />
              </button>
            </span>
          ))}
          {filters.hosts.map((host) => {
            const label = api.hostLabel(host);
            return (
              <span key={host} className="task-token">
                Host: {label}
                <button
                  type="button"
                  aria-label={`Remove host filter ${label}`}
                  onClick={() => api.toggleHost(host)}
                >
                  <CloseIcon size={10} aria-hidden="true" />
                </button>
              </span>
            );
          })}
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
          <button type="button" className="tasks-panel-filter-clear" onClick={api.clearFilters}>
            Clear all
          </button>
        </div>
      )}
      {newForm}
    </div>
  );
}
