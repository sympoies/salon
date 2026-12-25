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

/** Controls that keep their own action when pressed; the button row counts as one, with its gaps. */
const OWN_ACTION = "a, button, input, select, textarea, summary, label, img, [data-no-toggle], .message-actions";

export const onOwnAction = (target: EventTarget) => Boolean((target as Element).closest(OWN_ACTION));

function selectionIn(bubble: Element): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && (bubble.contains(selection.anchorNode) || bubble.contains(selection.focusNode)));
}

// What the last press was: touch taps toggle on click, mouse presses never do (a right-click does).
// `ownAction` is where the press started: if the layout moves before the release, the click lands elsewhere.
let pointer: { readonly type: string; readonly selected: boolean; readonly ownAction: boolean } = { type: "mouse", selected: false, ownAction: false };

/**
 * Event props that show or hide one assistant message's button row.
 * Mouse: right-click with no text selected in the bubble before the press (a selection keeps the native menu,
 * and so does the button row).
 * Touch: a single tap; a long press is left to the platform's text selection, and a tap that scrolls,
 * starts or lands on a control or the button row, or changes or clears a selection does not toggle.
 * Keyboard: Enter on the focused bubble.
 */
export function onDemandBubbleProps(key: string) {
  return {
    tabIndex: 0,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      pointer = { type: event.pointerType, selected: selectionIn(event.currentTarget), ownAction: onOwnAction(event.target) };
    },
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      // WebKit selects the word under the pointer on a right-click before this event, so only a selection
      // that existed before the press keeps the native menu.
      if (pointer.type !== "mouse" || pointer.selected) return;
      if ((event.target as Element).closest(".message-actions")) return;
      event.preventDefault();
      toggleOpenMessage(key);
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (pointer.type === "mouse" || pointer.selected || selectionIn(event.currentTarget)) return;
      if (pointer.ownAction || onOwnAction(event.target)) return;
      toggleOpenMessage(key);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Enter" || event.target !== event.currentTarget) return;
      event.preventDefault();
      toggleOpenMessage(key);
    },
  };
}
