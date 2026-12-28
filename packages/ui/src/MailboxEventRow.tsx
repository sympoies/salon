import { useMemo, useRef, type PointerEvent, type ReactNode } from "react";
import type { MailboxEvent } from "@agent-console/shared";
import { parser, RuleType, type MarkdownToJSX } from "markdown-to-jsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { loadMailboxRowsExpanded } from "./mailboxRowPreference.ts";

function mailboxPreview(body: string): string {
  const nodes = parser(body.slice(0, 2000).replace(/<!--[\s\S]*?-->|<\/?([A-Za-z][\w-]*)(?:\s[^>]*)?\s*\/?>/g, (_tag, name: string | undefined) =>
    name && /^(?:p|div|br|li|h[1-6]|blockquote|pre|tr)$/i.test(name) ? " " : ""), { disableFrontmatter: true });
  const text = (node: MarkdownToJSX.ASTNode): string => {
    if (node.type === RuleType.text || node.type === RuleType.codeInline || node.type === RuleType.codeBlock) return node.text;
    if (node.type === RuleType.image) return node.alt ?? "";
    if ("children" in node && node.children) return node.children.map(text).join("");
    if (node.type === RuleType.orderedList || node.type === RuleType.unorderedList) return node.items.map(item => item.map(text).join("")).join(" ");
    if (node.type === RuleType.table) return [...node.header, ...node.cells.flat()].map(cell => cell.map(text).join("")).join(" ");
    return " ";
  };
  return nodes.map(text).join(" ").replace(/\s+/g, " ").trim();
}

/** `details` carries the role and full title into the expanded metadata when an identity replaces the title in the row. */
export interface SenderIdentity { readonly display: string; readonly accessible: string; readonly details?: string }

/** A boxless row for the agent reading or acknowledging a mailbox message; the body is peer text, shown as Markdown only. */
export function MailboxEventRow({ event, body, time, resolveSenderTitle }: { readonly event: MailboxEvent; readonly body: string; readonly time: ReactNode; readonly resolveSenderTitle: (machine: string, id: string) => SenderIdentity | undefined }) {
  const state = event.state === "acknowledged" ? "Acknowledged" : "Read";
  const sender = event.sender;
  const id = sender.kind === "service" ? sender.service_id : sender.session_id;
  const identity = sender.kind === "session" ? resolveSenderTitle(sender.machine, id) : undefined;
  const title = identity?.accessible;
  const shown = identity?.display ?? (sender.kind === "service" ? id : id.slice(0, 8));
  const preview = useMemo(() => mailboxPreview(body), [body]);
  const label = `Mailbox ${title ? `${title}, ` : ""}${id}, ${sender.machine}, ${event.category}, ${state}${preview ? `, ${preview}` : ""}`;
  const hoverRef = useRef<HTMLSpanElement>(null);
  const pointerX = useRef<number | null>(null);
  // Open the preview above the row when it would cross the conversation pane's bottom edge and there is more room above.
  // A preview that does not fit below is limited to the room on its side, so it stays inside a short pane.
  const placeVertically = () => {
    const hover = hoverRef.current, pane = hover?.closest(".history-messages")?.getBoundingClientRect();
    if (!hover?.parentElement || !pane) return;
    hover.classList.remove("is-above");
    hover.style.maxHeight = "";
    const row = hover.parentElement.getBoundingClientRect(), box = hover.getBoundingClientRect();
    if (box.bottom <= pane.bottom) return;
    const above = row.top - pane.top, below = pane.bottom - row.bottom, gap = box.top - row.bottom;
    hover.classList.toggle("is-above", above > below);
    hover.style.maxHeight = `${Math.max(above, below) - gap}px`;
  };
  // Open the hover preview under the pointer: its left edge at the pointer, or its right edge when the row has no room
  // on the right; when the preview is wide enough that neither side fits, centered on the pointer and clamped inside the row.
  // The preview has no width while the row is expanded, so collapsing the row places it again.
  const placeHover = () => {
    const hover = hoverRef.current, summary = hover?.parentElement;
    if (!hover || !summary) return;
    if (pointerX.current !== null) {
      const row = summary.getBoundingClientRect(), x = pointerX.current - row.left, width = hover.offsetWidth;
      const left = x + width <= row.width ? x : x - width >= 0 ? x - width : Math.min(Math.max(0, x - width / 2), row.width - width);
      summary.style.setProperty("--hover-x", `${left}px`);
    }
    placeVertically();
  };
  const enter = (pointer: PointerEvent<HTMLElement>) => {
    if (pointer.pointerType === "touch") return;
    pointerX.current = pointer.clientX;
    placeHover();
  };
  const leave = (pointer: PointerEvent<HTMLElement>) => {
    pointerX.current = null;
    pointer.currentTarget.style.removeProperty("--hover-x");
  };
  return <div className="session-notice mailbox-event">
    <details className="mailbox-event-disclosure" open={loadMailboxRowsExpanded()} onToggle={placeHover}>
      <summary aria-label={label} onFocus={placeVertically} onPointerEnter={enter} onPointerLeave={leave}>
        <span className="session-notice-label">Mailbox</span>
        <span className="mailbox-event-from">{shown}</span>
        {preview ? <span className="mailbox-event-preview" aria-hidden="true">{preview}</span> : null}
        {event.category !== "uncategorized" && <span className={`mailbox-event-category is-${event.category}`}>{event.category}</span>}
        {event.state === "acknowledged" && <span className="mailbox-event-state" aria-hidden="true">✓</span>}
        {time}
        <span className="mailbox-event-hover" aria-hidden="true" ref={hoverRef}>
          <span className="mailbox-event-hover-head">{shown} · {event.category} · {state}</span>
          {preview ? <span className="mailbox-event-hover-body">{preview}</span> : null}
        </span>
      </summary>
      <div className="mailbox-event-body">
        <div className="mailbox-event-metadata">{identity?.details ? `${identity.details} · ` : ""}{id} · {sender.machine}</div>
        {/* A body that began with a notice marker arrives behind one LF; it is shown as plain text, never as a nested notice. */}
        {event.body_prefix === "lf" ? <pre className="mailbox-event-plain">{body.startsWith("\n") ? body.slice(1) : body}</pre>
          : body.trim() ? <MessageMarkdown text={body} /> : <p>Message body unavailable</p>}
      </div>
    </details>
  </div>;
}
