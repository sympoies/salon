# Core package boundary

The reusable core consists of three packages:

- `@agent-console/shared`
- `@agent-console/edge`
- `@agent-console/ui`

The packages keep their `@agent-console/*` names. The current version is in each
package's `package.json`.

This repository does not contain a downstream distribution's private composition,
configuration or native packaging.

## Import rules

- Shared contracts import no other workspace package.
- Edge and UI may import shared contracts through explicit exported subpaths.
- Core relative imports stay within their package.
- Edge and UI do not import one another or a downstream distribution.
- Consumers use explicit package exports; they do not reach into source paths.

`pnpm check:core` checks these rules. It also runs a strict generic privacy scan over:

- source
- tests
- assets
- emitted package files

The scan rejects:

- credential shapes
- personal home paths
- non-example email addresses

There is no baseline or private vocabulary in this repository. A zero finding result is
a bounded automated check. It sits alongside review of the source allowlist and licenses.

`pnpm check:core` also checks the [source manifest](core-source-manifest.json):

- Every file that the manifest lists as part of the core must exist.
- Each `importedSha256` in `adaptedFiles` must be the SHA-256 of the current file.
  When you change one of these files, update its hash in the same change.
  The check prints the current value.
- `upstreamSha256` and the other hashes are historical. Do not update them.

## Development and package consumption

Condition selection:

- Workspace TypeScript tests select the `source` condition.
- Normal package resolution selects compiled ESM JavaScript.
- TypeScript consumers select emitted declarations.

Node 24 cannot strip TypeScript inside `node_modules`. Source exports are therefore
insufficient for installed consumers.

`pnpm build:packages` cleans and compiles all three packages in dependency order.

- Each package includes `dist-package/` only.
- That directory holds declarations, the MIT license and necessary runtime assets.
- UI assets preserve relative CSS and font paths.
- Font notices remain with the font assets.
- Package exports are explicit, with no wildcard exposing every internal module.

Edge exports:

- The edge exports a start function accepting an environment and optional generic
  extensions.
- A distribution owns its entry and passes those extensions.

UI exports:

- The UI exports its mount function, extension contracts, selected reusable components
  and Vite configuration.
- A distribution owns its page and mounts its extensions.

## UI extensions

The optional `UiExtension.conversationRow` pure function receives a `ConversationRow`
with its role and original text.

Row kinds:

- User rows have kind `user`.
- Notice rows have kind `notice` and a `noticeKind` when one was parsed.

Return values:

- Return `{ label, text }` for a user row to show a source label and display text.
- Return `{ summary }` for a notice to show a closed disclosure.
- Return nothing to keep the default presentation.

Behavior:

- The original text remains available for copy and resend.
- Errors fall back to the default presentation.
- Extensions are consulted in registration order until one returns a result.

### Session attention

One UI extension can supply a pure `sessionAttention(sessions, ext, machines)` policy.
It receives the current sessions, the list's extension data and all enabled machine names.
Return a `SessionAttention` object or return nothing to keep the usual counts.

```ts
const checks: UiExtension = {
  id: "review-checks",
  sessionAttention: () => ({
    reasonFor: session => needsReview(session) ? "Review requested" : null,
    coverageByMachine: new Map([["example", "incomplete"]]),
  }),
};
```

`reasonFor` returns plain text for a confirmed problem. A running idle or waiting session
moves to Needs attention. An existing attention session keeps its own explanation and counts
once. Other groups stay unchanged. Blank reasons have no effect.

Use `coverageByMachine` to report gaps, even for machines with no sessions.
`incomplete` means some checks were unavailable. `unknown` means the extension cannot
establish coverage. Omit machines with no gap. Supply only confirmed reasons.
For selected machines with gaps, the header shows the confirmed count or a dash
when there are no confirmed matches. Open the count notice to see which machines are affected.

If the policy throws, coverage is unknown for all enabled machines.
If a resolver throws, only its machine gets that warning. Other rows still render.

### Display defaults

One UI extension can supply `displayDefaults`, a live source of workspace names, host order,
host colors and model display names. Use it for values the page learns after sign-in.

```ts
let current: DisplayDefaults = {};
const listeners = new Set<() => void>();

const names: UiExtension = {
  id: "display-names",
  displayDefaults: {
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot: () => current,
  },
};

function update(next: DisplayDefaults) {
  current = next;
  for (const listener of listeners) listener();
}
```

Return the same object from `snapshot` until the values change. The UI updates in place.

| Field | Effect | Without it |
| --- | --- | --- |
| `workspaceLabels` | Names the Workspace filter's slugs and sets their order | The slug, in list order |
| `machineOrder` | Orders the Machines list and the Session filter | Server order |
| `machineColors` | Colors host badges, as `#rrggbb` | One core color |
| `models` | Names a session's model by exact model id: `{ label, detail? }` | The model id |

`models` matches the normalized model id exactly; a prefix or a pattern never matches. `label`
replaces the id in the model badge, its accessible label and popover, the activity details and
the context usage detail. The popover and the activity details also show `detail` when present.
The session data, the model switch and the context numbers keep the real id.

- A label never adds a workspace option. An order, color or model name never adds a host or a model.
- A host order or color the user saved on the device wins over these values.
- A malformed slug, an empty label or an invalid color is ignored. Other entries still apply.
- A model entry is ignored when its id is not a valid model id, its `label` is empty or not a
  string, or its `label` or `detail` contains a line break or is over 64 or 120 characters.
  Other entries still apply.
  A label or detail is shown as text, never as markup.
- A second extension with `displayDefaults` fails registry creation.

## Edge extensions

### Usage provider selection

An edge extension may implement `usageProviders(ctx, refresh)`. It selects the primary
usage reader's providers before the read starts.

- The hook is synchronous.
- Base the decision on data already held by the extension.
- Return `undefined` when no selection is available.
- Core intersects selections from all extensions.
- An empty intersection uses the ordinary unfiltered read.
- Existing `decorateUsage` hooks still receive the in-flight promise and can compose
  the response as before.
- Readers that reject the provider filter with `invalid-query` are retried without it.
- Subsequent reads use the unfiltered request for that reader.

### Session account check

An edge extension may implement `checkSessionAccount({ machine, provider, account })`.
For a fresh Antigravity session, the hook receives provider `agy` and the selected nickname.
If the caller omits `account`, the daemon uses its default login and the edge skips the hook.

For Codex and Claude, core calls it before the daemon starts a session or changes its account:

- a session create (browser, coordination relay or attested create);
- an account switch of a running session;
- a resume of a stored session, including the maintenance actions that resume it;
- a relayed resume check or resume create;
- a cross-machine resume move.

`account` is the nickname the session starts on:

- A create or switch passes the selected account.
- A stored session passes its bound account. A queued switch replaces it for Claude, and for Codex
  when the binding failed. Any other queued Codex switch is asked about as well, after the bound account.
  The session list does not say who queued a Codex switch, so an automatic failover is asked about like
  an explicit switch.
- A relayed resume without an account passes the one the daemon resolves.
- `null` means the machine's default account. A create without an account, a provider-history
  import and a stored session with no bound account pass it. The extension decides what the default is.

The result:

- Return `undefined` to allow the account.
- Return a short reason to refuse it. The edge answers `409` with error code
  `account-refused` and that reason, and the daemon is not called.
- A throw or rejection refuses with a generic reason and does not expose its text.
- The first refusal across extensions wins.
- An account switch takes the provider from the existing session. When an extension
  implements the hook and the session cannot be read, the switch is refused.
- A resume move refuses with `409 resume-account-mismatch` and creates nothing. The check runs
  before the first start only, so an exact retry still returns its stored outcome.
- A relayed resume check also refuses with `409 resume-account-mismatch`, with the extension's reason
  as its message, because its callers accept only the resume codes.
- A stored session is refused when its machine, its account binding or its queued switch cannot be read,
  or when the machine does not list that exact session id.
- A session under a launch profile that owns the provider login does not ask about the default.
- A History resume is not checked. It binds no account, and the edge does not know its provider.
- An edge without the hook sends the same daemon requests as before.

### Managed session access

An edge extension may implement `managedSessionAccess(ctx)` to let a managed principal use a
session without a stored grant. A `tester-` principal can read it or only list it, and a `sender-`
principal can send input to it. Use the hook when the distribution already knows which live sessions such a
client should reach, for example after a session is replaced.

`ctx` holds `principalId`, `access` and the exact live session as `target`.

```ts
let shared = new Set<string>(); // Refreshed elsewhere, whenever the source changes.

const directory: EdgeExtension = {
  id: "directory",
  managedSessionAccess: ({ principalId, access, target }) =>
    principalId === "tester-reader" && access === "read"
    && shared.has(JSON.stringify([target.machine, target.sessionId, target.sessionIncarnation, target.sessionCreatedAt])),
};
```

`access` is `read` or `list` for a managed reader and `send` for a send-only principal. One answer
never covers another kind. Core asks `list` only for the session list, and only after it asked
`read` for the same session and the hook refused. An allowed `read` therefore wins.

Answering:

- Only a strict `true` allows. A missing hook, `false`, any other value, a Promise or a throw refuses.
- The hook is synchronous. Decide from data the extension already holds, without I/O.
- One request can call the hook twice for each eligible session row, and queued input asks again
  every few seconds. Do not read the source again on every call. Refresh the data elsewhere and
  look the answer up.
- Compare all four `target` fields. A reused session ID with another incarnation or creation
  time is a different session.
- Core asks again on every request and stores no answer. Access ends with the next request
  after the hook stops allowing it.
- Only one extension may implement the hook. A second one fails startup.

Core asks only when all of these hold:

- No stored grant already allows the access.
- The machine is active and listed in the managed principal's `machines`.
- The session's current owner is a configured ordinary principal, not root or a managed one,
  and may use that machine.
- The daemon lists the session with an incarnation and a creation time.

Ordinary principals, root and cross-owner viewers never reach the hook. Ownership does not change.

| Access | What an allowed session opens |
| --- | --- |
| `read` | Its row in `GET /api/sessions`, and its glance, buffer and saved draft routes |
| `list` | A reduced row in `GET /api/sessions`, without conversation text |
| `send` | The three session routes in [Send-only principals](#send-only-principals) |

No kind opens history, the board, control or terminal access.

#### List-only rows

Use `list` for a client that needs to know that a session exists and whether it is busy, but must
not read it. The glance, buffer and saved draft routes answer `404`, as if the session were not
listed.

Core puts these fields in the row and no others:

| Fields | Content |
| --- | --- |
| `machine`, `id`, `created_at`, `session_incarnation` | The exact identity |
| `agent`, `status` | The provider and the runtime status |
| `last_terminal_activity_at`, `activity_observed_at` | Activity times |
| `turn_state` | Only `phase` and `last_turn.outcome` |
| `startup` | Only `state` |

- A field is absent when the full row does not have it.
- A field that a later version adds to session rows stays out until core adds it to this list.
- `decorateSessions` receives the reduced row. What the extension sets on that row, or returns as
  metadata, reaches the reader. Core does not filter it, so do not add conversation text there.
- A stored read grant or `globalRead` still shows the full row.

#### Queued input

Core asks again after it reads the live session and directly before it delivers a queued message.

- **A refusal is final.** The message ends as `refused` with `outbox-authorization-changed`. This
  also happens when the hook fails briefly, so the client must submit a new message.
- A message that is already being delivered cannot be recalled.
- If the result of a delivery is uncertain, core reads the receipt only while access remains.
  Until then the message stays `unknown` and is not sent again. After access returns, the result
  can take about five minutes to appear.
- An uncertain message stays `unknown` if its session is gone or replaced, because core can no
  longer ask about it.

### Extension outbox

An authenticated edge route can enqueue input in Salon's durable outbox through
`ctx.outbox`.

Import these from `@agent-console/edge/extensions`:

- `EdgeExtension`
- `EdgeOutboxInput`
- `EdgeOutboxRecord`
- `EdgeOutboxPendingResult`
- `EdgeOutboxError`

An adapter first checks its channel grant and resolves the recipient. It then supplies
the exact target and its own trusted source metadata. For example, a write route can
admit:

```ts
const result = await ctx.outbox.admit({
  inputId: "example-input",
  target: {
    machine: "example",
    sessionId: "example-session",
    sessionIncarnation: "example-incarnation",
  },
  text: "Example reply",
  source: { channel: "companion", label: "Companion device", prefix: "(companion) " },
});
ctx.sendJson(result.status, result);
```

Requirements and checks:

- The facade requires a persistent edge state database.
- Admission needs a CSRF-checked write route.
- Every call uses the request's authenticated principal and device.
- Every call uses the current route permission.
- In multi-user mode, every call uses the exact target's session grant.
- The edge rechecks authorization after daemon observation.
- Before provider submission, the shared dispatcher checks again:
  - the original route permission
  - the principal
  - the session
  - the issuing device
- Adapters enforce their own channel and recipient policy before calling `admit`.

Input ID and channel:

- The input ID is opaque and scoped to the principal, extension and channel.
- The ID uses 1–128 letters, digits, periods, underscores or hyphens.
- The channel name is lowercase, up to 64 characters, using letters, digits and hyphens.

Admission results:

- A new input returns `201`.
- The same ID, exact target, text and source return the existing record with `200`.
- Changing the target, text, label, prefix or Telegram message ID for an existing key returns
  `409 input-id-conflict`.

Source fields:

- The record stores `channel`, `label` and `prefix` as structured source fields.
- Salon adds the trusted prefix and its separator once when composing the provider prompt.
- The user bubble then includes the prefix from that prompt.
- Supply the label and prefix from trusted adapter metadata, independent of the user text.
- The complete prompt is limited to 16 KiB of UTF-8.

Telegram message ID:

- An adapter can pass the optional `telegramMessageId` of the message that the input came from.
- It is a string of 1–19 decimal digits without leading zeros. Any other value returns
  `400 invalid-request`, and nothing is stored.
- The ID is only an archive label. It has no effect on authorization or routing.
- An ID is unique only within one chat. Do not use it as a key.
- The edge stores the ID with the input. It is kept across an edge restart and a resend.
- A replay must pass the same ID. A different, missing or added ID returns `409 input-id-conflict`,
  and the stored ID does not change.
- The edge sends the ID only if the target daemon advertises `telegram_message_id` when the edge
  sends the prompt. Otherwise the prompt goes out without it.
- The record and the browser's reply queue do not contain the ID.

Reading a record:

- Call `await ctx.outbox.get({ channel, inputId })` before resolving a target or to poll
  the same admission.
- An absent key in the caller's namespace returns `404 input-not-found`.
- For an existing key, the edge verifies access to its stored exact target before
  returning the record.
- Read and replay require the target incarnation to be observable.
- A successful read returns `200` even when the delivery state is pending, refused or
  unknown.

The record includes:

- the outbox intent ID
- state
- revision
- timestamps in Unix milliseconds
- the request ID, receipt and delivery error code when available

Result shape:

- `admit` and `get` return a discriminated result with `ok` and `status`.
- On success, use `record`.
- On failure, use the typed `error.code`.
- An accepted input enters the shared dispatcher.
- There, its state and receipt reflect provider submission.

#### Check for pending replies

Before a lifecycle action on a session, a route can check whether that session still
holds unsent replies:

```ts
const pending = await ctx.outbox.pendingFor(target);
if (!pending.ok) return ctx.sendJson(pending.status, pending);
if (pending.count > 0) return ctx.sendJson(409, { ok: false, error: { code: "replies-pending" } });
```

- `target` is the exact `machine`, `sessionId` and `sessionIncarnation`.
- `count` is the number of replies in the `queued`, `sending` or `unknown` state. It is `0`
  when there are none.
- A released `unknown` reply still counts until it is retired. Core's own lifecycle check
  ignores it, so a route can refuse an action that core would allow.
- It covers replies from every principal, because they share the session's queue. It never
  returns whose they are, their IDs or their text.
- It covers only that incarnation. Core does not check that the incarnation is live outside
  multi-user mode, or for root in multi-user mode. Take it from the current session list.
- The request's own principal must be allowed to use the session. If not, or if the target is
  outside the route's `:machine` and `:id`, the result is `403 forbidden`. The
  `outboxOwnerDispatch` capability does not widen this.
- The count is a snapshot, not a lock. A reply can still arrive before the action runs.

#### Admit on behalf of the target's owner

A route whose recipient authority is external can set `outboxOwnerDispatch: true`.

- The capability is off by default.
- It applies only to that route.
- The route must then pass `ownerPrincipalId` to `admit`.
- That value is the owner that its authority asserts for the exact target.
- Without the capability, any `ownerPrincipalId` returns `403 forbidden`.
- With it, a missing value returns `400 invalid-request`.
- There is no wildcard and no fallback to the caller.

Admission and dispatch:

- The edge accepts the input only when all of these hold:
  - the caller holds the route permission
  - the caller can access the target machine
  - the asserted owner currently owns that exact session incarnation
- The record is dispatched as the owner and stores the caller for audit.
- Every dispatch attempt checks again that:
  - the capability exists
  - the caller still holds the permission and machine access
  - the owner still owns the incarnation
- An ownership change refuses the queued item with `outbox-authorization-changed`.

Credential rotation:

- Authorization is tied to the caller principal, not to a credential generation.
- Rotating the caller's credential alone does not cancel queued on-behalf items.
- This lets queued work survive credential rotation.
- Dispatch still rechecks the principal's current access.
- To stop such work, remove the caller's route permission or machine access.
- Rotation alone is not a revocation of the principal's grant.

Capacity:

- On-behalf items share the owner's per-target outbox capacity.
- That capacity also holds the owner's own items and items from other callers.
- There is no per-caller reservation or quota.
- One caller can fill that scope and cause other admissions to return
  `507 capacity-exceeded`.
- This keeps one shared limit for the target.
- Grant the route permission only to adapters trusted to manage their admission rate.

Reading the reply:

- On-behalf records are not readable through `ctx.conversation` by default.
- The reading route must set the separate, default-off `outboxOwnerReplyRead: true`.
- That capability is not implied by `outboxOwnerDispatch`.
- The read returns only the first reply after that record's own submission receipt,
  in its exact incarnation.
- The caller's query must name the caller's own stored record and its exact target.
- Every read repeats the admission checks.
- Every read requires the history to belong to the owner.
- A failed check returns `forbidden`.
- The read does not list or select any other history.
- It returns `history_order_unavailable` when other user text appears between the
  receipt and the reply.

Holding both capabilities:

- A holder of both can queue a prompt and read back the first reply.
- The reply is up to 16 KiB and can be read repeatedly.
- That reply is whatever the owner's agent printed next.
- It can include earlier conversation.
- It is not necessarily an answer to the queued prompt.
- Grant both capabilities only to an adapter that you trust with the owner's agent output.

Residual risk:

- A holder of the route permission on a capability route can queue prompts into any
  exact session incarnation it can name.
- Those prompts go in for that session's current owner.
- This applies on every machine the caller and the owner can both access.
- Grant the permission only to an adapter that enforces its own recipient policy.

Storage and rollback:

- The outbox store keeps the caller in the existing admission record.
- There is no schema change and no migration.
- Rolling back to a build without the capability leaves the item queued under the owner.
- That build refuses it unless the owner also holds the route permission.

#### Scoped conversation submissions

A distribution can let the conversation pane submit through one of its own extension
routes. Each submission binds to a dynamic scope the distribution controls.

- This is opt-in and server-side.
- The pane never chooses a target on its own.
- Only the extension's hook decides whether scoped work may proceed.

The extension declares an optional `submissionScope` hook. Core resolves it:

- before admitting scoped intent
- before accepting a retry that would submit
- before dispatching unattempted work

Scope rules:

- Core always resolves against the exact original target, never a replacement.
- Only a strict `true` authorizes.
- A missing, `false` or throwing scope refuses the work in place.
- An extension without the hook keeps the static grant checks alone, exactly as before.

```ts
const allowed = new Set(["example-session"]);
const extension: EdgeExtension = {
  id: "example",
  submissionScope: context => allowed.has(context.target.sessionId),
  routes: [{
    id: "conversation", pattern: "/api/ext/example/conversation", methods: ["PUT"],
    permission: "debug",
    async handle(ctx) {
      const body = await ctx.readJsonBody() as { inputId?: unknown; target?: unknown; text?: unknown };
      // Validate the body, then admit the pane's scoped intent with a trusted source.
      const target = body.target as { machine?: unknown; sessionId?: unknown; sessionIncarnation?: unknown } | undefined;
      if (typeof body.inputId !== "string" || !target || typeof target.machine !== "string"
        || typeof target.sessionId !== "string" || typeof target.sessionIncarnation !== "string"
        || typeof body.text !== "string") {
        ctx.sendJson(400, { ok: false, status: 400, error: { status: 400, code: "invalid-request" } });
        return;
      }
      const result = await ctx.outbox.admit({
        inputId: body.inputId,
        target: { machine: target.machine, sessionId: target.sessionId, sessionIncarnation: target.sessionIncarnation },
        text: body.text, source: { channel: "pane", label: "Conversation pane", prefix: "" },
      });
      ctx.sendJson(result.status, result);
    },
  }],
};
```

The hook receives:

- `principalId`: the principal the intent dispatches as
- `mappedPrincipalId`: the same principal under the identity decoration hooks receive
- `accessMode`: `single-user`, `multi-user` or `open-access`
- `target`: the exact original target
- `grant`: the installed route grant

Match a claim by its owner:

- In multi-user mode `mappedPrincipalId` equals `principalId`.
- In the other modes it is `operator`.
- A multi-user principal can also be named `operator`. Check `accessMode` before you match
  a claim that belongs to the single-user operator.
- Open access refuses extension admissions. The hook runs there only for work that is
  already in the store.

Refusals:

- A refused admission returns `403 forbidden` and creates no durable work.
- A refused retry is refused with `outbox-authorization-changed`.
- An unattempted queued item whose scope is lost is refused the same way.
- Refused work is never submitted or re-targeted.
- This includes a delayed item and work queued across an edge restart.
- An already-attempted uncertain attempt still reconciles against its original receipt.
- The scope gate never runs there, so reconciliation cannot submit again.

The pane opts in with `registerConversationSubmissionRoute` from `@agent-console/ui/api`.
Register the PUT route the extension serves. The pane then admits journal admissions
through that route instead of the core outbox route.

```ts
import { registerConversationSubmissionRoute } from "@agent-console/ui/api";

registerConversationSubmissionRoute("/api/ext/example/conversation");
```

Route behavior:

- The route handler reads `{ inputId, target, text }` from the request body.
- Retry, receipt reads, transfer and queue blockers stay on the core outbox routes.
- A scoped submission therefore reconciles and retries through the same durable store
  as a core admission.

Pane-facing source prefix:

- A pane-facing source should use an empty prefix.
- The record omits text on the wire.
- The pane echoes the text it submitted.
- An empty prefix keeps the echo and the later core read identical.

See [package consumption](package-consumption.md) for the local producer and isolated
installed-package check.

### First reply to an extension input

Use `ctx.conversation.firstReplyAfter` to read one assistant text message after an
input that the same extension delivered.

Query fields:

- Pass the session list's exact `created_at` and `session_incarnation`.
- Pass the machine and session ID.
- Use either the outbox record's `outboxIntentId` or its submitted receipt's
  `request_id` as `receiptRequestId`.
- The facade resolves both from the authenticated principal and extension's durable
  outbox.

```ts
const result = await ctx.conversation.firstReplyAfter({
  target: { machine, sessionId, sessionCreatedAt, sessionIncarnation },
  outboxIntentId: record.outboxIntentId,
});
if (result.status === "found") {
  const { event_id, order, text, created_at } = result.reply;
  // Use event_id to claim the reply before delivering text to the channel.
}
```

Import these from `@agent-console/edge/extensions`:

- `EdgeConversation`
- `EdgeFirstReplyQuery`
- `EdgeFirstReplyResult`
- `EDGE_FIRST_REPLY_MAX_TEXT_BYTES`

Availability and checks:

- The session list advertises `data.capabilities.extension_first_reply` when
  authenticated requests can use the facade with a persistent outbox.
- Each read checks the current route.
- Each read checks the original admission grant.
- Each read checks access to the exact session and its history.
- Adapters apply their own channel grant before calling the facade.

| Status | Meaning |
| --- | --- |
| `found` | The reply includes a provider-neutral event ID, numeric order, text and the history timestamp. Text is capped at 16 KiB of UTF-8. |
| `none_yet` | The input is bound in the observed history and no later assistant text message appears in that window. |
| `wrong_incarnation` | The submitted input, session identity or history binding conflicts with the requested incarnation. |
| `unavailable` | The reason describes missing receipt, session, history or ordering evidence. A later poll can pick up newly available evidence. |
| `invalid_request`, `unauthenticated`, `forbidden` | The query or its access checks failed. |

Codex history:

- Codex history places the submitted request on its user row via the daemon's
  `prompt_request` binding.
- The facade selects the first assistant text row after that anchor.
- This works when the history fits in one bounded read of up to 100 provider rows.
- Codex transcript byte offsets establish the sequence relative to the receipt.

Reply order:

- The public `order` is the assistant row's Unix timestamp in milliseconds.
- It is used after verifying that those timestamps strictly increase in the window's
  assistant text sequence.
- These return `unavailable`:
  - tied, reversed or missing assistant timestamps
  - a compaction boundary after the anchor
  - longer histories
  - incomplete reads
  - missing anchors

Event ID:

- The event ID is derived from the target, history identity, assistant timestamp and
  full text.
- Moving an otherwise unchanged row to a different byte offset preserves both its event
  ID and its order.
- Compare positions for the exact target.
- Use the event ID as an opaque claim key.

Claude history:

- Claude history exposes transcript order.
- The current daemon lacks an authoritative binding from its submitted prompt receipt
  to a user history row.
- The facade therefore returns `unavailable` with `provider_order_unavailable`.

## Edge principal settings

### Owner-dispatch machine grants

A principal in `AGENT_CONSOLE_PRINCIPALS` may set `dispatchMachines` to an array of
configured machine names.

These grants allow the principal to submit input through an extension route that
explicitly enables owner dispatch. Two conditions also apply:

- The principal holds that route's permission.
- The target session belongs to the asserted owner.

Limits:

- The grants do not grant session creation, listing, terminal access, or other machine
  access.
- For a dispatch-only principal, set `machines` to an empty array and grant the
  extension's route permission.
- Names must be distinct.
- Names must not also appear in `machines`.

Rechecks and restrictions:

- Queued input is rechecked against the current grant before dispatch.
- The same grant also satisfies the caller machine check for routes enabling
  `outboxOwnerReplyRead`.
- Root and managed tester principals cannot configure `dispatchMachines`.
- Unknown principal fields cause startup to fail.
- Remove them from configuration before upgrading.

### Read-only global view

A non-root principal in `AGENT_CONSOLE_PRINCIPALS` may set `globalRead: true`. It then
sees what the root principal sees without gaining any control.

The flag widens reads only. These read the same way they do for root:

- session and machine lists
- session info: the parent, opener and badge source (`GET /api/sessions/:machine/:id/info`)
- the activity and resource event streams
- history lists
- history messages and images
- audio on user messages. Only root and the session's owner see and fetch audio on assistant messages.
- usage scope
- the board

Ownership and history:

- Listing never claims an unowned session.
- Listing updates the ownership records of the principal's own sessions and history, and of
  sessions shared with it, only on its `machines`. On any other machine it only reads.
- History for a session the principal does not own uses the stripped view.
- The stripped view removes owner-only fields.
- Conversation messages and compaction summary rows remain.

Every write and control route keeps its existing check. These stay limited to the
principal's own sessions and `machines`:

- sending input
- starting or stopping sessions
- terminal attach
- shell tickets
- uploads
- outbox and extension routes
- machine preferences

Glance and buffer previews are not opened by this flag.

UI signals:

- The auth status response sets `principal.globalRead: true` for a configured non-root
  principal.
- Each session row that principal does not own carries `read_only: true`. So does its own
  session on a machine outside its `machines`, because the edge refuses writes there.
- Both fields only drive display.
- For those sessions, the shared UI hides or disables:
  - the reply composer
  - rename
  - terminal attach
  - kill
  - recover
  - auto-resume controls
- The shared UI also shows a Read-only hint.
- The edge never reads either field as an authorization input and still refuses the
  writes.
- Root is never marked.

Deployment:

- The intended deployment is a revocable observer.
- One example is a managed tester principal with `globalRead: true`.
- The root principal cannot configure the flag because it already has the global view.
- A non-boolean value fails startup.

### Interactive test credentials

Use a fresh `tester-` ID for tests that create sessions and reply to them.
Reusing a reader ID would give its current credential the new rights.
Add an entry like this to `AGENT_CONSOLE_PRINCIPALS` and replace `fixture` with a configured machine.

```json
{
  "id": "tester-interactive",
  "managedCredential": true,
  "interactiveTest": true,
  "machines": ["fixture"],
  "permissions": []
}
```

Supply at least one machine. Omit the token, `sendOnly`, `globalRead`, dispatch and service grants,
and cross-owner rules. Apply the configuration before issuing a credential.
Run these commands as the database owner with absolute paths.
Choose a new output file in a private directory and deliver it privately to the tester.

```bash
agent-console-test-credential create --db "$STATE_DB" --principal tester-interactive --out-file "$PRIVATE_FILE"
agent-console-test-credential audit --db "$STATE_DB" --principal tester-interactive
agent-console-test-credential revoke --db "$STATE_DB" --principal tester-interactive
```

The browser cookie and bearer token give the same access. The tester can read its own sessions
on the listed machines. Stored grants, extension grants and history sharing cannot add other sessions.
Create a session with `agent` and optional `cwd`, `title` and `prompt`. The edge assigns the ID and owner.

The tester can queue text replies, see its own replies in every state and cancel them under the normal rules.
Each reply belongs to one exact session incarnation. Retrying the same ID and text returns the same item,
even after delivery. Changing the text for that ID returns a conflict.

A replacement session requires fresh ownership. Shell commands, terminal access, uploads, settings,
account changes, pairing, resume, archive and deletion are unavailable.
Revocation blocks the next request and prevents delivery of replies still queued, even after reissue.
It cannot recall a delivery already in progress.

### Per-session read grants

A stored grant names one session. To let a distribution decide per live session instead, see
[Managed session access](#managed-session-access).

Use a managed `tester-` principal with `managedCredential: true`, empty `permissions`
and neither `sendOnly` nor `interactiveTest`. Include the target machine in its `machines` list. Leave
`globalRead` unset to keep the session list scoped.

Run the owner tool against the edge state database.

```bash
agent-console-test-credential grant --db /path/to/state.sqlite --principal tester-reader --machine host --session SESSION_ID
agent-console-test-credential grant --db /path/to/state.sqlite --principal tester-reader --machine host --session SESSION_ID --history
agent-console-test-credential grants --db /path/to/state.sqlite --principal tester-reader
agent-console-test-credential ungrant --db /path/to/state.sqlite --principal tester-reader --machine host --session SESSION_ID
```

- `GET /api/sessions` adds only the granted machine and session, with its live incarnation.
- The reader can use existing tester GET routes for that session, including glance and buffer.
- The grant adds no write, control or terminal access. It adds no history access unless
  the owner opts in with `--history`.
- Ownership, send grants and service board completeness stay unchanged.
- The tool refuses unowned and root-owned sessions. A change of owner invalidates access.
- `ungrant` removes one grant. `revoke` removes all grants for that principal.
- The tool audits changes. They take effect on the next request without a restart.

#### History access

`grant --history` also lets the reader follow the text of that session's current
conversation. Each `grant` sets the whole scope, so a later `grant` without the flag
turns history off. Grants made before this option existed have no history access. A
`sender-` principal cannot have it. `grants` shows the setting, and the audit records
`grant-history`.

The reader can use three routes:

| Route | What the reader gets |
| --- | --- |
| `GET /api/history/sessions?machine=…` | Only the granted conversation's entry, with `title: null`, `resumable: false` and no prompt previews. |
| `GET /api/history/sessions/:machine/:id/messages` | The latest user and assistant text, at most 50 messages. |
| `GET /api/resources/events` with `conversations` | The same text again whenever it changes. |

User text requires `agent-session` v1.47.20 or later. For both messages and events, the edge
shows user rows marked `author: "person"`. For a `mixed` row it uses only text parts marked
`person` and ignores the joined text. Without those parts, the row stays hidden. The edge
also hides rows with a missing, `added`, `unknown` or unrecognized author.

Authorship never grants access. Owners, root and global readers keep their existing views.

The text follows the granted session when a clear starts a new conversation. If a newer session
continues the granted conversation, the reader loses the text. Once that session clears, or a
maintainer repairs, re-claims or revokes it, history stays off until the owner runs
`grant --history` again.

List the conversation once before reading it. The list records the entry for the
session's owner, never for the reader.

Limits on what the reader can ask for:

- `q` must equal the provider session ID of a granted session. Any other search gets a
  400 with `error.code` set to `history-search-not-granted`, because a search looks
  inside every conversation on the machine. Clients should check the code, not the message.
- `limit` can only lower the number of messages. `cursor` and `direction=older` get a 400.
- The edge reads back at most three daemon pages (300 rows). If all of them are tool
  rows, the reader gets no messages.
- Stars, resume, images and remote images stay refused.

What the edge leaves out:

- Tool calls and results, reasoning, goals, notices, mailbox events, compaction, runtime
  commands and shell commands.
- Image and file metadata, and the path of an upload in a prompt. A path without closing
  quotes, such as the one in Claude's `[Image: source: …]`, takes the rest of its line
  with it, because nothing shows where the file name ends. A path the assistant writes in
  its own answer stays.
- The end of a prompt that the daemon shortened to 65,536 characters, from the first slash
  in the last 4,096 characters of its last line. It can be the start of an upload path.
- A possible upload path at the end of each person part in a `mixed` row. The daemon can
  shorten a part without marking it. This can also hide a harmless absolute path or a slash
  command and the words after it on the last line.
- An assistant message without typed text parts. Its plain text can contain reasoning.
- Blocks a provider added to a user message, such as system reminders and environment
  context. The edge drops a block when any of its lines opens with a tag or a known
  heading. If no block is left, or the blocks cannot be separated, it drops the message.

The last rule also hides a prompt that a person wrote with a line of HTML or XML. Markup
inside pasted content is kept when the paste has matching boundaries.

Access ends with `ungrant`, `revoke`, a new owner, or a newer session that continues the
same conversation. A newer session needs its own grant. Requests are refused at once, and
an open event stream closes within about three seconds without sending more text.

### Send-only principals

A send-only principal lets a client without a browser, such as a device bridge, send
input into a few approved live sessions.

Declare it in `AGENT_CONSOLE_PRINCIPALS` with:

- an ID that starts with `sender-`
- `managedCredential: true`
- `sendOnly: true`
- at least one entry in `machines`
- empty `permissions`

Restrictions:

- It has no configured token.
- It cannot set `globalRead`, `dispatchMachines` or `boardServiceGrants`.
- A cross-owner session rule cannot name it as viewer or owner.

The principal uses only a bearer token. It may call four core routes:

- `POST /api/sessions/:machine/:id/attachments`
- `PUT /api/sessions/:machine/:id/outbox/:intent`
- `GET /api/sessions/:machine/:id/outbox/:intent` for its own item status
- `POST /api/speech/:provider/transcriptions`

Every other route returns 403. This includes:

- speech synthesis
- the speech provider list
- session lists
- history, except that the audio route answers 404, as for a session the caller cannot read
- glance
- buffer
- terminal
- session creation
- lifecycle controls

Sign-in with the token returns 401, so it never receives a cookie.

Send grants:

- The session routes also need a send grant for that machine and session, or an extension that
  allows it through [Managed session access](#managed-session-access).
- The owner tool records the session's current owner with the grant.
- The grant does not change ownership.
- A request is refused with 403 when:
  - the grant is missing and no extension allows the session
  - the session now has another owner and no extension allows it
  - that owner is root, a managed principal or no longer configured
- Queued input is checked again before delivery.
- Removing a grant therefore stops input that is still waiting, unless an extension allows it.

Run the owner tool on the edge host against the edge state database:

```bash
agent-console-test-credential create --db /path/to/state.sqlite --principal sender-bridge --out-file /path/to/private-token
agent-console-test-credential grant --db /path/to/state.sqlite --principal sender-bridge --machine host --session SESSION_ID
agent-console-test-credential grants --db /path/to/state.sqlite --principal sender-bridge
agent-console-test-credential ungrant --db /path/to/state.sqlite --principal sender-bridge --machine host --session SESSION_ID
agent-console-test-credential revoke --db /path/to/state.sqlite --principal sender-bridge
```

Owner tool behavior:

- `grant` refuses a session without an owner or one owned by root.
- `revoke` also removes the principal's grants.
- A credential issued again therefore starts with none.
- The audit log records each create, grant, ungrant and revoke.
- Changes take effect on the next request without an edge restart.
