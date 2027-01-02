import type { ReactNode } from "react";

/** An amber bar above the grid that says what happened and offers actions.
 * ActionBanner is the variant that opens a page when clicked. */
export function NoticeBanner({
  icon,
  title,
  subtext,
  actions,
  role = "alert",
}: {
  icon: ReactNode;
  title: string;
  subtext?: string;
  actions: { label: string; onClick: () => void; disabled?: boolean }[];
  role?: "alert" | "status";
}) {
  return (
    <div className="notice-banner" role={role}>
      {icon}
      <span className="backend-down-title">{title}</span>
      {subtext && <span className="backend-down-subtext">{subtext}</span>}
      <span className="notice-banner-actions">
        {actions.map(({ label, onClick, disabled }) => (
          <button key={label} disabled={disabled} onClick={onClick}>
            {label}
          </button>
        ))}
      </span>
    </div>
  );
}
