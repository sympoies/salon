# Usage window order evidence

Synthetic-only captures of the two surfaces that list a provider's usage
windows: the compact header usage item and the full Usage card. The
Antigravity entry reports its windows in the order its reader sends them
(weekly before 5h); Claude and Codex report 5h first.

- Before: the UI keeps the array order the reader reports, so the Antigravity
  card and header chip list Weekly before 5h while Claude and Codex list 5h
  first.
- After: one shared ordering rule in the UI usage model lists the 5h window
  first, then weekly, then any other window, on every provider. Claude and
  Codex keep their reported order.

All accounts, percentages and reset times are synthetic, and the clock is
pinned to a fixed instant. Captured with headless Google Chrome at device
scale 1, viewport 1280 × 620, dark theme.

| View | Before | After |
| --- | --- | --- |
| Compact header item | [before-header-1280.png](before-header-1280.png) | [after-header-1280.png](after-header-1280.png) |
| Full Usage card | [before-usage-1280.png](before-usage-1280.png) | [after-usage-1280.png](after-usage-1280.png) |