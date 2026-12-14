import { useEffect, useState, type FocusEvent, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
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

  // Escape is handled on the form so it cancels from the input and from either
  // action button (a keydown on a button bubbles to the form).
  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
  };

  // In some webviews a press does not focus the button (macOS Safari and
  // Firefox), so the press would blur the input with a null relatedTarget
  // while the document keeps focus, and the blur handler below would cancel
  // the edit before the click completes. Preventing the press's default
  // keeps focus on the input so the click always finishes.
  const preventPressFocusChange = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
  };

  const handleBlur = (event: FocusEvent<HTMLFormElement>) => {
    const next = event.relatedTarget;
    // Focus moving between the input and the buttons keeps the edit alive.
    if (next && event.currentTarget.contains(next)) return;
    if (next) {
      // Focus moved to a control outside the editor: cancel.
      onCancel();
      return;
    }
    // A missing relatedTarget means focus left the element without a focus
    // target. document.hasFocus() separates the two cases: it turns false for
    // a window or app blur (switching away must not discard the draft) and
    // stays true for a click on non-focusable page content, which is the
    // issue's "clicking elsewhere" and cancels the edit.
    if (!document.hasFocus()) return;
    onCancel();
  };

  return (
    <form
      className={formClassName}
      onClick={stopClickPropagation ? (event) => event.stopPropagation() : undefined}
      onSubmit={submit}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <input
        className={inputClassName}
        value={draft}
        autoFocus
        maxLength={MAX_SESSION_TITLE_LEN}
        onChange={(event) => setDraft(event.target.value)}
      />
      {/* The actions are a trailing cluster inside the input's border (see
          .title-editor-actions); the input class reserves the cluster width
          with padding-right so a long title never runs under the buttons. */}
      <span className="title-editor-actions">
        <IconButton
          preset="compact"
          className="title-editor-action title-editor-action--confirm"
          type="submit"
          aria-label="Save title"
          tooltip="Save title (Enter)"
          onMouseDown={preventPressFocusChange}
        >
          <CheckIcon />
        </IconButton>
        <IconButton
          preset="compact"
          className="title-editor-action title-editor-action--cancel"
          type="button"
          aria-label="Cancel rename"
          tooltip="Cancel (Esc)"
          onClick={onCancel}
          onMouseDown={preventPressFocusChange}
        >
          <CloseIcon />
        </IconButton>
      </span>
    </form>
  );
}
