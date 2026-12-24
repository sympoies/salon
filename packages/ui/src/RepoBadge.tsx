import type { CSSProperties } from "react";
import { compactRepoBadgeLines } from "./format.ts";
import { machineColorRgb, resolveMachineColor, type MachineColorMap } from "./machineColors.ts";
import { useDisplayDefaults } from "./extensions.tsx";
import { Tooltipped } from "./Tooltipped.tsx";

function machineAccentStyle(machine: string | undefined, machineColors: MachineColorMap, defaults: MachineColorMap): CSSProperties | undefined {
  if (!machine) {
    return undefined;
  }
  const color = resolveMachineColor(machine, machineColors, defaults);
  return {
    "--machine-accent": color,
    "--machine-accent-rgb": machineColorRgb(color),
  } as CSSProperties;
}

/** The repo label beside a session, tinted with its machine colour. Kept apart from the session card so light surfaces can reuse it. */
export function RepoBadge({
  label,
  machine,
  machineColors,
  singleLine = false,
  ownTooltip = true,
}: {
  readonly label: string;
  readonly machine?: string;
  readonly machineColors: MachineColorMap;
  readonly singleLine?: boolean;
  /** False inside a trigger whose tooltip already names the repo. */
  readonly ownTooltip?: boolean;
}) {
  const lines = singleLine ? [label.trim() || "unknown"] : compactRepoBadgeLines(label);
  const { machineColorDefaults } = useDisplayDefaults();
  return (
    <Tooltipped as="span"
      className={`repo-badge ${lines.length > 1 ? "split" : ""}`}
      style={machineAccentStyle(machine, machineColors, machineColorDefaults)}
      tooltip={ownTooltip ? label : null}
      aria-label={label}
    >
      {lines.map((line, index) => (
        <span className="repo-badge-line" key={`${line}-${index}`}>
          {line}
        </span>
      ))}
    </Tooltipped>
  );
}