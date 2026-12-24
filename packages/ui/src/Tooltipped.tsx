import { createElement, type ComponentPropsWithRef } from "react";
import { composeHandlers, tooltipDescribes, useTooltip, type TooltipTriggerProps } from "./useTooltip.tsx";

type Props = (
  | ({ readonly as: "button" } & ComponentPropsWithRef<"button">)
  | ({ readonly as: "span" } & ComponentPropsWithRef<"span">)
) & {
  readonly tooltip: string | null | undefined;
  /** Overrides whether the tooltip describes the element; set false when its visible text already says the same. */
  readonly describe?: boolean;
};

/** A native element with the shared tooltip, for a loop or condition where `useTooltip` cannot be called. */
export function Tooltipped({ as, tooltip: text, describe, ...native }: Props) {
  const { triggerProps, tooltip } = useTooltip(text, {
    // A plain span takes no focus, so its tooltip is only ever visual.
    describe: describe ?? (as === "button" && Boolean(text) && tooltipDescribes(text!, native["aria-label"])),
    describedBy: native["aria-describedby"],
  });
  return <>{createElement(as, { ...native, ...withTooltipHandlers(native, triggerProps) })}{tooltip}</>;
}

/** Native handlers run first, then the tooltip's; with no tooltip nothing is overridden. */
export function withTooltipHandlers(native: object, tip: TooltipTriggerProps) {
  const own = native as Record<string, unknown>;
  const out: Record<string, unknown> = { ...tip };
  for (const name of ["onPointerOver", "onPointerLeave", "onPointerDown", "onFocus", "onBlur"] as const) {
    if (tip[name]) out[name] = composeHandlers(own[name] as ((e: never) => void) | undefined, tip[name] as (e: never) => void);
  }
  return out;
}
