import type { SessionWork, SessionWorkRef } from "@agent-console/shared/lineage";
import type { ReactNode } from "react";
import { openExternalTerminalUrl } from "./terminalLinks.ts";

const SAFE_REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function refKey(ref: SessionWorkRef): string {
  return JSON.stringify([ref.provider, ref.repository, ref.number]);
}

function isLinkableRef(ref: SessionWorkRef): boolean {
  return ref.provider === "github" && SAFE_REPOSITORY_RE.test(ref.repository);
}

function refIssueUrl(ref: SessionWorkRef): string {
  return `https://github.com/${ref.repository}/issues/${ref.number}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REPO_TOKEN_RE = /[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/;

/**
 * Whether a bare `#n` occurrence starting at `hashIndex` may link to `ref`. A
 * bare number links only when it stands on its own (no repository-shaped text in
 * front of it) or when that text names this reference's repository — the full
 * `owner/repo` or its name part. Any other repository name in front of it,
 * including a same-number issue in a different repository, keeps the chip.
 */
function bareOccurrenceIsLinkable(title: string, hashIndex: number, ref: SessionWorkRef): boolean {
  const token = title.slice(0, hashIndex).match(REPO_TOKEN_RE)?.[0];
  if (token === undefined) return true;
  return token === ref.repository || token === ref.repository.split("/").at(-1);
}

interface WorkRefTitleMatch {
  readonly ref: SessionWorkRef;
  readonly start: number;
  readonly end: number;
}

/**
 * The title occurrences of the session's work references. A full
 * `owner/repo#n` occurrence is unambiguous because the title names the
 * repository. A bare `#n` occurrence only matches when exactly one reference
 * carries the number: a number shared by several references is ambiguous, so
 * those references keep their chips instead. The linked keys drive the chip
 * dedup so a reference carried by the title is never shown twice.
 */
function matchWorkRefsInTitle(title: string | null | undefined, work: SessionWork | null | undefined): {
  readonly matches: readonly WorkRefTitleMatch[];
  readonly linkedKeys: ReadonlySet<string>;
} {
  const empty = { matches: [] as readonly WorkRefTitleMatch[], linkedKeys: new Set<string>() };
  if (!work || !title) return empty;
  const refs = work.program ? [work.program, ...work.issues] : [...work.issues];
  if (refs.length === 0) return empty;
  // Duplicate entries describe the same target, so they never make a number ambiguous.
  const distinct = new Map<string, SessionWorkRef>();
  for (const ref of refs) distinct.set(refKey(ref), ref);
  const matches: WorkRefTitleMatch[] = [];
  const linkedKeys = new Set<string>();
  const covered: [number, number][] = [];
  for (const ref of distinct.values()) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(`${ref.repository}#${ref.number}`)}(?![A-Za-z0-9_])`);
    const found = pattern.exec(title);
    if (!found) continue;
    const start = found.index;
    const end = start + found[0].length;
    linkedKeys.add(refKey(ref));
    matches.push({ ref, start, end });
    covered.push([start, end]);
  }
  const numbers = new Map<number, number>();
  for (const ref of distinct.values()) numbers.set(ref.number, (numbers.get(ref.number) ?? 0) + 1);
  for (const ref of distinct.values()) {
    const key = refKey(ref);
    if (linkedKeys.has(key) || numbers.get(ref.number) !== 1) continue;
    const pattern = new RegExp(`#${ref.number}(?![A-Za-z0-9_])`, "g");
    let found: RegExpExecArray | null;
    while ((found = pattern.exec(title)) !== null) {
      const start = found.index;
      const end = start + found[0].length;
      if (covered.some(([coveredStart, coveredEnd]) => start < coveredEnd && coveredStart < end)) continue;
      if (!bareOccurrenceIsLinkable(title, start, ref)) continue;
      linkedKeys.add(key);
      matches.push({ ref, start, end });
      break;
    }
  }
  return { matches, linkedKeys };
}

/**
 * The session title with its work reference occurrences linked, under the
 * same safe repository and URL rules as the chips. Returns null when nothing
 * is linkable so the caller keeps the plain label. A link click opens the
 * issue and never reaches the title's menu handler.
 */
export function workRefTitleNodes(title: string | null | undefined, work: SessionWork | null | undefined): ReactNode {
  if (!title || !work) return null;
  const linkable = matchWorkRefsInTitle(title, work).matches
    .filter(match => isLinkableRef(match.ref))
    .sort((left, right) => left.start - right.start);
  if (linkable.length === 0) return null;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of linkable) {
    if (match.start < cursor) continue; // an emitted match already covers this text
    if (match.start > cursor) nodes.push(title.slice(cursor, match.start));
    const url = refIssueUrl(match.ref);
    nodes.push(<a key={match.start} href={url} target="_blank" rel="noopener noreferrer"
      onClick={event => { event.preventDefault(); event.stopPropagation(); void openExternalTerminalUrl(url); }}>
      {title.slice(match.start, match.end)}
    </a>);
    cursor = match.end;
  }
  if (cursor < title.length) nodes.push(title.slice(cursor));
  return <>{nodes}</>;
}

export function SessionWorkRefs({ title, work }: { readonly title?: string | null; readonly work?: SessionWork | null }) {
  if (!work) return null;
  const { linkedKeys } = matchWorkRefsInTitle(title, work);
  const program = work.program && !linkedKeys.has(refKey(work.program)) ? [work.program] : [];
  const issues = work.issues.filter(ref => !linkedKeys.has(refKey(ref)));
  const refs = [...program, ...issues.slice(0, 3)];
  const remaining = Math.max(0, issues.length - 3);
  if (!refs.length && !remaining) return null;
  return <span className="session-work-refs" onClick={event => event.stopPropagation()}>
    {refs.map((ref, index) => {
      const label = `${ref.repository.split("/").at(-1)}#${ref.number}`;
      const url = refIssueUrl(ref);
      return isLinkableRef(ref)
        ? <a key={index} className="control-reference" href={url} target="_blank" rel="noopener noreferrer" onClick={event => { event.preventDefault(); void openExternalTerminalUrl(url); }}>{label}</a>
        : <span key={index} className="control-reference">{label}</span>;
    })}
    {remaining ? <span>+{remaining}</span> : null}
  </span>;
}