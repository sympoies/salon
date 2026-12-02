import type { ReactNode } from "react";
import type { MailboxEvent } from "@agent-console/shared";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { loadMailboxRowsExpanded } from "./mailboxRowPreference.ts";

/** A boxless row for the agent reading or acknowledging a mailbox message; the body is peer text, shown as Markdown only. */
export function MailboxEventRow({ event, body, time, resolveSenderTitle }: { readonly event: MailboxEvent; readonly body: string; readonly time: ReactNode; readonly resolveSenderTitle: (machine: string, id: string) => string | undefined }) {
  const state = event.state === "acknowledged" ? "Acknowledged" : "Read";
  const sender = event.sender;
  const id = sender.kind === "service" ? sender.service_id : sender.session_id;
  const title = sender.kind === "session" ? resolveSenderTitle(sender.machine, id) : undefined;
  const shown = title ?? (sender.kind === "service" ? id : id.slice(0, 8));
  const label = `Mailbox ${title ? `${title}, ` : ""}${id}, ${sender.machine}, ${event.category}, ${state}`;
  return <div className="session-notice mailbox-event">
    <details className="mailbox-event-disclosure" open={loadMailboxRowsExpanded()}>
      <summary aria-label={label} title={label}>
        <span className="session-notice-label">Mailbox</span>
        <span className="mailbox-event-from">{shown}</span>
        {event.category !== "uncategorized" && <span className={`mailbox-event-category is-${event.category}`}>{event.category}</span>}
        {event.state === "acknowledged" && <span className="mailbox-event-state" aria-hidden="true">✓</span>}
        {time}
      </summary>
      <div className="mailbox-event-body">
        <div className="mailbox-event-metadata">{id} · {sender.machine}</div>
        {/* A body that began with a notice marker arrives behind one LF; it is shown as plain text, never as a nested notice. */}
        {event.body_prefix === "lf" ? <pre className="mailbox-event-plain">{body.startsWith("\n") ? body.slice(1) : body}</pre>
          : body.trim() ? <MessageMarkdown text={body} /> : <p>Message body unavailable</p>}
      </div>
    </details>
  </div>;
}
