import { useContext } from "react";
import { isUsageProvider } from "@agent-console/shared/api";
import { AgentBadge, agentProviderLabel } from "./AgentBadge.tsx";
import { useDashboardUsage } from "./HeaderUsage.tsx";
import { headerUsageOrder } from "./headerUsageModel.ts";
import { HeaderUsagePreferenceContext } from "./headerUsagePreference.ts";
import { FittingEditor } from "./FittingEditor.tsx";
import { ReorderList } from "./ReorderList.tsx";

const label = (id: string) => isUsageProvider(id) ? agentProviderLabel(id) : id;

export function HeaderUsageSettings() {
  const { providers } = useDashboardUsage();
  const { preference, save } = useContext(HeaderUsagePreferenceContext);
  const order = headerUsageOrder(providers, preference.order);
  if (!order.length) return null;
  const { hidden } = preference;
  return (
    <section className="settings-section">
      <h2 className="settings-section-title">Top bar usage</h2>
      <p className="settings-hint">
        Drag or use the arrows to reorder harnesses on this device. Uncheck all to hide the strip.
      </p>
      <FittingEditor>{horizontal => (
        <ReorderList
          horizontal={horizontal}
          items={order}
          itemKey={id => id}
          itemName={label}
          renderLabel={id => (
            <label>
              <input type="checkbox" className="control-checkbox" checked={!hidden.includes(id)}
                onChange={event => save({ ...preference, order, hidden: event.currentTarget.checked
                  ? hidden.filter(item => item !== id) : [...hidden, id] })} />
              <AgentBadge agent={id} decorative />
              <span className="settings-editor-name">{label(id)}</span>
            </label>
          )}
          onReorder={items => save({ ...preference, order: items })}
        />
      )}</FittingEditor>
      <label className="settings-editor-master">
        <input type="checkbox" className="control-checkbox" checked={preference.showFiveHour}
          onChange={event => save({ ...preference, showFiveHour: event.currentTarget.checked })} />
        <span className="settings-editor-name">Show 5-hour usage</span>
      </label>
    </section>
  );
}
