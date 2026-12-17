import { type KeyboardEvent, type MouseEvent, type PointerEvent, useSyncExternalStore } from "react";

// Show on demand: at most one assistant message has its button row open.
let openKey: string | null = null;
const listeners = new Set<() => void>();

export function setOpenMessage(key: string | null) {
  if (key === openKey) return;
  openKey = key;
  for (const listener of listeners) listener();
}

const toggleOpenMessage = (key: string) => setOpenMessage(openKey === key ? null : key);

export function useOpenMessage(): string | null {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => openKey,
    () => null,
  );
}

/** Controls that keep their own action when the bubble around them is clicked. */
const OWN_ACTION = "a, button, input, select, textarea, summary, label, img, [data-no-toggle]";

function selectionIn(bubble: Element): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && (bubble.contains(selection.anchorNode) || bubble.contains(selection.focusNode)));
}

// What the last press was: touch taps toggle on click, mouse presses never do (a right-click does).
let pointer: { readonly type: string; readonly selected: boolean } = { type: "mouse", selected: false };

/**
 * Event props that show or hide one assistant message's button row.
 * Mouse: right-click with no text selected in the bubble before the press (a selection keeps the native menu).
 * Touch: a single tap; a long press is left to the platform's text selection, and a tap that scrolls,
 * lands on a control, or changes or clears a selection does not toggle.
 * Keyboard: Enter on the focused bubble.
 */
export function onDemandBubbleProps(key: string) {
  return {
    tabIndex: 0,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      pointer = { type: event.pointerType, selected: selectionIn(event.currentTarget) };
    },
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      // WebKit selects the word under the pointer on a right-click before this event, so only a selection
      // that existed before the press keeps the native menu.
      if (pointer.type !== "mouse" || pointer.selected) return;
      event.preventDefault();
      toggleOpenMessage(key);
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (pointer.type === "mouse" || pointer.selected || selectionIn(event.currentTarget)) return;
      if ((event.target as Element).closest(OWN_ACTION)) return;
      toggleOpenMessage(key);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Enter" || event.target !== event.currentTarget) return;
      event.preventDefault();
      toggleOpenMessage(key);
    },
  };
}
