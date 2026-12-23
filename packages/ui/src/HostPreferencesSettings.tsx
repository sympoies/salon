import { useCallback, useEffect, useRef, useState } from "react";
import type { MachinePreference } from "@agent-console/shared/api";
import { listMachinePreferences, listSessions, updateMachinePreference } from "./api.ts";
import { getPrincipalStorageNamespace } from "./storage.ts";

export function HostPreferencesSettings({ machines, reveal = false }: {
  readonly machines: readonly string[];
  /** Scroll here on mount, for a link that opens Settings on this section. */
  readonly reveal?: boolean;
}) {
  const [preferences, setPreferences] = useState<MachinePreference[] | null>(null);
  const [online, setOnline] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<MachinePreference | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    // Centered, because the Settings header stays on top of the page.
    if (reveal) section.current?.scrollIntoView({ block: "center" });
  }, [reveal]);
  const generation = useRef(0);
  const mounted = useRef(true);
  const refreshing = useRef(false);
  const reload = useCallback(async () => {
    if (refreshing.current || !mounted.current) return;
    refreshing.current = true;
    const current = ++generation.current;
    const principal = getPrincipalStorageNamespace();
    const isCurrent = () => mounted.current && current === generation.current
      && principal === getPrincipalStorageNamespace();
    try {
      const prefs = await listMachinePreferences().catch(() => null);
      if (!isCurrent()) return;
      if (prefs?.ok) {
        // This authenticated response owns the granted inventory; independent
        // machine discovery may still be loading or unavailable.
        setPreferences(prefs.machines);
        setError(previous => previous === "Account host preferences are unavailable." ? null : previous);
      } else setError("Account host preferences are unavailable.");
      const inventory = prefs?.ok ? prefs.machines.map(row => row.name) : machines;
      const sessions = await listSessions(inventory).catch(() => null);
      if (!isCurrent()) return;
      setOnline(new Set(sessions?.machines.filter(row => row.ok).map(row => row.name) ?? []));
    } finally { refreshing.current = false; }
  }, [machines]);
  useEffect(() => {
    mounted.current = true;
    let alive = true;
    const refresh = async () => { if (alive) await reload(); };
    void refresh();
    const timer = setInterval(() => void refresh(), 4000);
    return () => { alive = false; mounted.current = false; generation.current++; clearInterval(timer); };
  }, [reload]);
  return <section ref={section} className="settings-section" aria-label="Account host preferences">
    <h2 className="settings-section-title">Account hosts</h2>
    <p className="settings-hint">Changes apply to this account on every device. Disabling hides a host from the session list and counts. Existing terminals remain connected.</p>
    {error ? <p className="err" role="alert">{error}</p> : null}
    {preferences === null && !error ? <p className="settings-hint">Loading host preferences…</p> : null}
    {preferences?.map(host => <div className="settings-preference-row" key={host.name}>
      <div className="settings-preference-copy">
        <span className="settings-preference-label">{host.name}</span>
        <p className="settings-hint">{!host.enabled ? "Disabled" : !host.active ? "Inactive in server configuration" : online.has(host.name) ? "Online" : "Offline"}</p>
      </div>
      <button type="button" className={`settings-switch${host.enabled ? " is-on" : " is-off"}`}
        aria-label={`${host.enabled ? "Disable" : "Enable"} ${host.name}`} disabled={saving}
        onClick={() => { setSelected(host); setReason(""); setError(null); }}>
        {host.enabled ? "on" : "off"}
      </button>
    </div>)}
    {selected ? <form onSubmit={async event => {
      event.preventDefault(); if (!reason.trim() || saving) return;
      setSaving(true); setError(null);
      try {
        const result = await updateMachinePreference(selected.name, !selected.enabled, reason.trim());
        // Name the cause, so a refusal is not mistaken for a passing glitch (#1003).
        if (!result.ok) { setError(`Could not change the host preference${result.error ? ` (${result.error})` : ""}. Try again.`); return; }
        setSelected(null); setReason(""); await reload();
      } catch { setError("Could not change the host preference. Try again."); }
      finally { setSaving(false); }
    }}>
      <label className="settings-field">Reason to {selected.enabled ? "disable" : "enable"} {selected.name}
        <input aria-label="Host preference reason" required maxLength={512} value={reason}
          onInput={event => setReason(event.currentTarget.value)} disabled={saving} />
      </label>
      <div className="settings-actions">
        <button className="btn" type="submit" disabled={saving || !reason.trim()}>{saving ? "Saving…" : "Apply to all devices"}</button>
        <button className="btn ghost" type="button" disabled={saving} onClick={() => setSelected(null)}>Cancel</button>
      </div>
    </form> : null}
  </section>;
}
