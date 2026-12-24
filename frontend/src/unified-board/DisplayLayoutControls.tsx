import type { SavedViewSortBy, SavedViewSortDir } from "../../../src/shared/saved-task-views.js";
import type { TaskSort } from "../tasksBoard.js";
import { Segmented } from "../ui/primitives.js";
import type { CardDensity, GroupBy } from "./taskLanes.js";

// The Display menu's layout entries (epic #2847, #2841): how the columns are grouped into
// lanes, what order each status is in and how roomy a card is. They slot into DisplayMenuPanel through TaskFilterBar's
// `displayExtra`. Group by is hidden where no lanes show: the phone and a stacked board.
export function DisplayLayoutControls({
  groupBy,
  onGroupBy,
  sort,
  onSort,
  density,
  onDensity,
  showGroupBy = true,
}: {
  groupBy: GroupBy;
  onGroupBy: (next: GroupBy) => void;
  sort: TaskSort;
  onSort: (next: TaskSort) => void;
  density: CardDensity;
  onDensity: (next: CardDensity) => void;
  showGroupBy?: boolean;
}) {
  return (
    <>
      {showGroupBy && (
        <>
          <div className="task-pop-h">Group by</div>
          <Segmented<GroupBy>
            ariaLabel="Group by"
            value={groupBy}
            onChange={onGroupBy}
            options={[
              { value: "none", label: "None" },
              { value: "epic", label: "Epic" },
              { value: "project", label: "Project" },
            ]}
          />
        </>
      )}
      <div className="task-pop-h">Sort by</div>
      <Segmented<SavedViewSortBy>
        ariaLabel="Sort by"
        value={sort.by}
        onChange={(by) => onSort({ ...sort, by })}
        options={[
          { value: "queue", label: "Queue order" },
          { value: "issue", label: "Issue number" },
          { value: "time", label: "Time in status" },
        ]}
      />
      {sort.by !== "queue" && (
        <Segmented<SavedViewSortDir>
          ariaLabel="Sort direction"
          value={sort.dir}
          onChange={(dir) => onSort({ ...sort, dir })}
          options={[
            { value: "newest", label: "Newest first" },
            { value: "oldest", label: "Oldest first" },
          ]}
        />
      )}
      <div className="task-pop-h">Card density</div>
      <Segmented<CardDensity>
        ariaLabel="Card density"
        value={density}
        onChange={onDensity}
        options={[
          { value: "compact", label: "Compact" },
          { value: "comfortable", label: "Comfortable" },
        ]}
      />
    </>
  );
}
