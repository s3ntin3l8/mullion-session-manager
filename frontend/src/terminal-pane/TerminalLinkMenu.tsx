// The question a click on a doubtful terminal link asks: the address as
// printed on its row, or the longer one that continues onto the next row
// (lib/terminalLinks.ts, `ComputedLink.longerText`). Shows both in full and
// opens nothing until one is chosen.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useFocusTrap } from "../hooks/useFocusTrap.js";
import { visibleViewport } from "../hooks/useVisualViewportChange.js";
import { openLink } from "../lib/terminalLinks.js";
import { useDashboardStore } from "../store/index.js";
import { themeClassName } from "../store/theme.js";

export interface LinkChoice {
  text: string;
  longerText: string;
  /** Viewport coordinates of the click. */
  x: number;
  y: number;
}

const MARGIN = 8;

export function TerminalLinkMenu({ choice, onClose }: { choice: LinkChoice; onClose: () => void }) {
  const theme = useDashboardStore((s) => s.theme);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: choice.x, top: choice.y });
  const { onKeyDown: onTrapKeyDown } = useFocusTrap({ active: true, containerRef: menuRef });

  // Keep the whole menu on screen once its size is known.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const visible = visibleViewport();
    setPosition({
      left: Math.max(MARGIN, Math.min(choice.x, visible.right - menu.offsetWidth - MARGIN)),
      top: Math.max(
        visible.top + MARGIN,
        Math.min(choice.y, visible.bottom - menu.offsetHeight - MARGIN),
      ),
    });
  }, [choice]);

  useEffect(() => {
    const onOutsidePress = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onOutsidePress, true);
    return () => document.removeEventListener("mousedown", onOutsidePress, true);
  }, [onClose]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button"));
      const step = event.key === "ArrowDown" ? 1 : -1;
      const current = items.indexOf(document.activeElement as HTMLElement);
      items[(current + step + items.length) % items.length]?.focus();
      return;
    }
    onTrapKeyDown(event);
  };

  return createPortal(
    <div
      ref={menuRef}
      className={themeClassName(theme, "pane-tab-overflow-menu", "terminal-link-menu")}
      style={{ position: "fixed", right: "auto", bottom: "auto", ...position }}
      role="menu"
      aria-label="This address may continue on the next row"
      onKeyDown={onKeyDown}
    >
      {[choice.text, choice.longerText].map((url) => (
        <button
          key={url}
          type="button"
          className="pane-tab-overflow-item"
          role="menuitem"
          onClick={() => {
            onClose();
            openLink(url);
          }}
        >
          {url}
        </button>
      ))}
    </div>,
    document.body,
  );
}
