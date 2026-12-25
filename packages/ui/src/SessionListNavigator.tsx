import { IconButton } from "./IconButton.tsx";
import { useAutoHideScrollbar } from "./autoHideScrollbar.ts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useDismissOnOutside } from "./useDismissOnOutside.ts";
import { useMenuFocus } from "./useMenuFocus.ts";
import { SessionPageIndex, type SessionPageIndexProps } from "./SessionPageIndex.tsx";
import type { MachineColorMap } from "./machineColors.ts";
import type { SessionPageSlice } from "./sessionListNavigation.ts";
import { SessionFiltersBar, type SessionFiltersBarProps } from "./SessionFiltersBar.tsx";
export interface SessionListNavigatorProps extends SessionFiltersBarProps {
  readonly page: number;
  readonly pageCount: number;
  readonly activity?: SessionPageIndexProps["activity"];
  /** Sessions on each page, in list order, for the page picker. */
  readonly pages: readonly SessionPageSlice[];
  readonly machineColors: MachineColorMap;
  readonly onPageChange: (page: number) => void;
  /** Status notice for the count row on phones and the header end on desktop. */
  readonly statusNotice?: import("react").ReactNode;
}
export function SessionListNavigator({ page: requestedPage, pageCount: rawPageCount, pages, machineColors, activity, onPageChange, statusNotice, ...filters }: SessionListNavigatorProps) {
  // Desktop always shows the pager so its header row keeps one layout (no sessions reads 1 / 1);
  // a phone drops the pager row when there is only one page.
  const pageCount = Math.max(1, rawPageCount), page = Math.min(Math.max(1, requestedPage), pageCount), singlePage = pageCount <= 1;
  const showPager = !(filters.mobile && singlePage);
  const [pagePickerOpen, setPagePickerOpen] = useState(false);
  const pickerId = useId();
  const menuRef = useRef<HTMLDivElement>(null), triggerRef = useRef<HTMLButtonElement>(null);
  const closePicker = useCallback(() => setPagePickerOpen(false), []);
  useDismissOnOutside(pagePickerOpen, ".session-list-page-picker", closePicker);
  useAutoHideScrollbar(menuRef, pagePickerOpen);
  // Start on the current page, so a long menu opens scrolled to it.
  useEffect(() => { if (pagePickerOpen) menuRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus(); }, [pagePickerOpen]);
  const menuFocus = useMenuFocus({ open: pagePickerOpen, menuRef, triggerRef, onClose: closePicker });
  return <div className="session-list-navigator"><SessionFiltersBar {...filters} compactHeader statusNotice={statusNotice}>
    {showPager ? <span className="session-list-pagination" role="group" aria-label={`Page ${page} of ${pageCount}`}>
      <IconButton preset="standard" className="session-list-page-button" type="button" aria-label="Previous page" disabled={singlePage} onClick={() => onPageChange(page - 1)}>‹</IconButton>
      <span className="session-list-page-picker">
        <button ref={triggerRef} id={`${pickerId}-trigger`} className="control-trigger session-list-page-label" type="button" aria-label={`Choose page, currently ${page} of ${pageCount}`}
          aria-haspopup="menu" aria-expanded={pagePickerOpen} aria-controls={pickerId} disabled={singlePage} onClick={() => setPagePickerOpen(value => !value)}>{page} / {pageCount}</button>
        {pagePickerOpen ? <div ref={menuRef} id={pickerId} className="session-list-page-menu auto-hide-scrollbar" role="menu" aria-label="Choose page" onKeyDown={menuFocus.onKeyDown}>
          <SessionPageIndex activity={activity} pages={pages} currentPage={page} variant="menu" machineColors={machineColors} onSelect={(target) => { onPageChange(target); closePicker(); }} />
        </div> : null}
      </span>
      <IconButton preset="standard" className="session-list-page-button" type="button" aria-label="Next page" disabled={singlePage} onClick={() => onPageChange(page + 1)}>›</IconButton>
    </span> : null}
  </SessionFiltersBar></div>;
}
