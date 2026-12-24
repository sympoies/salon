import { useContext } from "react";
import { AppNameContext } from "./appName.ts";
import { IconButton } from "./IconButton.tsx";
import { AppIconContext } from "./appIcon.ts";
import { useTheme } from "./theme.ts";

export interface BrandTitleProps {
  readonly onMarkClick?: () => void;
  readonly markDisabled?: boolean;
  readonly markBusy?: boolean;
  readonly markTitle?: string;
}

export function BrandTitle({
  onMarkClick,
  markDisabled = false,
  markBusy = false,
  markTitle,
}: BrandTitleProps) {
  const appName = useContext(AppNameContext);
  const mark = onMarkClick ? (
    <IconButton preset="identity"
      className="brand-title-mark brand-title-mark-button is-icon-busy"
      type="button"
      aria-busy={markBusy ? "true" : undefined}
      aria-label={markTitle ?? "Check and repair sessions"}
      tooltip={markTitle ?? "Check and repair sessions"}
      disabled={markDisabled || markBusy}
      onClick={onMarkClick}
    >
      {markBusy ? <span className="btn-spinner" aria-hidden="true" /> : null}
      <BrandIcon />
    </IconButton>
  ) : <BrandMark />;

  return (
    <div className="brand-title">
      {mark}
      <h1>{appName}</h1>
    </div>
  );
}

function BrandIcon() {
  const icon = useContext(AppIconContext);
  const { resolved } = useTheme();
  return <img className="brand-title-icon" src={resolved === "dark" ? icon.dark : icon.light} alt="" />;
}

/** The logo alone, as a decorative mark. */
export function BrandMark() {
  return (
    <span className="brand-title-mark" aria-hidden="true">
      <BrandIcon />
    </span>
  );
}
