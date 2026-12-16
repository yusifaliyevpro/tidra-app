import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { issueDraft } from "@/services/issue-draft";
import { matchesAccelerator } from "./accelerator";
import { MODULES } from "./modules";

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * The palette shortcut (Ctrl+K by default) opens the palette, Ctrl+B folds the sidebar, Ctrl+Shift+B reports an issue;
 * `g` then a module key navigates.
 */
export function useGlobalShortcuts(openPalette: () => void, paletteShortcut: string, toggleSidebar?: () => void) {
  const navigate = useNavigate();
  useEffect(() => {
    let pendingG = 0;
    const onKey = (event: KeyboardEvent) => {
      if (matchesAccelerator(event, paletteShortcut)) {
        event.preventDefault();
        openPalette();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        issueDraft.open();
        return;
      }
      if (toggleSidebar && (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return;
      if (pendingG && Date.now() - pendingG < 1200) {
        const target = MODULES.find((m) => m.key === event.key.toLowerCase());
        pendingG = 0;
        if (target) {
          event.preventDefault();
          void navigate({ to: target.path });
        }
        return;
      }
      if (event.key === "g") pendingG = Date.now();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, openPalette, paletteShortcut, toggleSidebar]);
}

/**
 * j/k/Enter navigation for a list of ids; the caller decides what selecting and opening mean. Returns whether to paint
 * the cursor row: only while the keyboard is in use, so a clicked row doesn't look hovered once the mouse has left.
 */
export function useListKeys(options: {
  ids: string[];
  selected: string | undefined;
  onSelect: (id: string) => void;
  onOpen?: (id: string) => void;
  onToggle?: (id: string) => void;
}) {
  const { ids, selected, onSelect, onOpen, onToggle } = options;
  const [usingKeys, setUsingKeys] = useState(false);

  useEffect(() => {
    if (!usingKeys) return undefined;
    let last: string | undefined;
    const onMove = (event: MouseEvent) => {
      // Scrolling a row into view fires a move under a mouse that stands still.
      const at = `${event.screenX},${event.screenY}`;
      if (last !== undefined && last !== at) setUsingKeys(false);
      last = at;
    };
    const onDown = () => setUsingKeys(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mousedown", onDown);
    };
  }, [usingKeys]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target) || ids.length === 0) return;
      const index = selected ? ids.indexOf(selected) : -1;
      const move = (delta: number) => {
        const next = ids[Math.min(ids.length - 1, Math.max(0, index + delta))];
        if (next) {
          event.preventDefault();
          setUsingKeys(true);
          onSelect(next);
          document.querySelector(`[data-row-id="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
        }
      };
      if (event.key === "j" || event.key === "ArrowDown") move(1);
      else if (event.key === "k" || event.key === "ArrowUp") move(-1);
      else if (event.key === "Enter" && selected && onOpen) {
        event.preventDefault();
        onOpen(selected);
      } else if (event.key === " " && selected && onToggle) {
        event.preventDefault();
        onToggle(selected);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ids, selected, onSelect, onOpen, onToggle]);

  return usingKeys;
}
