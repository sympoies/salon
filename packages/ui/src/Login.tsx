import { PairingRecipient } from "./PairingRecipient.tsx";
import { useState } from "react";
import { login } from "./api.ts";
import { AsyncButton } from "./AsyncButton.tsx";
import { BrandTitle } from "./BrandTitle.tsx";

export interface LoginProps {
  readonly signedOutReason?: string;
  readonly onSignedIn: () => void;
}

export function Login({ onSignedIn, signedOutReason }: LoginProps) {
  const [pairing, setPairing] = useState(false);
  const [token, setToken] = useState("");
  const [rememberBrowser, setRememberBrowser] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!token) {
      return;
    }
    setBusy(true);
    setError(null);
    const ok = rememberBrowser
      ? await login(token, { rememberBrowser: true }).catch(() => false)
      : await login(token);
    setBusy(false);
    if (ok) {
      setToken("");
      onSignedIn();
    } else {
      setError(rememberBrowser
        ? "This browser was not remembered. Check the token or clear the checkbox and sign in again."
        : "Invalid token.");
    }
  };

  if (pairing) return <PairingRecipient onSignedIn={onSignedIn} onCancel={() => setPairing(false)} />;

  return (
    <div className="login">
      <form
        className="login-card"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <BrandTitle />
        {signedOutReason ? <p role="status">{signedOutReason}</p> : null}
        <p className="sub">Enter the console access token.</p>
        <input
          data-testid="console-access-token"
          aria-label="Console access token"
          type="password"
          autoComplete="current-password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="access token"
          autoFocus
        />
        <label>
          <input
            className="control-checkbox"
            type="checkbox"
            checked={rememberBrowser}
            onChange={(e) => setRememberBrowser(e.target.checked)}
            aria-describedby="remember-browser-help"
          />{" "}
          Remember this browser for 30 days
        </label>
        <p className="sub" id="remember-browser-help">
          This browser appears in the device list, where you can sign it out. It cannot pair, rename or renew devices.
        </p>
        {error ? <p className="err">{error}</p> : null}
        <button type="button" className="btn ghost" onClick={() => setPairing(true)}>Use a pairing code</button>
        <AsyncButton data-testid="console-sign-in" className="btn primary" type="submit" pending={busy} disabled={!token}>
          Sign in
        </AsyncButton>
      </form>
    </div>
  );
}
