import { useCallback, useEffect, useMemo, useState } from "react";
import { defaultScheduler, type TimeoutScheduler } from "./scheduler.ts";

export interface VisibleExpiringValue<T> {
  readonly value: T | null;
  /** Shows a value for `ttlMs` of visible time; a newer value replaces it and restarts the time. */
  readonly show: (value: T) => void;
  readonly clear: () => void;
}

/**
 * Like `useExpiringValue`, but the time runs only while the value can be seen. While `blocked` is true (another
 * notice is on screen) a shown value is held and its timer is not started, so a short-lived result is never lost
 * behind another notice.
 */
export function useVisibleExpiringValue<T, Timer = ReturnType<typeof globalThis.setTimeout>>(
  blocked: boolean,
  ttlMs: number,
  scheduler: TimeoutScheduler<Timer> = defaultScheduler as unknown as TimeoutScheduler<Timer>,
): VisibleExpiringValue<T> {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (value === null || blocked) return;
    const timer = scheduler.setTimeout(() => setValue((current) => (current === value ? null : current)), ttlMs);
    return () => scheduler.clearTimeout(timer);
  }, [value, blocked, scheduler, ttlMs]);
  const show = useCallback((next: T) => setValue(next), []);
  const clear = useCallback(() => setValue(null), []);
  return useMemo(() => ({ value, show, clear }), [value, show, clear]);
}