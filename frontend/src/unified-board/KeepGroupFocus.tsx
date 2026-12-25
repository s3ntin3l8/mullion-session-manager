// A task that changes group is drawn again somewhere else, which drops the focus
// it held (#4495). Put it back on the card, or on the group's heading when the
// card is folded away. A class, for getSnapshotBeforeUpdate: the only moment
// that sees what had focus before React moved it.
import { Component } from "react";
import type { ReactNode, RefObject } from "react";
import type { TaskGroupId } from "./taskGroups.js";

interface Props {
  root: RefObject<HTMLElement | null>;
  groupOfId: ReadonlyMap<number, TaskGroupId>;
  children: ReactNode;
}

export class KeepGroupFocus extends Component<Props> {
  getSnapshotBeforeUpdate(prev: Props): number | null {
    const focused = document.activeElement;
    if (!focused || !this.props.root.current?.contains(focused)) return null;
    const card = focused.closest<HTMLElement>("[data-task-id]");
    if (!card) return null;
    const id = Number(card.dataset.taskId);
    const from = prev.groupOfId.get(id);
    const to = this.props.groupOfId.get(id);
    return from !== undefined && to !== undefined && from !== to ? id : null;
  }

  componentDidUpdate(_: Props, __: unknown, id: number | null) {
    const root = this.props.root.current;
    if (id === null || !root) return;
    const target =
      root.querySelector<HTMLElement>(
        `[data-task-id="${id}"] :is(.task-card-open, .task-card-check input)`,
      ) ?? root.querySelector<HTMLElement>(`[data-group="${this.props.groupOfId.get(id)}"] button`);
    target?.focus();
  }

  render() {
    return this.props.children;
  }
}
