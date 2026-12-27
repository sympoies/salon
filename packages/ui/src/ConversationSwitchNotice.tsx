import { useState } from "react";
import { conversationSwitchExplanation, conversationSwitchWaysOut, type ConversationNotOpened, type ConversationSwitch } from "@agent-console/shared/api";
import { copyTextToClipboard } from "./clipboard.ts";
import { settledConversationSwitch } from "./dashboardSessions.ts";
import type { DashboardSession } from "./types.ts";

/** The listed session that holds the conversation; undefined when the console does not list it. */
export type ConversationOwnerLookup = (machine: string, sessionId: string) =>
  { readonly label: string; readonly open?: (() => void) | undefined } | undefined;

/**
 * Says that the provider shows, or showed before the last resume, another conversation than the one
 * the session is bound to. It shows the state and the ways out; it runs nothing.
 */
export function ConversationSwitchNotice({ session, conversationOwner }: {
  readonly session: DashboardSession;
  readonly conversationOwner?: ConversationOwnerLookup;
}) {
  const [copied, setCopied] = useState<{ readonly command: string; readonly ok: boolean } | null>(null);
  const shown = settledConversationSwitch(session);
  const notOpened = session.conversation_not_opened;
  if (!shown && !notOpened) return null;
  const explanation = (conversation: ConversationSwitch) => {
    const id = conversation.owner_session_id;
    if (id === undefined) return conversationSwitchExplanation(conversation.reason);
    const owner = conversationOwner?.(session.machine, id);
    const label = owner?.label ?? id;
    return <>{"Another active session holds that conversation: "}
      {owner?.open ? <button type="button" className="control-reference" onClick={owner.open}>{label}</button> : label}.</>;
  };
  const command = notOpened?.open_command;
  const copy = async (text: string) => setCopied({ command: text, ok: await copyTextToClipboard(text) === "copied" });
  // A resume that opened the bound conversation has no switch to follow, so only the other reasons add something.
  const explains = (conversation: ConversationNotOpened) => conversation.reason !== "conversation-rebind-required" && conversation.reason !== "unknown";
  return (
    <div className="conversation-switch-notice" role="status" data-testid="conversation-switch">
      {shown ? <p>
        {session.status === "stopped"
          ? "Before it stopped, the provider was in another conversation than the one this session is bound to. "
          : "The provider is in another conversation than the one this session is bound to. "}
        {explanation(shown)}
        {" Until this is settled, restarts and account switches are refused. "}
        {session.status === "stopped" ? "Recover opens the bound conversation." : conversationSwitchWaysOut(shown.reason)}
      </p> : null}
      {notOpened ? <p>
        {"The session resumed in the conversation it is bound to. The conversation that the provider showed before was not opened. "}
        {explains(notOpened) ? explanation(notOpened) : null}
        {command ? <>
          {command.startsWith("/") ? " To open it, type this in the session: " : " To open it, run this on the session's machine: "}
          <code>{command}</code>{" "}
          <button type="button" className="btn ghost" onClick={() => void copy(command)}>Copy command</button>
          {copied?.command === command ? <span>{copied.ok ? " Copied" : " Copy failed. Select and copy manually."}</span> : null}
        </> : null}
      </p> : null}
    </div>
  );
}
