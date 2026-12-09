import type { SpecialKey } from "./frames.ts";

// The on-screen key bar is the only way to reach these keys on a phone, where
// the software keyboard has no Esc, Ctrl or arrows. Provider commands live in
// the provider command bar (providerCommands.ts), not here.
export interface TerminalKeyBarEntry { readonly id: string; readonly label: string; readonly key: SpecialKey }

// Arrows read left, right, up, down: the horizontal pair is what a prompt line
// needs most, so it sits nearest the thumb. No ^C — it earned its place when the
// bar was the only way to interrupt, but it is not what this bar gets used for,
// and the width is worth more to the keys that are. Ctrl+C from a physical
// keyboard still reaches the session through terminalInput's classifier.
export const TERMINAL_KEY_BAR: readonly TerminalKeyBarEntry[] = Object.freeze([
  { id: "escape", label: "Esc", key: "escape" },
  { id: "tab", label: "Tab", key: "tab" },
  { id: "left", label: "←", key: "left" },
  { id: "right", label: "→", key: "right" },
  { id: "up", label: "↑", key: "up" },
  { id: "down", label: "↓", key: "down" },
  { id: "enter", label: "Enter", key: "enter" },
] as const);
