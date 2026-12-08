import { useCallback } from "react";
import type { TimeoutScheduler } from "./scheduler.ts";
import { resultStatusNotice, type StatusNotice } from "./statusNoticeModel.ts";
import { TRANSIENT_NOTICE_MS } from "./transientNotice.ts";
import { useTransientNotice } from "./useTransientNotice.ts";
import { useVisibleExpiringValue } from "./useVisibleExpiringValue.ts";

export interface ShortcutResult {
  readonly key: string;
  readonly text: string;
}

/** How long the shortcut hint stays once it is on screen. */
export const SHORTCUT_HINT_MS = 2_200;

/**
 * Every short-lived result of the shared status layer: the announced result (session refresh) and the
 * shortcut hint. Each result's display time starts only once it is the notice on screen (#262): while
 * another status notice shows, or a higher result does, it is held instead of expiring unseen.
 */
export function useResultNotices<Timer = ReturnType<typeof globalThis.setTimeout>>(
  statusNoticeShowing: boolean,
  isLive: (key: string) => boolean,
  scheduler?: TimeoutScheduler<Timer>,
): {
  readonly resultNotice: StatusNotice | null;
  readonly showTransient: (notice: StatusNotice) => void;
  readonly showShortcutFeedback: (value: ShortcutResult) => void;
  readonly dismissResults: () => void;
} {
  const transient = useTransientNotice<Timer>(statusNoticeShowing, scheduler, TRANSIENT_NOTICE_MS);
  const blocked = statusNoticeShowing || transient.notice !== null;
  const shortcut = useVisibleExpiringValue<ShortcutResult, Timer>(blocked, SHORTCUT_HINT_MS, scheduler);
  const resultNotice = resultStatusNotice({ transient: transient.notice, shortcut: shortcut.value, isLive });
  const clearTransient = transient.clear;
  const clearShortcut = shortcut.clear;
  const dismissResults = useCallback(() => { clearTransient(); clearShortcut(); }, [clearTransient, clearShortcut]);
  return {
    resultNotice,
    showTransient: transient.show,
    showShortcutFeedback: shortcut.show,
    dismissResults,
  };
}