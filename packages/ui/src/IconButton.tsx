import type { ComponentPropsWithRef } from "react";
import { composeHandlers, tooltipDescribes, useTooltip } from "./useTooltip.tsx";

type Preset = "standard" | "compact" | "identity";
type Props = (
  | ({ readonly as?: "button" } & ComponentPropsWithRef<"button">)
  | ({ readonly as: "summary" } & ComponentPropsWithRef<"summary">)
) & { readonly preset?: Preset; readonly tooltip?: string };

/** Shared icon geometry and name text; consumers retain native semantics, events and refs. */
export function IconButton(props: Props) {
  const label = props["aria-label"];
  const { triggerProps, tooltip } = useTooltip(props.tooltip, {
    describe: props.tooltip ? tooltipDescribes(props.tooltip, label) : false,
    describedBy: props["aria-describedby"],
  });
  // Android WebView can drop aria-label on icon-only popup/disclosure nodes.
  const nameText = props["aria-haspopup"] || props["aria-expanded"] !== undefined
    ? <span className="sr-only">{label}</span> : null;
  if (props.as === "summary") {
    const { as: _, preset = "standard", tooltip: __, className, children, ...native } = props;
    return <><summary {...native} {...handlers(native, triggerProps)} className={`control-icon control-icon--${preset} ${className ?? ""}`.trim()}>{children}{nameText}</summary>{tooltip}</>;
  }
  const { as: _, preset = "standard", tooltip: __, className, type = "button", children, ...native } = props;
  return <><button {...native} {...handlers(native, triggerProps)} type={type} className={`control-icon control-icon--${preset} ${className ?? ""}`.trim()}>{children}{nameText}</button>{tooltip}</>;
}

/** Native handlers run first, then the tooltip's; with no tooltip nothing is overridden. */
function handlers(native: Record<string, unknown>, tip: ReturnType<typeof useTooltip>["triggerProps"]) {
  const out: Record<string, unknown> = { ...tip };
  for (const name of ["onPointerEnter", "onPointerLeave", "onPointerDown", "onFocus", "onBlur"] as const) {
    if (tip[name]) out[name] = composeHandlers(native[name] as ((e: never) => void) | undefined, tip[name] as (e: never) => void);
  }
  return out;
}
