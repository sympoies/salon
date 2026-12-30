import { useState } from "react";
import { outgoingReplyCopyText } from "./attachmentPaths.ts";
import { copyTextToClipboard } from "./clipboard.ts";
import { useSharedOutbox, type LostReply } from "./sharedOutboxClient.ts";

function LostReplyNotice({ reply, onDismiss }: { readonly reply: LostReply; readonly onDismiss: () => void }) {
  const [copy, setCopy] = useState<string>();
  const text = outgoingReplyCopyText(reply.text, reply.target.id, reply.attachments);
  return <section className="banner warn create-prompt-recovery" role="alert">
    <p>{reply.outcome === "unknown"
      ? "The session was removed before Salon could confirm this reply. It may have arrived."
      : "Not delivered. The session was removed before it received this reply."}</p>
    <p>Session: {reply.title} ({reply.target.machine})</p>
    <textarea aria-label="Reply text" readOnly rows={3} value={text} onFocus={event => event.currentTarget.select()} />
    <div className="create-prompt-recovery-actions">
      {copy ? <span role="status">{copy}</span> : null}
      <button type="button" className="btn" onClick={() => void copyTextToClipboard(text).then(outcome =>
        setCopy(outcome === "copied" ? "Copied." : "Could not copy. Select the text instead."))}>Copy</button>
      <button type="button" className="btn ghost" onClick={onDismiss}>Dismiss</button>
    </div>
  </section>;
}

/** Replies whose conversation is gone. They stay until the sender dismisses them. */
export function LostReplies() {
  const client = useSharedOutbox();
  const replies = client.lostReplies();
  return replies.length ? <div className="lost-replies" aria-label="Unconfirmed replies" role="group">
    {replies.map(reply => <LostReplyNotice key={reply.id} reply={reply}
      onDismiss={() => void client.dismissLost(reply.target, reply.id).catch(() => {})} />)}
  </div> : null;
}
