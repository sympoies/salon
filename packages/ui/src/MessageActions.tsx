import { useContext, useEffect, useRef, useState } from "react";
import { markdownToPlainText } from "./markdownPlainText.ts";
import { onOwnAction, setOpenMessage, useOpenMessage } from "./messageActionsOpen.ts";
import { availableMessageButtons, messageButtonDef, useMessageButtons } from "./messageButtonsPreference.ts";
import { ReadAloud, SynthesisProviders } from "./ReadAloud.tsx";
import { writeTerminalClipboardText } from "./terminalClipboard.ts";

function CopyButton({ id, text }: { readonly id: "copy" | "copy-plain"; readonly text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    const value = id === "copy" ? text : markdownToPlainText(text);
    void writeTerminalClipboardText(value).then(() => setCopied(true), () => {});
  };
  return <button type="button" className="message-action" data-message-action={id} onClick={copy}>
    {copied ? "Copied" : messageButtonDef(id).label}
  </button>;
}

function QuoteButton({ onQuote }: { readonly onQuote: () => void }) {
  return <button type="button" className="message-action" data-message-action="quote" onClick={onQuote}>
    {messageButtonDef("quote").label}
  </button>;
}

/** The buttons under an assistant message, chosen and ordered in Settings; in on-demand mode only while asked for. */
export function MessageActions({ text, messageKey, onQuote }: {
  readonly text: string;
  readonly messageKey: string;
  /** Appends a quote of this message to the reply draft; absent when the view has no editable composer. */
  readonly onQuote?: () => void;
}) {
  const providers = useContext(SynthesisProviders);
  const preference = useMessageButtons();
  const open = useOpenMessage() === messageKey;
  // Read aloud keeps playing, with its Stop control, and keeps a failure visible, even after the row is dismissed.
  const [keep, setKeep] = useState(false);
  const [dismissals, setDismissals] = useState(0);
  const shown = preference.mode === "always" || open;
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Dismiss actions exist only in Show on demand; Always show keeps a row, and its error, until the next Read aloud.
    if (preference.mode !== "on-demand" || (!open && !keep)) return undefined;
    // Escape, or a press outside this bubble, hides the row and clears a shown error. A row kept only for its
    // Read aloud must not close the message that is open now: its buttons would go before their click.
    const dismiss = () => { if (open) setOpenMessage(null); setDismissals(count => count + 1); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    const onPress = (event: Event) => {
      const target = event.target as Element;
      if (row.current?.closest(".history-bubble")?.contains(target)) return;
      // A press on any message's button row acts there: hiding this row or its error would move that button mid-press.
      if (target.closest(".message-actions")) return;
      // The other controls of this message, such as a tool row, keep the row: hiding it would move them mid-press.
      if (row.current?.closest("article")?.contains(target) && onOwnAction(target)) return;
      dismiss();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  }, [open, keep, preference.mode]);
  const ids = availableMessageButtons(preference, { speechAvailable: providers.length > 0, quoteAvailable: Boolean(onQuote) });
  const visible = shown ? ids : keep ? ids.filter(id => id === "read-aloud") : [];
  if (!visible.length) return null;
  return <div className="message-actions" ref={row}>
    {visible.map(id => {
      if (id === "read-aloud") return <ReadAloud key={id} providers={providers} text={text} onKeep={setKeep} clearSignal={dismissals} />;
      // Quote is only in `ids` when onQuote is present; the guard keeps the types honest.
      if (id === "quote") return onQuote ? <QuoteButton key={id} onQuote={onQuote} /> : null;
      return <CopyButton key={id} id={id} text={text} />;
    })}
  </div>;
}
