import { useContext, type KeyboardEvent, type MouseEvent } from "react";
import { fetchRepoRemoteUrl } from "./api.ts";
import { isTauri } from "./runtime.ts";
import { openExternalTerminalUrl } from "./terminalLinks.ts";
import { TransientNoticeContext } from "./transientNotice.ts";
import type { Session } from "./types.ts";

export type RepositorySession = Pick<Session, "machine" | "cwd">;

function preopenBrowserRepoTab(): Window | null {
  if (typeof window === "undefined" || isTauri()) {
    return null;
  }
  const opened = window.open("about:blank", "_blank");
  if (opened) {
    try {
      opened.opener = null;
    } catch {
      /* ignore cross-browser opener assignment failures */
    }
  }
  return opened;
}

/**
 * Pointer and keyboard handlers that look up the session's repository URL and
 * open the page `pageUrl` derives from it. A failed lookup or a null page opens
 * nothing and shows the notice.
 */
export function useRepositoryLink(session: RepositorySession, pageUrl: (repositoryUrl: string) => string | null = url => url) {
  const { show } = useContext(TransientNoticeContext);
  const openPage = async () => {
    const preopened = preopenBrowserRepoTab();
    const repositoryUrl = await fetchRepoRemoteUrl(session.machine, session.cwd);
    const url = repositoryUrl ? pageUrl(repositoryUrl) : null;
    if (!url) {
      preopened?.close();
      show({ kind: "repository-unavailable", message: "Repository link unavailable" });
      return;
    }
    if (preopened) {
      try {
        preopened.location.replace(url);
        return;
      } catch {
        preopened.close();
      }
    }
    void openExternalTerminalUrl(url);
  };
  return {
    onClick: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void openPage();
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      void openPage();
    },
  };
}
