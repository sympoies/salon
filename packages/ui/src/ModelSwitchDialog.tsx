import { useContext, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./Modal.tsx";
import { ModelSuggestionsContext, modelSwitchCommand } from "./modelSwitch.ts";
import type { Session } from "./types.ts";

/** Pick a model to replace one the provider no longer serves (#959). Only Switch sends anything. */
export function ModelSwitchDialog({ session, failedModel, onSwitch, onClose }: {
  readonly session: Session;
  readonly failedModel: string;
  readonly onSwitch: (command: string) => void;
  readonly onClose: () => void;
}) {
  const suggestions = useContext(ModelSuggestionsContext)(session, failedModel);
  const [model, setModel] = useState("");
  const headingId = useId();
  const listId = useId();
  // Focus a suggestion first, so a phone keyboard does not cover the list.
  const initialFocus = useRef<HTMLElement | null>(null);
  const command = modelSwitchCommand(model);
  const sent = useRef(false);
  const submit = () => {
    if (!command || sent.current) return;
    sent.current = true;
    onSwitch(command);
  };
  return createPortal(
    <Modal ariaLabelledby={headingId} className="model-switch" androidBackEntry="model-switch"
      backdropClassName="confirmation-backdrop" initialFocusRef={initialFocus} onClose={onClose}
      // Keys bubble through the portal to a conversation dialog, whose own Tab trap would take the focus.
      onDialogKeyDown={event => event.stopPropagation()}>
      <h2 id={headingId}>Switch model</h2>
      <p className="confirmation-message">{`${failedModel} is unavailable.`}</p>
      {suggestions.length > 0 ? <>
        <p id={listId} className="hint">Models reported by sessions on this machine</p>
        <div className="model-switch-options" role="group" aria-labelledby={listId}>
          {suggestions.map((name, index) => <button key={name} type="button" className="btn ghost" aria-pressed={model.trim() === name}
            ref={index === 0 ? node => { initialFocus.current = node; } : undefined} onClick={() => setModel(name)}>{name}</button>)}
        </div>
      </> : null}
      <form onSubmit={event => { event.preventDefault(); submit(); }}>
        <label>Model name
          <input ref={suggestions.length === 0 ? node => { initialFocus.current = node; } : undefined} type="text" value={model}
            autoCapitalize="none" autoComplete="off" autoCorrect="off" spellCheck={false} onChange={event => setModel(event.target.value)} />
        </label>
        <p className="hint">Claude Code also saves this model as the default for new sessions. It may ask you to confirm the switch in the terminal.</p>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={command === null}>Switch</button>
        </div>
      </form>
    </Modal>,
    document.body,
  );
}
