import { AppSelect } from "./AppSelect.tsx";
import { type MessageButton, type MessageButtonMode, messageButtonDef, saveMessageButtons, useMessageButtons, visibleMessageButtons } from "./messageButtonsPreference.ts";
import { FittingEditor } from "./FittingEditor.tsx";
import { ReorderList } from "./ReorderList.tsx";

export function MessageButtonsSettings() {
  const preference = useMessageButtons();
  const { hidden } = preference;
  const shown = visibleMessageButtons(preference);
  return (
    <section className="settings-section">
      <h2 className="settings-section-title">Message buttons</h2>
      <p className="settings-hint">
        Choose the buttons under each assistant message on this device. Drag or use the arrows to reorder.
      </p>
      <label className="settings-editor-master">
        <input type="checkbox" className="control-checkbox" checked={preference.enabled}
          onChange={event => saveMessageButtons({ ...preference, enabled: event.currentTarget.checked })} />
        <span className="settings-editor-name">Show message buttons</span>
      </label>
      <label className="settings-field">
        Display
        <AppSelect aria-label="Message button display" value={preference.mode} disabled={!preference.enabled}
          onChange={event => saveMessageButtons({ ...preference, mode: event.currentTarget.value as MessageButtonMode })}>
          <option value="always">Always show</option>
          <option value="on-demand">Show on demand</option>
        </AppSelect>
      </label>
      <p className="settings-hint">
        On demand shows the buttons for one message when you right-click it (mouse), tap it (touch)
        or press Enter on it. Press Escape or click elsewhere to hide them.
      </p>
      <FittingEditor>{horizontal => (
        <ReorderList
          horizontal={horizontal}
          items={preference.order}
          itemKey={id => id}
          itemName={id => messageButtonDef(id).label}
          renderLabel={id => (
            <label>
              <input type="checkbox" className="control-checkbox" checked={!hidden.includes(id)} disabled={!preference.enabled}
                onChange={event => saveMessageButtons({ ...preference, hidden: event.currentTarget.checked
                  ? hidden.filter(item => item !== id) : [...hidden, id] })} />
              <span className="settings-editor-name">{messageButtonDef(id).label}</span>
            </label>
          )}
          onReorder={items => saveMessageButtons({ ...preference, order: items as MessageButton[] })}
        />
      )}</FittingEditor>
      <div className="message-actions message-actions-preview" aria-label="Message buttons preview" inert>
        {shown.map(id => <span key={id} className="message-action">{messageButtonDef(id).label}</span>)}
      </div>
    </section>
  );
}
