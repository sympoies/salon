import { useContext, useEffect, useState } from "react";
import { markdownToPlainText } from "./markdownPlainText.ts";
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

/** The buttons under an assistant message, chosen and ordered in Settings. */
export function MessageActions({ text }: { readonly text: string }) {
  const providers = useContext(SynthesisProviders);
  const ids = visibleMessageButtons(useMessageButtons())
    .filter(id => messageButtonDef(id).available({ speechAvailable: providers.length > 0 }));
  if (!ids.length) return null;
  return <div className="message-actions">
    {ids.map(id => id === "read-aloud"
      ? <ReadAloud key={id} providers={providers} text={text} />
      : <CopyButton key={id} id={id} text={text} />)}
  </div>;
}
