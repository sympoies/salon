# Edge configuration

Consumers may set these to identify the running server in Settings:

- `AGENT_CONSOLE_SERVER_VERSION`
- `AGENT_CONSOLE_SERVER_BUILD`

Both are optional. Unset or blank values are omitted from the authenticated
server-version response.

## Conversation audio

`GET /api/history/sessions/:machine/:id/audio/:audio` serves one audio file from a history row.
`:audio` is the opaque `id` of an `audio` descriptor, never a path.

Access depends on the row:

| Row | Who sees the descriptor and can fetch |
| --- | --- |
| User row | Anyone who can read the history |
| Assistant row | Root, or the exact owner of the session |

- The daemon names the row in its `x-history-audio-role` response header. Any value other than
  `user`, or no header, applies the assistant rule.
- An excluded caller gets the same 404 as for a session it cannot read.
- An excluded reader gets the assistant message without its `audio`. The reference in the text stays.
- The route returns the whole file, up to 16 MiB, and ignores `Range`.
- The type is `audio/ogg`, `audio/mpeg`, `audio/mp4` or `audio/wav`.
- Every response, refusals included, sends `cache-control: private, no-store` and
  `x-content-type-options: nosniff`.

| Status | `error.code` | Meaning |
| --- | --- | --- |
| 404 | `history-audio-deleted` | The file no longer exists. |
| 404 | `history-audio-not-found` | The id is malformed, or no audio in this history matches it. |
| 422 | `history-audio-unavailable` | The file cannot be served. `error.reason` is `outside-allowed-roots`, `unsupported-type`, `too-large` or `source-changed`. |
| 422 | `history-audio-unavailable` without a reason | The daemon does not support audio, or gave an unknown reason. |
| 502 | `history-audio-read-failed` | The daemon could not be reached or failed. A later request may work. |

## Remote conversation images

The authenticated `GET /api/history/sessions/:machine/:id/remote-image/:image` route
serves a remote image to a principal allowed to read that history.

- `:image` is the opaque image selector from the history descriptor, not a URL.
- The edge asks the daemon for that image first.
- It fetches the remote URL only when the daemon answers `remote-url-not-fetched`
  with a `source_url`.
- Cross-origin browser requests are refused.
- Successful responses send `cache-control: private, no-store`.
- Failures return a typed reason: `remote-image-unavailable` (HTTP 422),
  or HTTP 429 when the fetcher is busy.

The edge keeps a rebuildable disk cache:

- It lives under the Salon state directory: `$XDG_STATE_HOME/salon`, or
  `~/.local/state/salon` when unset.
- Entries are keyed by the URL hash.
- Entries are evicted by least recent use and age.
- Cache errors do not prevent fetching an image.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_CONSOLE_REMOTE_IMAGE_ALLOW_LIST` | empty | Comma-separated exact internal host or host:port entries. |
| `AGENT_CONSOLE_REMOTE_IMAGE_MAX_BYTES` | 10485760 | Maximum fetched image bytes. |
| `AGENT_CONSOLE_REMOTE_IMAGE_TIMEOUT_MS` | 10000 | Fetch deadline in milliseconds. |
| `AGENT_CONSOLE_REMOTE_IMAGE_CACHE_BYTES` | 209715200 | Maximum cache size in bytes. |
| `AGENT_CONSOLE_REMOTE_IMAGE_CACHE_TTL_MS` | 604800000 | Maximum entry age in milliseconds. |
| `AGENT_CONSOLE_REMOTE_IMAGE_GLOBAL_CONCURRENCY` | 16 | Maximum simultaneous remote fetches. |
| `AGENT_CONSOLE_REMOTE_IMAGE_PRINCIPAL_CONCURRENCY` | 4 | Maximum simultaneous fetches per principal. |

Value rules:

- Numeric values must be positive integers.
- Allow-list entries use exact hosts and optional ports.
- Wildcards and URL schemes are not accepted.
- An omitted port matches the default port of the URL's scheme.
- The allow-list permits eligible private network addresses.
- It does not permit loopback or other blocked address classes.

## Device credentials

The edge supports:

- one-time device pairing
- independent credential revocation
- fixed 30-day authorization

Access:

- Only main-credential sessions may manage pairings or explicitly Renew devices.
- Authenticated devices may read principal-scoped expiry metadata.

Pairing lifetime and availability:

- `AGENT_CONSOLE_PAIRING_TTL_SECONDS` sets the fixed pairing lifetime from 60 to
  600 seconds (default 300).
- The existing state database retains pairing and device records across replacement.
- No-auth mode and managed tester credentials do not offer pairing.

Transport:

- Pairing requires TLS or an exact HTTPS forwarding signal from an immediate proxy.
- That proxy must be listed in `AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS`
  (comma-separated IP literals, empty by default).
- The proxy must overwrite `X-Forwarded-Proto` from its actual TLS connection.
- The existing insecure-cookie opt-in permits only loopback HTTP development pairing.

See the [device sign-in protocol](../../docs/device-sign-in.md) for the endpoint flow,
recipient confirmation, cookie behavior, metadata call, audit and threat model.

## Companion inbox

The [companion inbox v1 protocol](../../docs/companion-api.md#inbox) defines paired-device
polling and acknowledgement, and owner-scoped producer ingress from a session relay.

## Speech synthesis v1

To enable synthesis:

- Add a `synthesis` object to a provider entry in `AGENT_CONSOLE_SPEECH_PROVIDERS`.
- Set `voices` to the IDs supported by that provider.
- Choose one as `default_voice`.
- The configured origin and bearer token also serve the provider's
  `POST /v1/syntheses` endpoint.

```json
{"synthesis":{"voices":[{"id":"marin","label":"Marin"},{"id":"coral"}],"default_voice":"marin"}}
```

Voice rules:

- Each voice ID is case-sensitive and must be unique within its provider.
- Use 1 to 64 ASCII letters, digits, periods, underscores or hyphens.
- Begin with a letter or digit.
- An optional `label` supplies a public display name of up to 80 UTF-16 code units.

Request:

- Send `POST /api/speech/v1/:provider/syntheses` with `Content-Type: application/json`.
- Use a speech-authorized owner or paired device credential.
- Machine access and the speech routes' cross-origin checks apply.
- Synthesis is available on edges that require authentication.

```json
{"text":"The timer is ready.","format":"pcm_s16le","sample_rate":8000,"channels":1,"voice":"coral"}
```

Request body:

- The `text`, `format`, `sample_rate` and `channels` fields are required.
- Text must contain a non-whitespace character.
- Text must fit within 1,000 UTF-16 code units.
- The JSON body limit is 8,192 bytes.
- The optional `voice` must match an advertised ID.
- If `voice` is omitted, the edge uses `default_voice`.
- The edge sends the selected ID as `voice` along with the four required fields.

Response:

- Both the provider and edge return HTTP 200.
- The response has `Content-Type: audio/pcm; rate=8000; channels=1`.
- The body is raw signed 16-bit little-endian samples.
- Audio is mono and has no container header.
- Responses are limited to 30 seconds (480,000 bytes).
- The edge validates the media type, size and sample alignment.
- It then returns audio with `Cache-Control: no-store`.

Provider discovery:

`GET /api/speech/providers` includes a `synthesis` object for enabled providers on
authenticated edges. It exposes:

- `formats: ["pcm_s16le"]`
- `sample_rates: [8000]`
- `channels: 1`
- `max_text_length: 1000`
- `max_duration_seconds: 30`
- `max_bytes: 480000`
- `voices`, each with an `id` and optional `label`
- `default_voice`, an ID from that list

Providers without a `synthesis` object offer transcription only.

Errors:

- Synthesis errors use the edge JSON error envelope.
- Route errors include an `error.code` as listed below.
- Ordinary authentication, cross-origin and request timeout errors use the shared edge
  responses.

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid-synthesis-request` | Malformed JSON or missing or blank text. |
| 400 | `unsupported-synthesis-voice` | The supplied voice is not an advertised ID for the selected provider. |
| 404 | `speech-provider-not-found` | The provider is unknown or outside the principal's machine grants. |
| 404 | `synthesis-not-offered` | The provider is configured for transcription only. |
| 413 | `synthesis-input-too-large` | JSON or text exceeds the input limit. |
| 415 | `unsupported-synthesis-format` | Request media type, encoding, sample rate or channel count is unsupported. |
| 429 | `speech-provider-busy` | The provider is rate limiting. |
| 502 | `speech-provider-rejected` | The provider refused the request. |
| 502 | `invalid-provider-audio` | Provider audio is missing, malformed or over the limit. |
| 503 | `speech-provider-unavailable` | The provider is unreachable, timed out or reported unavailability. |

Provider URLs, credentials, headers and error bodies stay on the server.
The edge does not log synthesis text or audio.

## Test-only delivered-send refusal

`AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND` is off unless set.

- It lets a tester make one send to one disposable session end as refused after the
  provider delivered it.
- The purpose is to check outbox reconciliation on a real deployment.
- See [the acceptance recipe](../../docs/testing/outbox-refusal-reconciliation.md).
- Never leave it set on a shared deployment.
