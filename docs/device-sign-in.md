# Device sign-in protocol

Reference for the edge's device pairing protocol.

- The edge exchanges an explicitly approved one-time pairing code for an independently revocable device credential.
- This page covers the client protocol and its security boundaries.
- Native camera integration and account recovery are out of scope.
- The owner requirements are recorded in [#504](https://github.com/sympoies/salon/issues/504).
- For a user walkthrough, see the [device sign-in guide](device-sign-in-guide.md).

## Preserve principal grants and distinguish credential authority

### Grants

- Pairing issues a credential for an existing principal.
- It never creates ownership, machine or daemon grants.
- Application access continues through that principal's current permissions, machine access and session grants.
- Explicit bearer credentials remain authoritative over ambient cookies.

### Main credential authority

- Only these may create, approve or revoke pairings, and rename or renew devices:
  - the configured main credential;
  - a live browser session authenticated directly with it.
- These cannot perform those actions:
  - paired-device bearers;
  - device cookies;
  - device-derived login sessions.
- A device bearer plus an ambient main cookie cannot gain main authority.
- Token login preserves credential kind and device identity.
- A device credential never mints a principal-only session.
- No configurable enrollment permission or descendant credential graph is added.

### What devices can do

- Authenticated devices may read their own principal's device metadata.
- They may use principal-scoped device revocation.
- Revoking a device does not rotate the main token or revoke other devices.
- The UI explains that pairing, renaming and renewal require a main credential login.

### Availability

- Pairing is unavailable in no-auth mode.
- Pairing is unavailable for managed tester principals.
- The configured single-token principal may pair through its main token.

## Remember a browser at token sign-in

Call `login` from `@agent-console/ui/api` when the user chooses to remember this browser.

```ts
const signedIn = await login(token, { rememberBrowser: true });
```

The client sends `rememberBrowser: true` alongside `token` in the JSON body of `POST /api/auth/login`.
Omit the option or set it to `false` for the usual fixed 12-hour session.
The built-in sign-in form leaves **Remember this browser for 30 days** unchecked by default.
Selecting it requests a device sign-in. If the request fails, the form keeps the token and the
selection so you can correct either one. It never retries with a 12-hour session automatically.

The same-origin check still applies. Only a configured main token can enroll a browser this way.
Send-only, managed test and device credentials cannot use the option.
The edge returns the usual success response and sets the HttpOnly device cookie.
The client never saves the main token.

The device list shows `<browser> on <platform>`, for example `Chrome on Android`.
The edge uses fixed labels from the user agent, falls back to `Browser` and omits an unknown platform.
The name is for display only.

The device survives edge restarts with retained state and expires after 30 days.
Activity never extends that deadline. Signing out, revoking the device or rotating the main token ends access.
A [main token change](#main-token-change) is permanent, also after a rollback.
Use a main credential to manage pairing or explicitly renew a device.

## Create, claim and confirm on both devices

1. **Create.** Authenticated `POST /api/auth/pairings` creates a pending request.
   - The request is bound to the main-authenticated principal and the source session/credential.
   - It returns a public identifier, expiry and pairing code once.
   - Creation is not approval.
2. **Display.** The sender displays a locally generated QR, a manual code and a link.
   - The link points to the current origin at `/#pair=<code>`.
   - The recipient reads the fragment into memory.
   - It replaces the history entry with `/` before application requests/debug capture.
   - Never store the code or use an external QR service.
3. **Claim.** The recipient generates a private 256-bit verifier in memory.
   - It posts to `POST /api/auth/pairings/claim`:
     - the verifier's SHA-256 challenge;
     - the code;
     - a bounded display name;
     - the browser/native delivery kind.
   - The first valid claim binds atomically and cannot be replaced.
   - An identical retry is safe.
   - Losing recipient memory requires a new request.
4. **Recipient consent.** Claim success returns the canonical target principal and immutable claim metadata.
   - The recipient displays that principal and the exact server origin contacted.
   - It requires explicit **Sign in as …** consent before exchange polling or credential installation.
   - Consent is bound to pairing identifier, principal, full challenge, origin and delivery kind.
   - Consent resets on changes, and stale connection results are discarded.
   - Cancel leaves existing cookies/native storage unchanged.
   - This applies to browser links, browser code entry and native code entry.
5. **Owner approval.** Both devices display an 8-character base32 comparison string.
   - The string is derived from the full challenge.
   - Owner-only `GET /api/auth/pairings/:id` shows the claim.
   - Main-authenticated `POST .../:id/approve` carries the code and expected full challenge.
   - Approval requires the same principal, current source/generation and exact immutable claim.
   - The sender explicitly confirms the device in hand.
   - The claimant's user-supplied name is only display text.
6. **Exchange.** After recipient consent, poll `POST /api/auth/pairings/exchange` no faster than every five seconds.
   - Each poll carries the code, private verifier and confirmed claim tuple.
   - The edge validates consent fields, challenge, approval, source, principal generation, expiry and revocation.
   - It consumes the request and inserts one credential in one SQLite transaction.
   - Concurrent exchanges yield one success.
   - Lost delivery requires a new pairing; there is no secret recovery.
7. **Delivery.**
   - Browser exchange delivers its device secret only in a cookie:
     - HttpOnly, SameSite=Strict and Secure;
     - using the existing session cookie name;
     - with metadata-only JSON in the body.
   - Native exchange returns the credential once over HTTPS.
   - Native clients save it through the existing token storage path.
   - Silent replacement of a different-principal browser session is refused.
   - Native code entry uses the configured server.
   - A shell can import the link through the public API below.
   - Without shell integration, an OS-camera link signs in its target browser.

## Import a pairing link from a native shell

### Call the import API

- Consumers call `importPairingLink(url)` from `@agent-console/ui/pairing`.
- Use it for OS link delivery or a QR scan.
- Call it after the native runtime is available, before or after `mountApp`.
- A custom-scheme envelope belongs to the shell.
  Extract its HTTPS payload before calling the API.
- Never log or persist the envelope or payload.

### Accepted link format

- Only `https://<host>[:port]/#pair=<code>` is accepted.
- At most 2048 characters.
- The code uses the current 20-character uppercase pairing alphabet.
- The path must be `/`.
- These are refused:
  - whitespace and backslashes;
  - user information;
  - queries;
  - additional fragment fields;
  - encoded or grouped codes.

### Results and errors

- Malformed input throws `Invalid pairing link.`
- Outside a native runtime it throws `Pairing link import requires a native shell.`
- It returns no credential.

### What happens after import

- The UI claims the link using native delivery.
- It displays the server, account and comparison string.
- The recipient must choose **Sign in as …**.
- The owner must approve the matching claim.
- Only then can the credential replace the saved connection.
- These discard the pending import and prevent stale credential installation:
  - Cancel;
  - a replacement import;
  - a connection generation change.
- An invalid replacement also discards the previous import.

### Optional consumer adapters

`mountApp` accepts two optional consumer adapters:

```ts
mountApp(root, {
  scanPairingLink: async () => scanQrWithNativePlugin(),
  openPairingLinkInApp: url => openRegisteredAppSchemeWithFragmentPayload(url),
});
```

`scanPairingLink`:

- Returns a link, or `null` for cancellation.
- When supplied in a native shell, **Scan QR** appears on the connection card.
- The scanner adapter owns camera permission and scanner cancellation.
- Results from an unmounted card or changed connection are discarded.
- Scanner errors produce fixed UI text.

`openPairingLinkInApp`:

- Supplies **Open in app** on an HTTPS browser pairing landing, before a browser claim.
- Runs only after a user action.
- Receives the HTTPS fragment link from memory.
- Must use a registered OS handoff without server redirects or logging.
- The browser keeps its **Continue** path available.

Both adapters:

- These actions are absent when their adapters are not supplied.
- Salon does not register schemes or bundle a camera plugin.

## Configure Android app association

A consumer can pass `androidAppLinks` through `EdgeConfig`, for example alongside `loadConfig(env)`:

```ts
createEdgeServer({
  ...loadConfig(env),
  androidAppLinks: [{
    packageName: consumerConfiguration.androidPackageName,
    sha256CertFingerprints: consumerConfiguration.androidSigningFingerprints,
  }],
});
```

Validation:

- Package names are validated at server creation.
- Colon-separated SHA-256 signing fingerprints are validated at server creation.
- There are no default identities or signing fingerprints.

Serving behavior:

- `GET` and `HEAD /.well-known/assetlinks.json` return the configured Android Digital Asset Links document.
- The document is anonymous JSON, served without authentication, cookies or redirects.
- An absent or empty configuration returns 404.
- Other methods return 405.
- Longer or suffixed association paths return 404 instead of the SPA document.

Deployment:

- Expose the document directly over HTTPS.
- Configure the matching host in the consumer's Android manifest.
- [Android App Links documentation][android-app-links] describes OS verification requirements.
- Serving this document alone does not prove that an installed app receives a link.

[android-app-links]: https://developer.android.com/training/app-links/add-applinks

## Entropy, storage, expiry and throttling

### Entropy

- Codes contain 20 independently random base32 characters: 100 bits.
- Codes are grouped for manual entry.
- Normalization covers only case/separators.
- Verifiers and device secrets contain 32 random bytes.
- Public pairing/device identifiers are independently random and convey no authority.
- Comparison strings are visual checks.
- Authorization uses the full challenge.

### Pairing expiry

- Default pairing TTL is five minutes from creation.
- It is configurable to 60–600 seconds through `AGENT_CONSOLE_PAIRING_TTL_SECONDS`.
- Claim/approval/polling never extend it.
- These block approval/exchange:
  - owner cancellation through `DELETE /api/auth/pairings/:id`;
  - expiry;
  - source invalidation.

### Storage

- New tables use the existing state database.
- Without a persistent path, they use its in-memory behavior.
- Only these are retained:
  - SHA-256 code/device-secret hashes;
  - the challenge;
  - principal/source references;
  - timestamps and state.
- Current main-credential generation is bound using an HMAC.
  - The HMAC is keyed by the presented pairing code or device secret.
  - The code or secret that forms the key is not stored.
  - It is recomputed at approval/exchange/authentication.
- One HMAC per principal records the main token of the last start.
  - Its random key is in a separate file next to the database, named after it with `.key` added.
  - The edge creates that file with mode 0600.
  - A copy of the database alone cannot verify guesses of a main token. A copy of both files
    allows offline guesses, so keep both private and use a long random main token.
  - Back up and restore both files together.
  - If the key file is missing, the next start creates a new one and ends all sign-ins once.
  - If it cannot be read or is damaged, the edge does not start and ends nothing. Restore the file,
    or delete it to accept that all sign-ins end.
- Conditional transactions enforce single use.
- Retained state survives edge replacement.

### Rate limits

| Scope | Limit |
| --- | --- |
| Pairing operations per socket address | 60/minute |
| Pairing operations per known owner | 120/minute |
| Creation per owner | 5/10 minutes |
| Active requests per owner | 3 |
| Device-authenticated metadata operations per device (separate budget) | 120/minute |
| Anonymous known-code attempts per owner (separate budget) | 120/minute |

- Neither separate budget can consume the main credential's management budget.
- Neither can prevent selective revocation.
- Failures and polling count.

### Bounds and counters

- Bodies are bounded to 2 KiB.
- Counters are pruned and requests expire.
- Address buckets are capped at 10,000.
- That capacity is not used for authenticated owner, device or creation counters.
- Upgrading the counter schema resets only transient rate counters.
- Pairing requests and credentials are preserved.

### Uniform failures

- Forwarded client addresses are not trusted.
- Reverse-proxy clients share that proxy's address budget.
- Address throttling returns a uniform 429, independent of code existence.
- Owner-budget refusal on anonymous routes uses the generic invalid-pairing response.
- These exchanges share one failure status/body: unknown, pending, expired, revoked, consumed and wrong-verifier.
- Owner operations use the same not-found response for missing and other-principal identifiers.

## Fixed device expiry and browser transport

### Authorization expiry

- Device authorization expires 30 days after issue.
- Reads, activity, last-used updates and cookie refresh never change `expires_at`.
- Main-token login without the remember option keeps its fixed 12-hour lifetime.
- Browser device cookies authenticate directly against their own credential record.
  - This preserves its identity, generation, revocation and server-authoritative expiry.
  - They are not translated into ordinary 12-hour main sessions.

### Cookie retention

Transport-cookie retention is decoupled from device authorization expiry.
This lets a main session Renew a different browser device.

- The device cookie's storage Max-Age is 90 days.
- Successful device HTTP authentication refreshes that storage retention.
- This only retains the presented secret.
- It never renews its database authorization.
- The server still refuses an unrenewed credential at exactly its 30-day expiry, even with a retained cookie.
- Logout revokes the current browser device credential and clears its cookie.

### Renewing another browser

- Renewing a selected browser device updates its credential record.
- Its existing retained cookie immediately uses the new server expiry.
- That other browser does not need to receive a response.
- Every authenticated use checks the record.
- No automatic Renew occurs.

### Missing secrets

- A browser that loses its transport cookie must pair or sign in again.
- Renew cannot restore a missing client secret.
- Native local storage has the same missing-secret limitation.
- Acceptance distinguishes retained-cookie authentication from the server's fixed authorization deadline.

## Explicit Renew, audit and metadata

### Renew

- `POST /api/auth/devices/:id/renew` requires main authentication and the existing write/origin gate.
- In one transaction it:
  - conditionally updates only an unrevoked device belonging to that principal with `expires_at > now`;
  - sets expiry to the transaction's `now + 30 days`;
  - appends its audit.
- Refused targets: another principal's, missing/revoked, or expired.
- A prior revoke/expiry cannot be resurrected.
- A later revoke remains final.
- Device credentials cannot call Renew.
  This includes derived cookies/login and an ambient main cookie.

### Audit

- Audit records contain:
  - acting principal;
  - credential kind;
  - target identifier;
  - time;
  - previous/new expiry.
- They never contain bearer/cookie values or hashes.
- Responses return metadata only.

### Rename

- `POST /api/auth/devices/:id/rename` uses the same main authentication and write/origin gate as Renew.
- Send a JSON object with a string `name`.
- The edge trims surrounding whitespace.
- It accepts 1–64 Unicode code points.
- Control characters anywhere in the submitted name are invalid.
- The write updates only the selected row's name within the current principal.
- It returns the stored name.

### List devices

Authenticated `GET /api/auth/devices` lists only that principal's devices.
For each device it returns:

- device identifier and display name;
- principal;
- created, last-used and `expires_at` timestamps;
- revocation state;
- current-device marker.

Behavior:

- Device credentials may read it.
- Successful authentication updates last-used without renewing expiry.
- No secrets/hashes appear.

Use this metadata call for expiry reminders, with a private curl authentication configuration:

```sh
curl --config "$SALON_AUTH_CONFIG" "$SALON_ORIGIN/api/auth/devices"
```

### Revocation

- `DELETE /api/auth/devices/:id` keeps principal-scoped selective revocation.
- Removing a principal or its main token refuses its device credentials and pending pairings.
  They work again if the same token returns before they expire.
- Device identity is carried through cookies, attach tickets, downloads, SSE and WebSockets.
- After revocation:
  - stale tickets/writes are rejected;
  - streamed output stops;
  - idle streams close within the existing 250 ms interval.
- The revocable-credential guards that cover managed tester credentials also cover device credentials.

### Main token change

When the edge starts with a different main token for a principal, it ends everything made with
the earlier token:

- Paired devices and remembered browsers are revoked. The device list shows them as revoked.
- Browser sign-ins and pending pairings are deleted.

This is permanent. If you configure the earlier token again, those sign-ins do not come back.
Sign-ins made with the replaced token also end. People must sign in or pair again after a rollback.

Other principals keep their sign-ins. A restart with the same token ends nothing.

The first start on a version with this check only records the current token. If the token changed
before or with that upgrade:

- Sign-ins from the earlier token are refused as before, and they end for good at the next token change.
- Until then, the device list can still show those devices as active. Revoke them there.
- If that first start already uses the earlier token again, its old sign-ins still work.

### Queued work

- Durable outbox intentions retain their issuing public device identifier.
  - This sits alongside the existing main/machine generation binding.
  - The device secret is never retained.
- Pending device work is refused immediately on revocation.
- Device activity is rechecked before dispatch.
  This includes after daemon observations and edge replacement.
- Expiry and revocation cannot transfer queued work to the main credential.
- Other active devices and main intentions continue normally.
- Already dispatched or uncertain provider actions cannot be retracted.

### Rechecks before writes

- The captured credential is rechecked immediately before protected writes after asynchronous work.
  This includes local settings, controller calls and ownership updates.
- Rejecting a response after a write cannot undo that write.
- Extension `readJsonBody` rechecks authorization before returning the body.
- Extension handlers that await other work must call `ctx.assertAuthorized()` immediately before a side effect.
- The check retains the exact credential.

## Origin checks, secrecy and threats

### Origin checks

- Authenticated writes keep the existing CSRF checks.
- Browser claim/exchange use JSON POST and strict same-origin checks.
- Only anonymous POST claim/exchange also accept the existing native app-shell Origin class:
  - a `tauri:` scheme;
  - HTTP(S) `tauri.localhost`.
- This branch requires `delivery: "native"`.
- It refuses any Cookie or Authorization header, including an empty one.
- Foreign web origins remain refused.
- Native exchange returns the credential in JSON and never sets a cookie.
- Enrollment, approval, login, logout and Renew keep their existing boundaries.

### Why the app-shell Origin grants no authority

- A browser page cannot choose an app-shell Origin.
- Non-browser clients already can omit Origin, so accepting this class grants them no new authority.
- These remain required: the one-time code, verifier, immutable claim and both confirmations.
- An app-shell Origin never proves a principal.
- Native pairing uses a separate HTTPS transport:
  - without the saved bearer;
  - with redirects disabled;
  - with fixed errors.

### Native credential installation

- Native pairing saves the returned device credential through the existing native token store.
- It does so only after local account consent and a matching connection generation.
- Changing connection settings or cancelling prevents a stale response from installing credentials.
- Codes and verifiers remain in memory.
- Clients reject insecure destinations and redirect-based downgrade.
- Actual packaged transport acceptance is separate from browser and mocked native transport tests.

### Secure transport

- The edge independently requires secure transport on all pairing routes.
- A TLS socket qualifies directly.
- For TLS termination, configure `AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS`.
  - Values are comma-separated exact IP literals for the immediate proxies.
  - Only a matching socket peer with exactly `X-Forwarded-Proto: https` qualifies.
  - The default list is empty.
  - Names, ranges and empty entries are rejected.
- The trusted proxy must overwrite that header from its actual TLS connection.
- It must prevent clients from bypassing TLS termination.
- Other forwarding headers, body fields and Origin never prove secure transport.
- Plaintext is refused before creating a code, binding a claim or delivering a credential.
- Refusal does not consume an approved request.

Local HTTP development:

- The existing `AGENT_CONSOLE_INSECURE_COOKIE=1` opt-in requires loopback socket endpoints.
- It also requires a loopback request host.
- It does not authorize plaintext production pairing.

### Secrecy

- Keep codes/verifiers/credentials out of:
  - paths and queries;
  - redirects;
  - errors;
  - analytics;
  - persistent debug state.
- Use no-store responses.
- Use no-referrer on the landing document.
- Only these expose their required secrets:
  - intended QR/link display;
  - one-time code creation;
  - native exchange;
  - cookie delivery.
- Status/list/errors never do.
- Pairing parse/database errors are sanitized before the general exception logger.
- Fragment cleanup cannot erase copied links or browser/OS records created before application execution.
  Short TTL and both confirmations matter for that reason.

### Threats

| Threat | Mitigation and limit |
| --- | --- |
| Shoulder-surfed QR | Compare the claimant before owner approval; code alone cannot exchange. First-claim interference can require cancellation/retry. |
| Forwarded link | Owner confirms claimant; recipient confirms server/principal before exchange. Deliberately accepting a misleading account/device remains phishing risk. |
| Replay | Immutable challenge, full verifier and transactional single consumption survive concurrency/restart. |
| Brute force | 100-bit code, bounded TTL, address/owner limits and uniform failures. |
| Stolen device | Independent revocation, 30-day server expiry and stream/ticket invalidation. Devices cannot enroll or Renew; prior actions/copied data cannot be undone. |

Outside the protocol's protection:

- compromised clients;
- same-origin scripts;
- compromised TLS termination.

No constant-time network response guarantee is claimed.

Acceptance coverage and design evidence are in [Device sign-in testing](testing/device-sign-in.md).
