import { createElement, useState, type ComponentType } from "react";

type Display = "terminal" | "conversation";

/** Hosts a Dashboard with in-memory per-tile display choices, standing in for App's persisted state. */
export function withTileDisplays<P extends object>(Dashboard: ComponentType<P>, props: P) {
  function Host() {
    const [tiles, setTiles] = useState<ReadonlyMap<string, Display>>(new Map());
    return createElement(Dashboard, {
      ...props,
      sessionTileDisplays: tiles,
      onSessionTileDisplayChange: (key: string, display: Display | null) => setTiles((current) => {
        const next = new Map(current);
        if (display === null) next.delete(key); else next.set(key, display);
        return next;
      }),
    } as P);
  }
  return createElement(Host);
}
