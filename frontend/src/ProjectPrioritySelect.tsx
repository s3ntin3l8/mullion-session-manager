// #4490 — a project's place among the others, in Edit project and in
// Settings → Task Master.
export type ProjectPriority = "high" | "normal" | "low";

export function ProjectPrioritySelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ProjectPriority;
  onChange: (value: ProjectPriority) => void;
}) {
  return (
    <select
      className="project-priority-select"
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as ProjectPriority)}
    >
      <option value="high">High</option>
      <option value="normal">Normal</option>
      <option value="low">Low</option>
    </select>
  );
}
