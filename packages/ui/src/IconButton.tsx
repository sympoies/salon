import type { ComponentPropsWithRef } from "react";
import { withTooltipHandlers } from "./Tooltipped.tsx";
import { tooltipDescribes, useTooltip } from "./useTooltip.tsx";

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
    return <><summary {...native} {...withTooltipHandlers(native, triggerProps)} className={`control-icon control-icon--${preset} ${className ?? ""}`.trim()}>{children}{nameText}</summary>{tooltip}</>;
  }
  const { as: _, preset = "standard", tooltip: __, className, type = "button", children, ...native } = props;
  return <><button {...native} {...withTooltipHandlers(native, triggerProps)} type={type} className={`control-icon control-icon--${preset} ${className ?? ""}`.trim()}>{children}{nameText}</button>{tooltip}</>;
}
