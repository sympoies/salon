# Build and consume compiled packages

How to build the core packages locally and use them from another project.

- These commands do not publish packages, create a release or change repository visibility.
- They do not set a downstream published-version pin.
- Publishing is a separately authorized operation. See [SDK release](sdk-release.md).
- What changed in each release: see the [SDK changelog](sdk-changelog.md).
- Import rules and extension contracts: see [package boundary](package-boundary.md).

## Build and test local archives

Select Node 24 from `.node-version` and pnpm 11.9.0 from `packageManager`, then:

```bash
pnpm install --frozen-lockfile
pnpm build:packages
pnpm pack:core
pnpm test:package-consumption
```

`dist-packages/` receives `shared.tgz`, `edge.tgz`, `ui.tgz` and `manifest.json`.

The manifest records:

- The source commit and a dirty-worktree flag.
- Package names and versions.
- Byte lengths and SHA-256 digests.

A dirty manifest describes local development output. Do not use it as release provenance.
Building artifacts never calls npm publish or a remote release API.

## What the package checks prove

The package-consumer smoke test installs the three tarballs in a temporary directory
outside the workspace. It:

- Clears inherited source-selection and runtime configuration.
- Rejects installed package paths that escape the consumer.
- Checks the payload has declarations and no TypeScript source.
- Typechecks against the installed declarations.
- Composes a generic UI from the exported modules.
- Starts the compiled, authenticated edge and requests the page, JavaScript, CSS and fonts.
- Supplies its own neutral environment and needs no live upstream.

Its headless Chrome probe mounts the compiled conversation panel with native IndexedDB:

- It waits for the submitted row and empty history to load, and checks one outgoing echo remains.
- It loads the matching user turn and checks that history takes over.
- A fresh document with a later history window must keep the journaled handover.
- Unexpected reads, writes and browser errors fail the probe.
- No internal imports or source aliases replace the installed implementation.

The local override of the shared dependency makes edge and UI resolve the same tarball.
This proves dependency selection for unpublished packages, with no registry fallback.
The root lockfile belongs to this workspace. A downstream project owns its own lock and acquisition policy.

## Install a published release

Releases are GitHub prereleases with `latest=false`. Anyone can download them without a token.

1. Choose the exact version and its approved full source SHA.
2. Download `manifest.json`, `shared.tgz`, `edge.tgz` and `ui.tgz`
   from that tag's public release download URLs.
   Use an unauthenticated HTTP client that follows redirects.
   Do not use a latest-release URL.
3. Before installing, check the manifest's `sourceCommit`, package names, versions,
   byte sizes and SHA-256 digests against the downloaded archives.
4. Pin the verified version, source and digests in your project.

Ordinary install, tests and builds then need no download credential.

## Read the native connection configuration

Use `nativeConnection()` from `@agent-console/ui/native-connection` in native shell code.

- It reads the current UI configuration synchronously.
- It returns `{ serverUrl, token }` when both are set, or `{ unavailable: true }` otherwise.
- Reading leaves storage untouched.

A native host can register its own storage before mounting the UI:

- Call and await `registerNativeConnectionAdapter({ load, save })` from the same entrypoint.
- Both functions return promises.
  `load` returns `{ serverUrl, token }`; `save` persists that whole value in host storage.
- Set the optional `platform: "ios"` field on iOS, including desktop-class iPad user agents.
- An empty token clears the credential and keeps the origin.
- Storage errors reject with a fixed message. They never fall back to WebView storage.
- On registration, legacy connection values move into an empty adapter
  and are then removed from WebView storage.

The host must:

- Provide secure storage.
- Send the credential only in the authorization header of requests to the configured server's origin.
- Keep it out of URLs, logs, diagnostics and error messages.

## Run the installed owner commands

The installed edge package exposes five owner-local commands:

- `agent-console-test-credential` creates, revokes and audits tester and sender credentials,
  and grants or removes a sender's session access.
  See [Interactive test credentials](package-boundary.md#interactive-test-credentials) for tests
  that create sessions and reply to them.
- `agent-console-machine-preferences` enables or disables a machine preference.
- `agent-console-outbox-lifecycle` performs the guarded one-row repair of a legacy
  outbox lifecycle fence. See [Outbox lifecycle recovery](outbox-lifecycle-recovery.md).
- `agent-console-outbox-pause` pauses new replies while an edge is replaced.
  See [Reply maintenance pause](reply-maintenance-pause.md).
- `agent-console-handover` creates, inspects and backs up the relay's handover journal,
  and finishes interrupted handover work.
  See [Handover evidence](handover-evidence.md).

The first two:

- Run the compiled package files.
- Take explicit database, principal and operation arguments.
- Fail before opening a store when invoked with invalid or empty arguments.
  The package-consumer smoke test probes this without a database.

## Display conversation images, audio and file attachments

Image descriptors:

- The SDK keeps bounded opaque image selectors through history HTTP and SSE.
- `@agent-console/shared/conversation-images` exports the shared normalization contract.
- Descriptors keep an optional sanitized `original_name` when the runtime supplies upload metadata
  ([runtime contract work][runtime-image-names]). Without it, the neutral image label is used.
- Descriptors contain no paths or bytes. Unsupported URLs are not fetched.

Audio descriptors:

- `@agent-console/shared/conversation-audio` exports the size limit, the allowed types, the id
  validator and the normalizer.
- User and assistant messages can carry `audio`, with at most 16 entries of `id`, `original_name`,
  and optional `bytes` and `mime`. An entry without `bytes` and `mime` did not pass the daemon's checks.
- Entries on assistant messages also have `ref`, the exact reference in the message text. Only root
  and the session's owner receive these entries. Other readers see the reference as plain text.
- Descriptors contain no paths or bytes. Fetch the file by `id` through the
  [audio route](../packages/edge/README.md#conversation-audio).
- The UI package does not play audio yet.

Uploads:

- A successful upload returns `data.attachment.original_name` beside the stored `path` and `bytes`.
- The composer keeps names and supported raster blobs in its browser-local outbox journal.
- Provider prompts and server admissions still contain only text.
- Local preview URLs are released when the echo unmounts.
- Local metadata is removed on transcript proof, dismissal or eviction.

File cards:

- Non-image uploads render shared file cards in outgoing and history bubbles.
- Cards show a known original name or a neutral kind, and keep the extension visible.
- Selecting a card copies the original transport path.
- Upload byte counts stay in the browser-local journal for the optional size line.
  History without size metadata shows only the kind.
- Multiple cards stack below the message text.

Image bytes and viewing:

- Image bytes use the authenticated history ownership route, injected daemon credentials,
  bounded raster admission and private `no-store` responses.
- Deleted images stay distinct from unavailable ones. Abandoned transfers are cancelled.
- History, full conversation panels, phone panes and desktop tiles share the same
  lazy thumbnails and message-scoped viewer.
- The viewer keeps fit, zoom, pan, image navigation, keyboard focus and native Back dismissal.

The compiled consumer checks the image contract declarations and exact authenticated byte forwarding.
Source headless fixtures cover the mounted views. Real provider and native acceptance stay with their milestone.

## Choose a theme

- The console resolves a **System**, **Dark** or **Paper** setting. The default is System, stored per device.
- The root element gets `data-theme="dark"` or `data-theme="paper"`.
- `data-theme-mode` keeps the chosen mode.
- `<meta name="theme-color">` follows the resolved canvas colour.
- A consumer overlay can style its own markers with `:root[data-theme="paper"]`.
- Or it can read the same state with `useTheme()` from `@agent-console/ui/theme`, which also returns `setMode`.

## Set the application name and mark

`mountApp` takes optional `appName` and `appIcon` options.
See the [UI package README](../packages/ui/README.md).

## Retain last-good usage during backoff

A usage producer can mark quota windows that came from the last successful fetch:

- Set `ProviderUsage.retained` to `true` on that entry.
- Keep `updated_at` at the time of that fetch.
- Set `backoff_until` to the expected next refresh time, when known.
- Both timestamps are Unix epoch seconds.

How the UI shows them:

- The Usage page, header strip and session account details show retained values as stale,
  with their age and any refresh estimate.
- Retained windows expire after six hours or at their own reset, whichever comes first.
- Reset eligibility still expires after ten minutes, as do windows without the opt-in.

[runtime-image-names]: https://github.com/sympoies/nils-cli/issues/3331
