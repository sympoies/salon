import { ReorderList } from "./ReorderList.tsx";
import { saveSessionRow, useSessionRow } from "./sessionRowPreference.ts";

const labels = { status: "Status", agent: "Agent", role: "Role", repo: "Repo" };

export function SessionRowSettings() {
  const row = useSessionRow();
  return (
    <section className="settings-section">
      <h2 className="settings-section-title">Session rows</h2>
      <p className="settings-hint">
        Choose what to show in the page rail and menu on this device. Drag or use the arrows to reorder.
        Only the rail shows the repo badge. The title stays last.
      </p>
      <div className="session-row-settings">
        <ReorderList
          horizontal
          items={row.order.filter(id => id !== "title")}
          itemKey={id => id}
          itemName={id => labels[id]}
          renderLabel={id => (
            <label>
              <input type="checkbox" className="control-checkbox" checked={!row.hidden.includes(id)}
                onChange={event => saveSessionRow({ ...row, hidden: event.currentTarget.checked
                  ? row.hidden.filter(item => item !== id) : [...row.hidden, id] })} />
              {labels[id]}
            </label>
          )}
          onReorder={items => saveSessionRow({ ...row, order: [...items, "title"] })}
        />
        <label><input type="checkbox" className="control-checkbox" checked disabled />Title</label>
      </div>
    </section>
  );
}
