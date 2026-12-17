import { useContext, useEffect, useRef, useState } from "react";
import { markdownToPlainText } from "./markdownPlainText.ts";
import { setOpenMessage, useOpenMessage } from "./messageActionsOpen.ts";
import { messageButtonDef, useMessageButtons, visibleMessageButtons } from "./messageButtonsPreference.ts";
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

/** The buttons under an assistant message, chosen and ordered in Settings; in on-demand mode only while asked for. */
export function MessageActions({ text, messageKey }: { readonly text: string; readonly messageKey: string }) {
  const providers = useContext(SynthesisProviders);
  const preference = useMessageButtons();
  const open = useOpenMessage() === messageKey;
  // Read aloud keeps playing, with its Stop control, even after the row is dismissed.
  const [reading, setReading] = useState(false);
  const shown = preference.mode === "always" || open;
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    // Escape, or a press outside this message, hides the row.
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpenMessage(null); };
    const onPress = (event: Event) => {
      if (!row.current?.closest("article")?.contains(event.target as Node)) setOpenMessage(null);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  }, [open]);
  const ids = visibleMessageButtons(preference)
    .filter(id => messageButtonDef(id).available({ speechAvailable: providers.length > 0 }));
  const visible = shown ? ids : reading ? ids.filter(id => id === "read-aloud") : [];
  if (!visible.length) return null;
  return <div className="message-actions" ref={row}>
    {visible.map(id => id === "read-aloud"
      ? <ReadAloud key={id} providers={providers} text={text} onActive={setReading} />
      : <CopyButton key={id} id={id} text={text} />)}
  </div>;
}
