import { Dropdown } from "../ui/primitives.js";

export interface CheckoutPickerProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
}

/**
 * The full-width picker directly under a view's header, for what the whole view
 * shows: Source Control's checkout, History's worktree. Not shown when there is
 * only one entry.
 */
export function CheckoutPicker<T extends string>(props: CheckoutPickerProps<T>) {
  if (props.options.length <= 1) return null;
  return (
    <div className="sidebar-picker">
      <Dropdown small {...props} />
    </div>
  );
}
