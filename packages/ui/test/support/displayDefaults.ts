import type { DisplayDefaults, DisplayDefaultsSource } from "../../src/extensions.tsx";

/** A display default source whose values never change. */
export function fixedDisplayDefaults(defaults: DisplayDefaults): DisplayDefaultsSource {
  return { subscribe: () => () => {}, snapshot: () => defaults };
}
