import { saveShowToolCalls, useShowToolCalls } from "./toolCallPreference.ts";
import { useState } from "react";
import { loadMailboxRowsExpanded, saveMailboxRowsExpanded } from "./mailboxRowPreference.ts";
import { AppSelect } from "./AppSelect.tsx";
import { saveThinkingBlockMode, THINKING_COLLAPSE_THRESHOLD, useThinkingBlockMode, type ThinkingBlockMode } from "./thinkingBlockPreference.ts";

/** Per-client conversation display preferences. */
export function MailboxRowSettings() {
  const showToolCalls = useShowToolCalls();
  const thinkingMode = useThinkingBlockMode();
  const [expanded, setExpanded] = useState(loadMailboxRowsExpanded);
  return (
    <section className="settings-section">
      <h2 className="settings-section-title">Conversation</h2>
      <div className="settings-preference-row">
        <div className="settings-preference-copy">
          <span className="settings-preference-label">Show tool calls</span>
          <p className="settings-hint">Show tool calls and results in live and saved conversations. Used on this device.</p>
        </div>
        <button type="button" className={`settings-switch${showToolCalls ? " is-on" : " is-off"}`}
          role="switch" aria-label="Show tool calls" aria-checked={showToolCalls}
          onClick={() => saveShowToolCalls(!showToolCalls)}>
          {showToolCalls ? "on" : "off"}
        </button>
      </div>
      <div className="settings-preference-row">
        <div className="settings-preference-copy">
          <span className="settings-preference-label">Mailbox rows start expanded</span>
          <p className="settings-hint">Show the full message body when the agent reads its mailbox. Used on this device.</p>
        </div>
        <button type="button" className={`settings-switch${expanded ? " is-on" : " is-off"}`} role="switch" aria-label="Mailbox rows start expanded" aria-checked={expanded}
          onClick={() => { const next = !expanded; setExpanded(next); saveMailboxRowsExpanded(next); }}>
          {expanded ? "on" : "off"}
        </button>
      </div>
      <div className="settings-preference-row">
        <div className="settings-preference-copy">
          <span className="settings-preference-label">Thinking blocks</span>
          <p className="settings-hint">Choose how thinking blocks start in live and saved conversations. Collapse long folds a block when it is longer than {THINKING_COLLAPSE_THRESHOLD} characters. Used on this device.</p>
        </div>
        <AppSelect aria-label="Thinking blocks" value={thinkingMode}
          onChange={event => saveThinkingBlockMode(event.currentTarget.value as ThinkingBlockMode)}>
          <option value="expanded">Expanded</option>
          <option value="collapse-long">Collapse long</option>
          <option value="collapsed">Collapsed</option>
        </AppSelect>
      </div>
    </section>
  );
}
