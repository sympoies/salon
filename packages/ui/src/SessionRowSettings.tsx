import { PageIndexElement } from "./SessionPageIndex.tsx";
import type { SessionPageEntry } from "./sessionListNavigation.ts";
import { FittingEditor } from "./FittingEditor.tsx";
import { ReorderList } from "./ReorderList.tsx";
import { saveSessionRow, useSessionRow, type RowElement } from "./sessionRowPreference.ts";

const labels = { status: "Status", agent: "Agent", role: "Role", repo: "Repo" };

export function SessionRowSettings() {
  const row = useSessionRow();
  const now = Date.now();
  const started = new Date(now - 14 * 60_000).toISOString();
  const sample: SessionPageEntry = {
    key: "sample", label: "Review", repo: "widget", agent: "codex",
    session: {
      id: "sample", machine: "sample", agent: "codex", role: "reviewer", status: "running",
      turn_state: {
        schema_version: "agent-session.turn-state.v1", revision: 1, phase: "working", phase_changed_at: started,
        semantic_event: { kind: "progress", observed_at: new Date(now).toISOString() },
        current_turn: { started_at: started }, source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
      },
    },
  };
  const preview = (id: RowElement) => (
    <span className="session-page-index-session session-row-preview" inert>
      {(id === "title" || !row.hidden.includes(id)) && <PageIndexElement id={id} entry={sample} machineColors={{}} />}
    </span>
  );
  return (
    <section className="settings-section">
      <h2 className="settings-section-title">Session rows</h2>
      <p className="settings-hint">
        Choose what to show in the page rail and menu on this device. Drag or use the arrows to reorder.
        Only the rail shows the repo badge. The title stays last.
      </p>
      <FittingEditor>{horizontal => <>
        <ReorderList
          horizontal={horizontal}
          items={row.order.filter(id => id !== "title")}
          itemKey={id => id}
          itemName={id => labels[id]}
          renderLabel={id => (
            <label>
              <input type="checkbox" className="control-checkbox" checked={!row.hidden.includes(id)}
                onChange={event => saveSessionRow({ ...row, hidden: event.currentTarget.checked
                  ? row.hidden.filter(item => item !== id) : [...row.hidden, id] })} />
              <span className="settings-editor-name">{labels[id]}</span>
            </label>
          )}
          renderActions={preview}
          onReorder={items => saveSessionRow({ ...row, order: [...items, "title"] })}
        />
        <div className="session-row-title">
          <label><input type="checkbox" className="control-checkbox" checked disabled /><span className="settings-editor-name">Title</span></label>
          {preview("title")}
        </div>
      </>}</FittingEditor>
    </section>
  );
}
