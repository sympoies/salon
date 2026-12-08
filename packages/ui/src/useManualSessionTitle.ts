import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
} from "react";
import {
  listSessions,
  updateSessionTitle,
  type ApiResult,
  type UpdateSessionTitleResult,
} from "./api.ts";
import { sessionKey } from "./layout.ts";
import type { DashboardSession, Session, SessionsResponse } from "./types.ts";
import {
  emptySessionTitleState,
  userSessionTitleState,
  type SessionTitleState,
} from "@agent-console/shared/title";

const TITLE_PATCH_TIMEOUT_MS = 15_000;
const MAX_MANUAL_TITLE_CONFLICT_RETRIES = 2;

interface ManualTitleUpdateAttempt {
  readonly token: symbol;
}

interface UseManualSessionTitleOptions {
  readonly applyLiveSessionList: (res: SessionsResponse) => void;
  readonly enabledMachinesRef: RefObject<readonly string[]>;
  readonly liveRef: RefObject<boolean>;
  readonly liveSessionKeys?: ReadonlySet<string>;
  readonly refresh: () => Promise<void>;
  readonly sessionsByKey: ReadonlyMap<string, Session>;
  readonly setSessions: Dispatch<SetStateAction<DashboardSession[]>>;
}

export interface UseManualSessionTitleResult {
  readonly updateManualSessionTitle: (session: Session, title: string | null) => Promise<ApiResult>;
}

// Manual title editing (the title dropdown and inline editor) is the only way
// a user changes a session title. Each rename is a compare-and-swap PATCH
// fenced on the observed title revision and session incarnation, serialized
// per session so concurrent renames land in order, with a bounded retry when
// the daemon reports the title moved underneath the edit.
export function useManualSessionTitle({
  applyLiveSessionList,
  enabledMachinesRef,
  liveRef,
  liveSessionKeys,
  refresh,
  sessionsByKey,
  setSessions,
}: UseManualSessionTitleOptions): UseManualSessionTitleResult {
  const titleRevisionsRef = useRef<Map<string, number>>(new Map());
  const titleRevisionIncarnationsRef = useRef<Map<string, string>>(new Map());
  const titleCasCapabilitiesRef = useRef<Set<string>>(new Set());
  const titlePatchTailsRef = useRef<Map<string, Promise<void>>>(new Map());
  const titlePatchAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const manualTitleUpdateAttemptsRef = useRef<Map<string, ManualTitleUpdateAttempt>>(new Map());
  const hookActiveRef = useRef(true);
  const sessionsByKeyRef = useRef(sessionsByKey);
  const sessionIncarnationsRef = useRef<Map<string, string>>(new Map());
  sessionsByKeyRef.current = sessionsByKey;

  // Keep the cached compare-and-swap state aligned with the rendered session
  // list. A session whose incarnation changed (for example after a resume) is
  // a different runtime record: cached revisions, queued patches and pending
  // manual attempts belong to the previous incarnation and are dropped.
  for (const [key, session] of sessionsByKey) {
    const incarnation = session.session_incarnation;
    const previousIncarnation = sessionIncarnationsRef.current.get(key);
    const cachedRevisionIncarnation = titleRevisionIncarnationsRef.current.get(key);
    if (
      incarnation
      && (
        (previousIncarnation !== undefined && incarnation !== previousIncarnation)
        || (cachedRevisionIncarnation !== undefined && incarnation !== cachedRevisionIncarnation)
      )
    ) {
      titleRevisionsRef.current.delete(key);
      titleRevisionIncarnationsRef.current.delete(key);
      titleCasCapabilitiesRef.current.delete(key);
      titlePatchTailsRef.current.delete(key);
      manualTitleUpdateAttemptsRef.current.delete(key);
    }
    if (incarnation) {
      sessionIncarnationsRef.current.set(key, incarnation);
    }
    const revision = session.title_revision;
    const known = titleRevisionsRef.current.get(key);
    const knownIncarnation = titleRevisionIncarnationsRef.current.get(key);
    if (revision !== undefined && incarnation) {
      titleCasCapabilitiesRef.current.add(key);
      if (knownIncarnation !== incarnation || known === undefined || revision >= known) {
        titleRevisionsRef.current.set(key, revision);
        titleRevisionIncarnationsRef.current.set(key, incarnation);
      }
    } else {
      titleCasCapabilitiesRef.current.delete(key);
      titleRevisionsRef.current.delete(key);
      titleRevisionIncarnationsRef.current.delete(key);
    }
  }

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    hookActiveRef.current = true;
    return () => {
      hookActiveRef.current = false;
      titleRevisionsRef.current.clear();
      titleRevisionIncarnationsRef.current.clear();
      titleCasCapabilitiesRef.current.clear();
      titlePatchTailsRef.current.clear();
      manualTitleUpdateAttemptsRef.current.clear();
      for (const controller of titlePatchAbortControllersRef.current) {
        controller.abort();
      }
      titlePatchAbortControllersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const hasLiveSession = (key: string) => liveSessionKeys?.has(key) ?? sessionsByKey.has(key);
    for (const key of titleRevisionsRef.current.keys()) {
      if (!hasLiveSession(key)) {
        titleRevisionsRef.current.delete(key);
        titleRevisionIncarnationsRef.current.delete(key);
        titleCasCapabilitiesRef.current.delete(key);
      }
    }
    for (const key of manualTitleUpdateAttemptsRef.current.keys()) {
      if (!hasLiveSession(key)) {
        manualTitleUpdateAttemptsRef.current.delete(key);
      }
    }
  }, [liveSessionKeys, sessionsByKey]);

  const enqueueTitlePatch = useCallback((
    key: string,
    action: () => Promise<UpdateSessionTitleResult>,
  ): Promise<UpdateSessionTitleResult> => {
    const previous = titlePatchTailsRef.current.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(action);
    const tail = result.then(() => undefined, () => undefined);
    titlePatchTailsRef.current.set(key, tail);
    void tail.then(() => {
      if (titlePatchTailsRef.current.get(key) === tail) {
        titlePatchTailsRef.current.delete(key);
      }
    });
    return result;
  }, []);

  const updateTitleWithTimeout = useCallback((
    key: string,
    machine: string,
    id: string,
    title: string | null,
    expectedTitleRevision: number | undefined,
    expectedSessionIncarnation: string | undefined,
    expectedSessionTitle: string | null | undefined,
    titleState?: SessionTitleState,
  ): Promise<UpdateSessionTitleResult> => {
    const hasTitleCas = titleCasCapabilitiesRef.current.has(key);
    if (!hasTitleCas || expectedTitleRevision === undefined) {
      return Promise.resolve({
        ok: false,
        error: "session daemon does not expose title revision support",
      });
    }
    if (!expectedSessionIncarnation) {
      return Promise.resolve({
        ok: false,
        error: "session daemon does not expose a unique session incarnation",
      });
    }
    if (expectedSessionTitle === undefined) {
      return Promise.resolve({
        ok: false,
        error: "session daemon does not expose the observed title state",
      });
    }
    const controller = new AbortController();
    titlePatchAbortControllersRef.current.add(controller);
    return new Promise<UpdateSessionTitleResult>((resolve) => {
      let settled = false;
      const finish = (result: UpdateSessionTitleResult) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        titlePatchAbortControllersRef.current.delete(controller);
        const renderedSession = sessionsByKeyRef.current.get(key);
        const responseMatchesCurrentIncarnation = renderedSession === undefined
          || renderedSession.session_incarnation === expectedSessionIncarnation;
        if (result.titleRevision !== undefined && hasTitleCas && responseMatchesCurrentIncarnation) {
          titleCasCapabilitiesRef.current.add(key);
          titleRevisionsRef.current.set(key, result.titleRevision);
          titleRevisionIncarnationsRef.current.set(key, expectedSessionIncarnation);
        }
        resolve(result);
      };
      const timer = setTimeout(() => {
        controller.abort();
        finish({ ok: false, error: "title update timed out" });
      }, TITLE_PATCH_TIMEOUT_MS);
      void updateSessionTitle(
        machine,
        id,
        title,
        controller.signal,
        expectedTitleRevision,
        expectedSessionIncarnation,
        expectedSessionTitle,
        titleState,
      ).then(
        finish,
        (error: unknown) => finish({
          ok: false,
          error: error instanceof Error && error.message ? error.message : "title update failed",
        }),
      );
    });
  }, []);

  const rememberSessionTitle = useCallback((
    machine: string,
    id: string,
    title: string | null,
    titleState?: SessionTitleState,
    expectedSessionIncarnation?: string,
  ) => {
    const key = `${machine}/${id}`;
    const titleRevision = titleRevisionsRef.current.get(key);
    setSessions((prev) => prev.map((item) => {
      if (
        item.machine !== machine
        || item.id !== id
        || (
          expectedSessionIncarnation !== undefined
          && item.session_incarnation !== expectedSessionIncarnation
        )
      ) {
        return item;
      }
      return {
        ...item,
        title,
        ...(titleState ? { title_state: titleState } : {}),
        ...(titleRevision === undefined ? {} : { title_revision: titleRevision }),
      };
    }));
  }, [setSessions]);

  const updateManualSessionTitle = useCallback(async (session: Session, title: string | null): Promise<ApiResult> => {
    const key = sessionKey(session);
    const attempt: ManualTitleUpdateAttempt = { token: Symbol(key) };
    manualTitleUpdateAttemptsRef.current.set(key, attempt);

    let result: ApiResult;
    const manualTitleState = (title ? userSessionTitleState(title) : null) ?? emptySessionTitleState();
    const canonicalTitle = manualTitleState.topic;
    const structuredTitleState = session.title_state_supported === true
      ? manualTitleState ?? undefined
      : undefined;
    try {
      result = await enqueueTitlePatch(key, async () => {
        if (!hookActiveRef.current) {
          return { ok: false, error: "title controller unmounted" };
        }
        let expectedSessionTitle = session.title ?? null;
        let candidate = await updateTitleWithTimeout(
          key,
          session.machine,
          session.id,
          canonicalTitle,
          titleRevisionsRef.current.get(key),
          session.session_incarnation,
          expectedSessionTitle,
          structuredTitleState,
        );
        for (
          let retry = 0;
          candidate.conflict && retry < MAX_MANUAL_TITLE_CONFLICT_RETRIES;
          retry += 1
        ) {
          if (candidate.actualTitle === undefined) {
            break;
          }
          expectedSessionTitle = candidate.actualTitle;
          candidate = await updateTitleWithTimeout(
            key,
            session.machine,
            session.id,
            canonicalTitle,
            titleRevisionsRef.current.get(key),
            session.session_incarnation,
            expectedSessionTitle,
            structuredTitleState,
          );
        }
        return candidate;
      });
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error && error.message ? error.message : "title update failed",
      };
    }
    // A newer manual rename for the same session took over: its attempt owns
    // the follow-up, so this stale attempt leaves the rendered state alone.
    if (manualTitleUpdateAttemptsRef.current.get(key)?.token !== attempt.token) {
      return result;
    }
    manualTitleUpdateAttemptsRef.current.delete(key);
    if (!result.ok) {
      // Re-sync the cached compare-and-swap state from the authoritative list
      // so the next edit fences on the title the daemon actually holds, then
      // refresh the rendered list back to that authoritative title.
      try {
        const response = await listSessions(enabledMachinesRef.current);
        if (liveRef.current) {
          applyLiveSessionList(response);
        }
        const authoritativeSession = response.sessions.find((item) => sessionKey(item) === key);
        if (
          authoritativeSession?.title_revision !== undefined
          && authoritativeSession.session_incarnation
        ) {
          titleRevisionsRef.current.set(key, authoritativeSession.title_revision);
          titleRevisionIncarnationsRef.current.set(key, authoritativeSession.session_incarnation);
          titleCasCapabilitiesRef.current.add(key);
        } else if (authoritativeSession) {
          titleRevisionsRef.current.delete(key);
          titleRevisionIncarnationsRef.current.delete(key);
          titleCasCapabilitiesRef.current.delete(key);
        }
      } catch {
        // Keep the cached compare-and-swap state when the list is unreachable.
      }
      void refreshRef.current();
      return result;
    }

    rememberSessionTitle(
      session.machine,
      session.id,
      canonicalTitle,
      structuredTitleState,
      session.session_incarnation,
    );
    return result;
  }, [
    applyLiveSessionList,
    enabledMachinesRef,
    enqueueTitlePatch,
    liveRef,
    rememberSessionTitle,
    updateTitleWithTimeout,
  ]);

  return { updateManualSessionTitle };
}