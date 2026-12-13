import { useEffect, useState, type FocusEvent, type FormEvent, type KeyboardEvent } from "react";
import { IconButton } from "./IconButton.tsx";
import { CheckIcon, CloseIcon } from "./icons.tsx";
import { useShortcutClose } from "./useShortcutClose.ts";
import { MAX_SESSION_TITLE_LEN, normalizeSessionTitle } from "./sessionTitle.ts";

export interface InlineTitleEditorProps {
  readonly initialValue: string;
  readonly formClassName: string;
  readonly inputClassName: string;
  readonly onSave: (title: string | null) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly stopClickPropagation?: boolean;
}

export function InlineTitleEditor({
  initialValue,
  formClassName,
  inputClassName,
  onSave,
  onCancel,
  stopClickPropagation = false,
}: InlineTitleEditorProps) {
  const [draft, setDraft] = useState(initialValue);
  useShortcutClose("rename", onCancel);

  useEffect(() => {
    setDraft(initialValue);
  }, [initialValue]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void onSave(normalizeSessionTitle(draft));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLFormElement>) => {
    const next = event.relatedTarget;
    // Focus moving between the input and the buttons keeps the edit alive.
    if (next && event.currentTarget.contains(next)) return;
    // A missing relatedTarget means focus left the document (window or app
    // blur, browser UI): switching away must not discard the draft.
    if (!next) return;
    onCancel();
  };

  return (
    <form
      className={formClassName}
      onClick={stopClickPropagation ? (event) => event.stopPropagation() : undefined}
      onSubmit={submit}
      onBlur={handleBlur}
    >
      <input
        className={inputClassName}
        value={draft}
        autoFocus
        maxLength={MAX_SESSION_TITLE_LEN}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <IconButton
        preset="compact"
        className="title-editor-action"
        type="submit"
        aria-label="Save title"
      >
        <CheckIcon />
      </IconButton>
      <IconButton
        preset="compact"
        className="title-editor-action"
        type="button"
        aria-label="Cancel rename"
        onClick={onCancel}
      >
        <CloseIcon />
      </IconButton>
    </form>
  );
}
