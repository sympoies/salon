import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

/**
 * The bordered box of a reorder editor. Its items sit side by side while they fit; when the box would
 * scroll sideways, they stack top to bottom instead, and return to a row once the box is wide enough again.
 */
export function FittingEditor({ children }: { readonly children: (horizontal: boolean) => ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  const needed = useRef(0);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return undefined;
    // The width the items still lack: the box scrolling sideways, or labels wider than their column.
    const missing = () => Math.max(
      node.scrollWidth - node.clientWidth,
      [...node.querySelectorAll("label")].reduce((sum, label) => sum + Math.max(0, label.scrollWidth - label.clientWidth), 0),
    );
    const fit = () => {
      if (!stacked) {
        const lacking = missing();
        if (lacking > 1) {
          needed.current = node.clientWidth + lacking;
          setStacked(true);
        }
      } else if (node.clientWidth >= needed.current) setStacked(false);
    };
    fit();
    // The DOM test environments (happy-dom) have no ResizeObserver; every browser does.
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  });
  return <div className="session-row-settings" data-stacked={stacked ? "" : undefined} ref={box}>{children(!stacked)}</div>;
}
