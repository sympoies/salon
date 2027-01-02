# SDK changelog

Changes in each Salon core SDK release, newest first.

- Release prep adds the new entry at the top. See [SDK release](sdk-release.md#prepare-a-release).
- To build or consume the packages, see [package consumption](package-consumption.md).
- Entries are historical records. They describe each release as shipped.

## Unreleased

- The new command `agent-console-handover` creates, inspects and backs up a handover journal and its
  decision witness (#1635). The edge opens them only with `AGENT_CONSOLE_HANDOVER=1`. Keep the switch
  off. See [Handover evidence](handover-evidence.md).
- With that switch, the edge serves the two relay routes of a coordinator handover (#1636). They
  preview a transfer, move a batch of mail and give a child its new parent. They cannot finish a
  handover yet. The switch also needs the new `AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY`.
- The switch now also needs `AGENT_CONSOLE_HANDOVER_STAGE`, `forward` or `reversible` (#1637). Without it,
  the edge does not start while the switch is on. With `reversible`, the edge can give the unread mail and
  the children of a handover back to the predecessor, and then it releases both sessions. Every host must
  have the same stage. After the predecessor was deleted, a final transfer releases both sessions in either
  stage. An earlier edge cannot read a journal with a release.
- `agent-console-handover reconcile` finishes interrupted handover work while no coordinator is designated
  (#1637). It uses the environment of the edge. A distribution with its own permissions calls
  `runHandoverCli` from the new export `@agent-console/edge/handover`.
- Upgrade to `agent-session` v1.47.20 or later for readers with `grant --history` (#1318).
  Older daemons provide no authorship information, so these readers see no user text from them.
  In mixed messages, readers see only the parts the daemon attributes to a person.
- Stopping the shared outbox dispatcher now aborts in-flight read requests and prevents new
  dispatcher reads after stop. In-flight prompt submissions keep running (#1606).
- To select an account for create, resume or resume preflight, upgrade the target to
  `agent-session` v1.40.14 or later and send `account`. The edge rejects the removed request
  keys `claude_account` and `codex_account`. Both fields remain in session status.
- `SessionAccountRequest.provider` now includes `agy` (issue #1549). Extensions receive
  `checkSessionAccount` for an explicit Antigravity account on a fresh create. Omitting
  `account` keeps the default login and skips the hook.
- The Shell page now says "Shell is unreachable. Check the network connection." by itself when a shell
  disconnects and its automatic status check gets no answer within 3 seconds or fails to connect
  (issue #1523). The message goes away when the terminal opens again or the check succeeds.

## SDK 0.1.177

### Before you upgrade

- Replace `LiveConversationPanel` and the removed UI export `./live-conversation-panel` with
  `SessionConversationPane` from `./session-conversation-pane`. Use its `refreshRef` to refresh (#1020).
- Update native startup fixtures and proxies for `GET /api/auth/status`. Return HTTP 2xx with
  `{"ok":true,"authenticated":true}` for a valid sign-in. Set `authenticated` to `false` for a rejection.
  Without `ok: true` and a boolean `authenticated`, the app retries the check (#1582, #1589).
- Back up the edge state database (`AGENT_CONSOLE_STATE_DB`) before restarting. The edge adds
  `outbox_pause` and `outbox_open_sends`, the `outbox_retired_due` index and five columns on
  `outbox_retired_attempts` (`credential_generation`, `device_id`, `shell`, `lookup_count` and `next_lookup_at`).
- If you construct `ResolvedDisplayDefaults` yourself, supply a `models` map. Use `new Map()` for no labels.
  The extension input `displayDefaults.models` is optional.
- Update exhaustive error handlers for the extension outbox code `maintenance` and the three auto-resume
  reasons listed below. Handle `conversation-switch-unfollowed` as HTTP 409. Read only public session
  fields from title updates and single-user resume responses.
- Review automation that sends Codex replies starting with `!`. On a capable session, an authorized
  sender can now run a command outside the sandbox.

### Sign-in and sessions

- When signing in with an access token, you can choose **Remember this browser for 30 days**.
  You can sign the browser out from the device list (#1555).
- Native apps keep saved credentials during a connection failure and retry on a timer, on reconnect
  or when the app returns to the foreground. A late check cannot undo a new pairing (#1582, #1589).
- The UI keeps sender identities from the session list (#1571). Closing **New session** clears the
  last creation error (#1579).
- `ProviderUsage` accepts an optional `paused: true`, from the usage reader or `decorateUsage`
  (issue #1598). A paused account sorts last within its provider and shows a "Paused" label on the
  Usage page. Accounts with an unusable reason code also sort last; temporary read failures keep
  their place.
- `displayDefaults` can name a session's model by exact model id with `models`, a record of
  `{ label, detail? }`. The badge, the activity details and the context usage detail show the
  label, and the popover and activity details also show `detail`. The session data and the model
  switch keep the real id. See [package boundary](package-boundary.md#display-defaults).
- A session shows when its provider is in another conversation than the one it is bound to
  (issue #1528). `projectPublicAgentSession` keeps the validated daemon fields `conversation_switch`
  and `conversation_not_opened`. With several principals, the session list names the session that
  holds the conversation only to a reader of that session. Answers about one session never name it.
  An account switch that the daemon refuses with `conversation-switch-unfollowed` now answers 409
  with the reason and the ways out, not 500. A queued Claude account keeps
  `next.blocking_reason: "conversation_switch_unfollowed"`. The answers to a title update and to a
  single-user resume now carry the public session projection, not the raw daemon record.
  See [the user guide](user-guide.md#when-the-provider-is-in-another-conversation).
- The auto-resume badge shows how many retries a session has used when the model is at capacity
  and when automatic retries are used up (issue #1583). `AutoResumeStatus` keeps the optional
  `attempts` and `failure_class` fields. It accepts three more `failure_reason` values,
  `capacity_retry_exhausted`, `control_unavailable` and `account_changed`.

### Replies and history

- A sent image stays in view as it loads when you are following the conversation. The UI applies its
  dimensions during the load event so the next scroll uses the final height (#1575, #1590).
- History previews hide notice headers even when the notice appears outside a paste block (#1554).
- The edge checks for late receipts for newly retired replies without sending the replies again (#1568).
- If a session is deleted outside Salon, the UI now shows a notice for each reply from this device that was
  not confirmed (issue #1526). It says **Not delivered** or that the reply may have arrived, and offers
  **Copy** and **Dismiss**. See [replies of a removed session](reply-delivery.md#replies-of-a-removed-session).
- A `!` reply runs as a shell command in a Codex session that lists `codex_shell_v1` (issue #991).
  Codex runs it outside its sandbox with full access, and the composer says so before you send it.
  Only root or the session's exact owner can run one. The session projection now includes this capability.
  See [Codex shell replies](reply-delivery.md#codex-shell-replies).
- `ctx.outbox.admit` accepts an optional `telegramMessageId` (issue #1529). The daemon can then record
  which Telegram message a prompt came from. The edge sends the ID only to a daemon that advertises
  `telegram_message_id`. A replay with a different, missing or added ID returns `409 input-id-conflict`.
  See [Extension outbox](package-boundary.md#extension-outbox).
- History messages keep `audio` descriptors, and the edge serves the files from
  `GET /api/history/sessions/:machine/:id/audio/:audio` (issues #1178 and #1345). Audio on a user
  message is open to anyone who can read the history. Only root and the session's owner see and fetch
  audio on an assistant message. `./conversation-audio` is a new export of the shared package. The daemon
  must support audio, and the UI has no player yet. See
  [conversation audio](../packages/edge/README.md#conversation-audio).
- Refused history image reads now send `cache-control: private, no-store`, as successful ones do.

### Edge operations and board records

- `agent-console-outbox-lifecycle --counts` reports reply counts by session incarnation and state,
  including how many block removal. It opens the database read-only and omits reply text (#1567).
- The edge logs one `speech-transcription` line per transcription request with the provider, HTTP status,
  error code, upload size and latency. It omits audio and transcript text (#1556).
- Board records omit a sign-in incident if its session ID differs from the board session's ID (#1572).
- An operator can pause new replies while an edge is replaced, with the new command `agent-console-outbox-pause`.
  A paused edge answers 503 with `outbox-maintenance`, and an extension gets the new `EdgeOutboxError` code
  `maintenance`. Queued replies stay queued, and the pause ends by itself after at most 15 minutes. See
  [Reply maintenance pause](reply-maintenance-pause.md).
- Session board records keep the latest metadata-only `pane_response` event (issue #1560):
  `event`, `operation`, `session_id`, `session_incarnation`, `started_at`, `observed_at` and
  `bound_seconds`. The event stays after the unresponsive status clears. Pane content and private
  digests stay out. `BoardPaneResponse` is a new export of `./board-record`.

## SDK 0.1.176

An unknown or waiting reply can be recovered from the conversation, a session shows and
chooses its mode, and a main token change ends earlier sign-ins for good.

Before you upgrade:

- An extension that implements `checkSessionAccount` must handle `account: null`, which means the
  machine's default account. Otherwise it can refuse every create without an account.
- Back up the edge's databases first. The edge adds columns, tables and an index at startup.
- Back up the new `.key` file next to the state database together with that database. Do not change a
  main token in the same step as the upgrade.
- Update the type of the ref you pass as `refreshRef`, and rename a `copyFormats` entry with the ID
  `attach-local`.
- `import-owner --cleanup-deleted` only reports by default. Update scripts that call it.

All changes:

- The hover preview of a collapsed mailbox row stays inside a short conversation pane (issue #1539).
  If it fits neither below nor above the row, its body is cut and its header line stays visible.
- Tooltips in the image viewer now appear above its backdrop (issue #1535). The macOS image menu closes
  when keyboard focus leaves it, so it no longer stays open behind the viewer.
- **Reconnect** on the Shell page now says "Shell is unreachable. Check the network connection." after
  3 seconds without a result (issue #1523). It no longer needs the browser to report that it is offline.
  The message goes away when the terminal opens again. Any Shell request without a response shows the same text.
- A GitLab work reference on a session card or in a session title now opens its issue on the GitLab
  host of the session's repository (issue #1518). If the reference names another repository or the
  lookup fails, the UI opens nothing and shows "Repository link unavailable".
- The edge waits up to 25 seconds, not 10, for a session delete, archive or maintenance delete
  (issue #1501). If a delete or archive still times out, the UI says that the outcome is unknown and
  reads the session list again. It does not send the request again.
- A Codex reply that starts with `!` is no longer sent as a prompt (issue #991). The composer keeps the
  draft, and the edge refuses a queued one as `outbox-shell-unavailable`. The direct routes `prompt` and
  `prompt/v2` refuse it with 409 and the same code. They answer 503 to any `!` prompt if the session list
  cannot be read or does not show the session and its provider. See
  [Codex shell replies](reply-delivery.md#codex-shell-replies).
- The edge accepts `retry_refused` without `resend_of` when the stored receipt proves the refusal
  (issue #1488). Clients on v0.1.173 or earlier send this form. The reply keeps its intent and gets
  a new request ID. After a 409 on **Resend** or **Discard**, the UI reads the outbox again and
  shows the current state or the reason. See [check and resend](reply-delivery.md#check-and-resend).
- A reply sent while Claude compacts now waits for up to 30 minutes, not 170 seconds (issue #1489).
  Neither it nor the replies queued behind it hit the 5-minute limit while the host still reports the
  compaction. An attempt that the host holds no longer delays replies to other sessions. See
  [stale limits](reply-delivery.md#stale-limits).
- A reply that waits while Claude compacts can be cancelled or edited at any time after the first refusal
  (issue #1494). If an attempt is open, the edge accepts `cancel`, answers with the item still `sending` and sets the
  new optional field `cancel_requested` on `SharedOutboxItem`. A refusal then cancels the reply. An accepted reply
  keeps the field. See [cancel while Claude compacts](reply-delivery.md#cancel-while-claude-compacts).
- `checkSessionAccount` now covers every account a session starts on (issue #1339).
  `SessionAccountRequest.account` is `string | null`, and `null` means the machine's default
  account. An extension that implements the hook must handle `null`. An implementation typed
  `account: string` can still compile, so check it before you update.
  Core also asks for a create without an account, a provider-history import, a resume of a stored
  session and a relayed resume. See [session account check](package-boundary.md#session-account-check).
- A Claude account that the host's broker rejects at create now answers 422 with
  `claude-account-broker-rejected` and the cause, not a generic 500 (issue #1339).
- Session board records keep three optional daemon fields (issue #1476):
  `turn_state.last_turn.provider_failure_kind`, `auth_incident` and `auth_detection_health`. The
  incident has only its identity, runtime, source, status and recovery state. Account names, provider
  session ids and message ids stay out. `BoardAuthIncident` is a new export of `./board-record`.
- `projectPublicAgentSession` keeps `session_mode`, `session_controls` and `terminal: "none"`
  (issue #1370). A session with `terminal: "none"` has no Terminal view in the UI, whichever agent
  it runs. `SESSION_MODES`, `isSessionMode`, `SessionMode` and `SessionControls` are new exports.
- The coordination relay accepts `agent-session.remote-transfer.v1`, which moves unread mail from
  a stopped session to a live session of the same owner (issue #1462). Ordinary messages from a
  stopped session are still refused. The destination daemon must also accept the schema. See
  [transfer mail from a stopped session](coordination-resume.md#transfer-mail-from-a-stopped-session).
- Session creates accept an optional `session_mode` and pass it to the host unchanged: in the
  browser, for owned and attested relay creates, and for service creates (issue #1370). The response
  names the mode that the host reported. A `session-mode-unsupported` refusal keeps
  `error.details.reason_code`. See [service creates](service-console-starts.md#create).
- The **New** session dialog offers **Runs as** when the host reports `session_modes` (issue #1370).
  Machine capabilities and launch profiles carry `session_modes`, and
  `normalizeSessionModeChoice` is a new export. The dialog reads the session list again each time it
  opens. See [choosing how a session runs](user-guide.md#choose-how-the-session-runs).
- `import-owner --cleanup-deleted` only reports by default (issue #1460). To remove grants, save a
  plan with `--plan-file` and apply it with `--apply`. `--check` is no longer accepted in this mode.
  The machine's session board must be enabled. `cleanupDeletedOwnership` takes `planFile` and
  `apply` instead of `checkOnly`, and its result adds `skipped`. `AccessStore` replaces
  `sessionGrantsForPrincipal` with `sessionGrantVersions`. See
  [cleaning up deleted session grants](operator-runbooks.md#clean-up-deleted-session-grants).
- Resume follows the same session-grant rule as the session list: a provider conversation that
  another principal's session grant names and no owner records is refused by the web create and
  the coordination relay checks with their existing ownership refusals; the registered owner and
  the grant holder are unaffected (issue #1454). The web create also refuses a provider resume id
  that is not canonical: surrounding whitespace or control characters in the id are refused
  before the ownership checks, because the daemon normalizes the id after them. See
  [resume checks](coordination-resume.md#read-only-check).
- The session list records an owner for a conversation only when no other principal's session
  grant names it. While no owner is recorded, such a session can leave the list after a runtime
  replacement. See [recording a missing owner](operator-runbooks.md#record-a-missing-conversation-owner).
- A `provider_continuity` chain now advances an ownership grant only when the snapshot's
  `provider_resume` names both the chain's provider and its last conversation. See
  [continuity evidence](coordination-resume.md#continuity-evidence).
- An ownership grant keeps its earlier values when a continuity chain would move it to a
  conversation that another principal owns or has a session grant for. See
  [automatic advance](coordination-resume.md#automatic-advance).
- The `submissionScope` hook also receives `mappedPrincipalId` and `accessMode`, so an
  extension can match its own claims in single-user mode (issue #925). See
  [scoped conversation submissions](package-boundary.md#scoped-conversation-submissions).
- When a reader with a `--history` grant searches for anything other than a granted
  provider session ID, the 400 from `GET /api/history/sessions` now has the
  `error.code` `history-search-not-granted`. The status and message do not change
  (issue #1319). See [history access](package-boundary.md#history-access).
- `GET /api/resources/events` closes when the reader loses access to a followed
  conversation. Before, the stream stayed open and could send `unavailable` events
  (issue #998).
- A main token change now ends the principal's earlier sign-ins for good (issue #1392).
  At the next edge start, its devices show as revoked, and its browser sign-ins and
  pending pairings are deleted. They do not come back if the earlier token is
  configured again.
- The edge keeps a new private file next to the state database, named after it with
  `.key` added. Back up and restore both files together. If the key file is missing,
  the next start ends all sign-ins once. If it is damaged or cannot be read, the edge
  does not start. The first start after the upgrade only records the current token, so
  change a main token after the upgrade, not together with it.
  See [main token change](device-sign-in.md#main-token-change).
- When a relay request moves an ownership grant to a new conversation, the edge now
  also records that the owner owns that conversation. Before, a later
  `import-owner --repair-session` was refused if the owner had not listed sessions
  in between (issue #1311).
- An empty string from an `AccountIdentitiesProvider` lookup now means no identity, the
  same as `null`. Before, it hid the account label that a Usage card shows when the host
  supplies no identity (issue #1241).
- A `globalRead` principal's session and history lists no longer update ownership
  records on machines outside its `machines`. Its own sessions there now carry
  `read_only: true`; the edge already refused writes to them (issue #974). See
  [read-only global view](package-boundary.md#read-only-global-view).
- The function that `SessionConversationPane` stores in `refreshRef` now returns a
  promise (issue #1425). It resolves when the re-read ends, including when the read
  fails, or when the pane unmounts or changes session. It never rejects. The prop type
  is now `MutableRefObject<(() => Promise<void>) | null>`, so update the type of the
  ref you pass.
- The edge adds an index to the access database at startup, so the board's visibility
  check no longer slows down as confirmed service starts grow. An older edge can still
  open the database (issue #1421).
- The session copy menu offers both attach commands when a session has an SSH and a
  local one. Its new entry reserves the copy format ID `attach-local`. If an extension
  already registers a `copyFormats` entry with that ID, `createUiExtensionRegistry` now
  throws `duplicate copy format "attach-local"`, so rename the ID before you upgrade
  (issue #1418).
- When a Claude Code turn fails because its model is no longer served, the conversation
  offers **Switch model** beside **Continue** (issue #959). It sends `/model <name>` to the
  session. The Dashboard also suggests model names; a conversation pane on its own takes a
  typed name. See
  [switch an unavailable model](user-guide.md#switch-an-unavailable-model).
- An extension route can call `ctx.outbox.pendingFor(target)` to count a session's
  `queued`, `sending` and `unknown` replies before a lifecycle action (issue #923). Code
  that builds its own `EdgeOutbox`, such as a test double, must add the method. See
  [check for pending replies](package-boundary.md#check-for-pending-replies).
- `PATCH /api/sessions/:machine/:id/outbox/:intent` accepts `resend_unconfirmed`, and
  `@agent-console/shared/shared-outbox` exports `UnconfirmedResendAction` and
  `normalizeUnconfirmedResendAction` (issue #1452). It resends an unknown reply only after an
  inconclusive settle and an explicit confirmation. See [check and resend](reply-delivery.md#check-and-resend).
- `@agent-console/ui/api` adds `cancelQueuedSharedOutbox`, and the conversation shows **Cancel**
  and **Edit** on a reply that the edge has not claimed (issue #1458). See
  [cancel and edit](reply-delivery.md#cancel-and-edit-in-the-conversation).

## SDK 0.1.175

A session create passes only known options to the agent.

- `agent_args` on a browser create, a relay create or a relay resume check accepts only the
  options listed for that agent. Anything else is refused before the edge calls a daemon.
- Codex configuration overrides are accepted by key.
- Accepted options are forwarded unchanged. A launch profile still drops `agent_args`.
- This release is SDK 0.1.174 with only this change. Other changes merged after
  0.1.174 are not included.

## SDK 0.1.174

A conversation can check an uncertain reply and resend a refused one, sessions
without a terminal open as conversations, and shell replies work in Antigravity.

Before you upgrade:

- The edge migrates the board database from schema version 3 to 4 at startup.
  Back it up first. An older edge does not open the new file and runs without the
  board. To go back, stop the edge, move the file named by `AGENT_CONSOLE_BOARD_DB`
  and its `-wal` and `-shm` files away, then start the older edge.
- `UiExtension.displayDefaults` replaces `workspaceLabels`, `machineOrderDefaults`
  and `machineColorDefaults`. There are no aliases.
- Update the edge and its clients together. An older client cannot resend a reply
  that the daemon refused.

Replies:

- **Check** asks the daemon about the original attempt and never sends the text
  again. It needs a daemon with the settle route.
- **Resend** is offered only after a proven refusal. **Mark as sent** is removed.
- `!` replies run in an Antigravity session that lists `agy_shell_v1`. Only root or
  the session's exact owner can run one.
- A later shell output no longer shows under an older command.

Conversations and sessions:

- A session without a terminal view always opens as a conversation. A read-only
  viewer sees why it failed to start or cannot be resumed.
- A long message that contains an emoji no longer disappears.
- A new session waits when a history scan limit hides its transcript, instead of
  showing an error at once.
- An Antigravity tool call no longer shows an extra text bubble, and its usage card
  shows no plan badge without a plan.
- The session activity panel shows the parent, the opener and the badge source.
- The mailbox preview stays inside the conversation pane, and the remaining
  controls use the themed tooltip.

Extensions:

- `sessionAttention` can report reasons and coverage gaps for Needs attention.
- `displayDefaults` can supply workspace names, host order and host colors after
  sign-in. See [package boundary](package-boundary.md#display-defaults).

Edge:

- `GET /api/board` says why a machine cannot be read. See
  [the operator runbook](operator-runbooks.md#find-out-why-a-machine-is-unavailable).
- `POST /api/coordination/wake-status/v1` tells a sender on another host whether its
  message woke the recipient.
- A capacity refusal keeps `unknown_sessions`.
- A history reader no longer sees the directory of an upload path that the daemon cut.
- Bytes sent together with an attach request reach the daemon only after it accepts.

## SDK 0.1.173

The edge ends the connection when a daemon refuses an attach.

- Before, the connection stayed open to the daemon, and later requests on it could
  reach that daemon instead of the edge.
- The client still gets the daemon's status. An accepted attach works as before.
- This release is SDK 0.1.172 with only this fix. Other changes merged after
  0.1.172 are not included.

## SDK 0.1.172

An old device host list can no longer disable every host for an account, and an
owner keeps a session after many clears.

- Settings no longer imports a host list saved by an older version on the device,
  and sign-in removes that list (issue #1307).
- `PUT /api/machine-preferences/:machine` answers 400 to `initialize_only: true`
  with `enabled: false`. Setting a host to enabled this way and normal changes
  work as before. Stored preferences do not change, so an account whose hosts are
  already disabled enables them in Settings.
- When every permitted host is disabled, the session list says so and links to
  Settings, Account hosts.
- The edge creates its state database with mode 0600. At startup it removes group
  and other access from an existing database and its `-wal` and `-shm` files. A
  process that runs as another user can no longer read them.
- An ownership grant now follows each clear when the owner's session list or a
  relay request reads the session (issue #1303). Before, a restart after more
  than 16 clears refused the owner. More than 16 clears without such a read still
  need `import-owner --repair-session`. If that is refused because the earlier
  conversation is not owned by the principal, use `--claim-session`.
- A read grant with `--history` follows the session to its new conversation after
  a clear. When a newer session continues a conversation and then leaves it, the
  edge turns `--history` off for the older session. The owner runs
  `grant --history` again to restore that text.

## SDK 0.1.171

A browser can stay signed in for 30 days after token sign-in, and uploaded files
show as chips in more messages.

- `login(token, { rememberBrowser: true })` from `@agent-console/ui/api` signs
  the browser in as a revocable device for 30 days. The deadline is fixed, and
  activity does not extend it. Without the option, sign-in still lasts 12 hours.
  The built-in login page does not use the option (issue #1301).
- Only a configured main token can remember a browser. Signing out, revoking the
  device or rotating the main token ends its access. Each remembered sign-in adds
  an entry to the device list. If a browser loses its cookie without signing out,
  the old entry stays valid until it is revoked or expires.
- An uploaded file now shows as a chip when an unpaired apostrophe comes earlier
  in the message. Before, the message showed the raw file path (issue #1295).

## SDK 0.1.170

New Antigravity sessions receive their first prompt, and a read grant can cover
the conversation text.

- A new Antigravity session now receives its first prompt, whether entered when
  it was created or in the composer. Before, the prompt stayed queued
  (issue #1280).
- A prompt that has already waited more than 5 minutes when the edge restarts for
  the upgrade is refused as expired. Use **Retry** to send it. If several
  prompts wait in one session, retry the oldest first.
- `agent-console-test-credential grant --history` lets a managed reader list,
  read and follow the user and assistant text of one granted session. It is off
  by default, and existing grants stay without history. Text that a provider
  added without a tag or a known heading stays visible to that reader, so treat
  the option as sharing the whole conversation (pull #1294).
- At startup the edge adds a `history` column to its `read_grant` table. After
  that, the `grants` command of an older `agent-console-test-credential` fails
  on the same database, so update that tool together with the edge.

## SDK 0.1.169

The terminal key bar starts with Voice, Upload and Provider commands.

- The `/` (Provider commands) button moves from first place to directly after
  Upload. Its label, states and command row are unchanged. A shell session has
  no Upload button and keeps the same relative order (pull #1290).

## SDK 0.1.168

Replies to Antigravity sessions go through the shared outbox.

- The edge holds a reply until the session is idle or waiting, then sends it
  with a request key. A busy refusal returns the reply to the queue
  (pull #1285).
- Typed replies, dictation and the first prompt after creation use the shared
  outbox for Antigravity. Attachments and a leading `!` are rejected before a
  reply is queued (pull #1286).
- Breaking for consumers: `GUARDED_REPLY_PROVIDERS`, `GuardedReplyProvider` and
  `isGuardedReplyProvider` are removed from `@agent-console/shared/api`.
  `submitGuardedSessionPrompt` and the `require_idle` prompt field are removed
  from `@agent-console/ui/api` (pull #1286).
- `OUTBOX_PROVIDERS` and `OutboxProvider` in `@agent-console/shared/api` now
  include `agy` (pull #1285).

## SDK 0.1.167

The top bar usage strip can be shorter and keeps the weekly window when narrow.

- A new "Show 5-hour usage" setting leaves the 5-hour window out of the top bar
  usage strip. It is on by default, and an account without a weekly window still
  shows its 5-hour window (pull #1282).
- Narrow top bars that keep one window per account now keep the weekly window.
  The desktop bar does this before Usage moves into the More menu (pull #1282).

## SDK 0.1.166

Session ownership recovery and session metadata display are more robust.

- The owner list and the relay recover ownership across a clear followed by
  consecutive resumes, so a session with a stale grant becomes visible again
  (pull #1270).
- Tool rows omit serialized null inputs, and model badges omit the reasoning
  effort suffix when the model reports no effort (pull #1273).

## SDK 0.1.165

Console can now start agy sessions through the relay.

- The relay preserves the supported launch environment settings and returns
  the model confirmed by the daemon (pull #1266).
- Shell detects a silent connection loss and closes the socket after one
  missed reply (pull #1263).
- Root users can claim an unowned session from its session menu (pull #1264).

## SDK 0.1.164

You can now quote an assistant answer in a reply draft.

- Select **Quote** on an assistant answer to append it as a Markdown blockquote
  after any text you have typed. Long answers keep the beginning and end with
  an omission count in between. You can hide or reorder **Quote** in Settings
  (pull #1251, Refs #1248).

## SDK 0.1.163

Changes in SDK 0.1.163 keep the Mailbox hover preview under the pointer in a
narrow pane.

- The preview caps to a fraction of the row, so a narrow row keeps room to
  shift. A preview wide enough that neither side of the pointer fits is
  centered on the pointer and clamped inside the row instead of pinning to the
  row's left edge. Wide-row placement, keyboard focus and touch behavior are
  unchanged (pull #1257).

## SDK 0.1.162

An authorized service can start a session with a parent and a role. Session
info shows the visible parent, a distinct opener and the source of the badge.
An explicit role takes precedence over depth (pull #1253).

- When upgrading, remove the `legacyCoordinatorRepositories` extension option.
  Ownership grants no longer store tree depth (pull #1253).
- The board, session list and history derive coordinator depth from the
  current parent chain. Moving a session also moves its workers in the UI
  tree (pull #1252).
- A regression test checks that the service board identifies roots by the
  original opener even after the parent changes (pull #1247).
- The Shell page shows the target session name while the shell is running
  (pull #1250).
- Read-aloud retries use longer, randomized waits when the speech provider
  is busy. They honor `Retry-After` within a 30-second budget per chunk.
  Stop cancels a pending retry (pull #1243).

## SDK 0.1.161

Changes in SDK 0.1.161 read the session lineage v2 shape: an immutable opener and
one mutable parent. The daemon must run agent-session v1.47.11 first.

- Shared, edge and UI read `opener`, `parent` and `parent_revision`. The board
  extension is `lineage.v2`; the tree, `orphaned`, `subtree` counts and the
  `root` filter follow `parent` by session id and creation time (pull #1242).
- A lineage without the v2 shape is unknown: the entry is kept without a parent
  and never takes one from older fields (pull #1242).
- A console create sends the v2 lineage body, and pending-session recovery
  matches the opener (pull #1242).
- Breaking for consumers: `SessionLineageAdoption` and
  `normalizeSessionLineageAdoption` are removed from the shared lineage export,
  and `SessionLineage` drops `root` and `depth` for `opener` and
  `parent_revision`.
- The board store migration is forward-only; an edge from 0.1.160 refuses the
  newer store file (pull #1242).

## SDK 0.1.160

Changes in SDK 0.1.160 run the session account check on an account switch and
on a cross-machine resume move, as it already runs on create.

- A switch of a running session asks `checkSessionAccount` with the session's
  own provider and refuses before the daemon is called. When an extension
  implements the hook and the session cannot be read, the switch is refused
  (pull #1237).
- A cross-machine resume move asks the hook after the stored-receipt lookup and
  before the first start, so an exact retry still returns its stored outcome. A
  refusal answers `409 resume-account-mismatch` and creates nothing (pull #1237).

## SDK 0.1.159

Changes in SDK 0.1.159 let an edge distribution refuse a session account at
create and let a host reveal an account identity on Usage cards.

- An edge extension may implement `checkSessionAccount`. A create that selects
  a provider account is refused with `409 account-refused` and the extension's
  reason before any daemon call, and a throwing check refuses without exposing
  its text (pull #1231). The reason is capped at 200 characters. Longer text is
  cut to its first 200 characters, with no mark that it was cut.
- The new `@agent-console/ui/account-identities` export lets a host supply the
  identity a Usage card reveals when the account name is opened (pull #1233).

## SDK 0.1.158

Changes in SDK 0.1.158 explain a host session limit when a new session is refused.

- The edge returns a specific "Host session limit reached." message for a
  `session-capacity-exceeded` create refusal instead of the generic failure
  text (pull #1228).
- The New session dialog says the host is at its session limit, shows
  "N of M sessions running" when the capacity proof is valid, says nothing was
  created, and tells the user to close a session and try again (pull #1228).

## SDK 0.1.157

Changes in SDK 0.1.157 adjust the message-button default and add reusable UI
helpers.

- Message buttons now default to on-demand. A saved `ac.messageButtons` value
  with no `mode` field, from SDK 0.1.151 and earlier, now reads as on-demand
  (pull #1223).
- The UI package exports the `MoreIcon` and `MessageButtonsSettings` helpers
  for consumers that build their own message-button UI (pull #1223).

## SDK 0.1.156

Changes in SDK 0.1.156 make it easier to filter the Usage panel by harness.

- Each harness now has a tab with its count. The All tab has its own icon and
  shows the combined count (pull #1218, issue #1217).

## SDK 0.1.155

Changes in SDK 0.1.155 affect managed tester access and the edge request-body limit.

- Edge owners can grant a managed tester read access to one session. The reader can
  list its live incarnation and use session GET routes while the same owner holds it.
  The grant adds no history, write, control or terminal access (pull #1214). See
  [per-session read grants](package-boundary.md#per-session-read-grants).
- The session create routes, including the attested-create read path and service
  create, and the resume check refuse an oversize create body with HTTP 413, code
  `request-too-large`, and a message naming the 65536-byte limit. A malformed body
  still returns `invalid-request` (pull #1212).
- Test-only change: the auto-layout overview test waits on rendered page state
  instead of a fixed microtask flush, so it no longer fails intermittently under
  load (pull #1211).

## SDK 0.1.154

Changes in SDK 0.1.154 affect Antigravity usage accounts in the workspace UI.

- The Usage cards and the header show saved Antigravity profile names. The current profile
  keeps a Default badge until the distribution supplies a selected default. Unmatched logins
  keep their usage data without a name, badge or switch control (pull #1207).
- Switching the Antigravity account needs a reachable defaults controller that lists the
  profile nickname and performs the switch. The controller is optional: a distribution that
  supplies only Codex and Claude defaults keeps working, and the header and cards show the
  current profile with no switch controls (pull #1207).

## SDK 0.1.153

Changes in SDK 0.1.153 affect Read aloud in the workspace UI.

- In Show on demand mode, a Read aloud error that arrives after you hide the message buttons
  stays visible until you dismiss it. Keyboard focus stops only on assistant bubbles that can
  show a button (pull #1196).
- If speech provider discovery fails temporarily, the UI retries with increasing delays.
  The client debug log records whether discovery recovered, ran out of retries or found no
  provider that supports speech synthesis (pull #1200).

## SDK 0.1.152

No daemon update or database migration is required. The edge package changes how it logs speech
synthesis; the other changes affect the workspace UI and docs. This release carries these changes
since v0.1.151.

- Read aloud speaks a reply as plain text in sentence-sized chunks. The first chunk is short so
  audio starts early, the next chunk is fetched while one plays, and a busy answer is retried
  with a short backoff. Synthesized audio is cached on the device for 24 hours, so a fully played
  reply replays with no request. The edge logs one line per synthesis request without the text or
  audio (pull #1186).
- Settings → Message buttons has a Display setting, Always show (default) or Show on demand.
  On demand reveals the button row for one assistant message at a time by right-click, tap or
  Enter on the bubble. Stopping Read aloud no longer leaves an unhandled prefetch error
  (pull #1193).
- Settings editors for Session rows, Top bar usage and Message buttons stack their items on
  narrow screens, so nothing is clipped or scrolls sideways (pull #1191).
- Every conversation row time, including the mailbox row, uses one font size (pull #1189).
- The vite dev dependency moves to 8.1.7 (pull #1185).
- The protocol documents are split, with a docs index and a user guide (pull #1180).

## SDK 0.1.151

No daemon update or database migration is required. This release carries three UI changes
since v0.1.150.

- Assistant messages have a button row at the bottom right of the bubble with Copy (Markdown
  source) and Copy as plain text; Read aloud moves into the row and is hidden by default. A
  Settings "Message buttons" editor controls which buttons show and their order (pull #1172).
- Settings session-row editor checkboxes keep the checkbox and label inline inside the
  modal (pull #1174).
- The Usage card, header item and header accessible name no longer show the internal `active`
  placeholder as an Antigravity account name (pull #1171).

## SDK 0.1.150

No daemon update or database migration is required. This release carries one UI change
since v0.1.149.

- The Usage page has a single-select harness filter (All, Claude, Codex, Antigravity) at the
  top that limits the cards shown; the selection is remembered on the device (pull #1166).

## SDK 0.1.149

No daemon update or database migration is required. This release carries two UI changes
since v0.1.148.

- Fenced code blocks in conversation messages show a Copy button that copies the block text
  verbatim, and long lines wrap inside the bubble on phone-tier layouts (pull #1155).
- Settings editor rows for Session and Top bar usage columns keep the checkbox and label inline
  with padding, and usage columns show the shared harness mark (pull #1158).

## SDK 0.1.148

No daemon update or database migration is required. This release carries two changes
since v0.1.147.

- The full Usage card and the compact header item render the 5h window before weekly for every
  provider, then any other window in the reported order (pull #1152).
- The edge accepts a revocable send-only managed principal (a `sender-` ID with `sendOnly: true`).
  It can upload attachments, queue messages, read their status and transcribe speech only on
  sessions the owner explicitly granted; every other route returns 403. The owner credential tool
  gains `grant`, `ungrant` and `grants` actions, and grants live in the access database without
  moving session ownership (pull #1148).

## SDK 0.1.147

No daemon update or database migration is required. This release carries the single change
since v0.1.146.

- The service board no longer counts managed principals as excluded board owners. A managed
  credential principal has no configured token and owns no sessions, so adding one to an
  otherwise complete grant configuration no longer makes the completeness report fail; an
  ordinary principal missing from the grant still counts (pull #1145).

## SDK 0.1.146

- The collapsed session notice preview renders the body's first line as plain inline text.
  Leading list, blockquote, heading and task markers no longer shift the preview right or wrap
  it at half width. Inline formatting still renders and the expanded body keeps the full
  Markdown (pull #1118).
- A submitted composer message that history labels as a notice stays in a single user bubble.
  It no longer appears as both a notice and a separate Sent bubble, and the duplicate no longer
  returns after a reload (pull #1127).
- Settings → Session rows shows a live example strip under each label, rendered with the same
  status, agent, role, repository and title components as the page rail. Unchecked cards dim and
  leave their preview space blank; the title stays fixed last (pull #1128).
- The page menu sizes each session slot across all pages, so later slots no longer move between
  pages. A completed session shows the same acknowledgement check and elapsed colour in the menu
  and the rail (pull #1131).
- Settings → Top bar usage lets readers choose which harnesses appear and which get space first
  on a narrow screen. Clearing every checkbox removes the strip; the Usage page keeps its full
  list and unfamiliar harnesses are appended as checked (pull #1130).
- Assistant replies in live and saved conversations offer a Read aloud action with Stop. It stays
  hidden when no speech service advertises synthesis. Read-aloud needs a speech service
  configured on the edge host that offers synthesis; its URL and access token live in the edge
  speech-provider configuration (`AGENT_CONSOLE_SPEECH_PROVIDERS`), not in the browser. Only the
  answer text is sent, and replies over the advertised limit are refused before sending
  (pull #1134).
- The agy usage provider shows the Antigravity arch mark and the display name “Antigravity” in
  the Usage card, header, agent picker and Settings. Provider ids stay `agy` in option values,
  API and CLI (pull #1133).
- Settings opens on Display with Session rows first. Three sticky category buttons keep all
  destinations visible at phone and desktop widths; the last category is saved on this device
  and switching categories keeps unfinished edits in place (pull #1139).

## SDK 0.1.145

- In agy conversations, a reply starting with `!` stays in the draft. The composer explains
  why it cannot run the command. In Codex conversations, Salon shows the command and its output
  when the daemon identifies a user shell execution (pull #1115).
- The header and Usage page show usage for the active agy login. If agy is unavailable,
  signed out or unreadable, both show “Unknown” without a percentage. The Usage page explains
  why. This provider requires agent-session 1.47.4 or later on the edge host (pull #1101).
- The edge serves a directory's own `index.html` with or without a trailing slash. For example,
  both `/guide` and `/guide/` serve `guide/index.html` when it exists (pull #1116).
- In Settings, readers can hide or reorder status, agent, role and repository details on each
  device. The page rail and menu share the order. Only the rail shows the repository badge.
  The title always stays visible and last (pull #1117).

## SDK 0.1.144

No daemon update or database migration is required. The edge and shared packages keep a completed
turn's final reply visible, settle slash-command sends and surface the daemon's real quarantine
recovery; the other changes affect the workspace UI.

- The authentication quarantine notice offers the recovery the daemon can actually perform:
  "Restart with refreshed sign-in" when a same-account restart is deferred or failed, and
  "Waiting for credential sync" with the last publication time while credentials are not yet
  republished; recovery states are read from the session projection, so a daemon-side attempt
  shows and a recovery clears the notice without a click (pull #1096).
- Page-index session rows and the "+N" chip use the shared themed tooltip instead of the native
  `title`, matching the other controls in style, placement and delay (pull #1097).
- A slash-command reply (for example `/status`) settles on submit as the existing terminal
  `command_dispatched` state in the shared outbox instead of lingering as a "Delivery
  unconfirmed" bubble that transcript confirmation could never clear; queued, sending and
  submitted slash replies no longer echo into the conversation, while a refused or lost submit
  stays visible (pull #1102).
- The page picker menu lists session badges like the page rail, so sessions can be told apart at
  a glance; the repo badge stays rail-only so the menu chips remain compact (pull #1103).
- The inline title editor's Confirm and Cancel actions sit inside the input's border as a
  trailing cluster and carry the shared themed tooltips ("Save title (Enter)" / "Cancel (Esc)");
  Enter, Escape and blur behaviour is unchanged (pull #1105).
- The themed tooltip hook is exported as the public subpath `@agent-console/ui/tooltip`
  (`useTooltip`, `tooltipDescribes`, `TOOLTIP_SHOW_DELAY_MS`), so an installed consumer can
  attach tooltip triggers to non-interactive elements such as decorative badges (pull #1108).
- A completed turn is acknowledged when its session is the selected pane in the grid, as the
  focused slot already did; the acknowledged idle "Waiting" state is a hollow ring, and the page
  rail and picker menu gain a per-session check button that acknowledges one session without
  changing the page (pull #1109).
- The edge history page bound follows the daemon page contract (the requested limit plus up to
  99 rows when notice batches expand) and keeps the newest rows, so a completed turn's final
  reply is no longer dropped when a page expands past the former 100-row bound; a reconcile tick
  that lands during an in-flight read is queued instead of dropped, and the UI rereads history
  after a completed turn and attaches focus and visibility rereads whether or not the resource
  stream reads healthy (pull #1110).

## SDK 0.1.143

No daemon update or database migration is required. The edge reworks cross-owner access around
confirmed service starts; the other changes affect the workspace UI.

- Cross-owner access is anchored to confirmed service starts instead of succession-sensitive
  session selectors: owner, relay, service and target validate against admissions, the
  session-ID selector form is removed, and existing unconfirmed roots need a new service start
  after the coordinated edge and policy cutover (pull #884).
- The New session Agent picker lists the configured default harness first, and Settings gains a
  saved Default harness field (claude, agy, codex; default claude): agy is listed only on a
  machine whose daemon reports `capabilities.agy_create`, so the listing stays dormant until a
  daemon advertises the capability (pull #1088).
- The page rail decides the repo badge once for all of its rows instead of per row, so
  neighbouring rows never disagree because one title is longer, and a visible badge keeps a
  four-character minimum before it ellipsizes (pull #1090).

## SDK 0.1.142

No daemon update or database migration is required. All six changes affect the workspace UI.

- The provider icon in a session tile switches between the conversation and terminal views, the
  same action as the title menu, and the provider commands toggle moves beside Attach files in the
  composer and leads the terminal key bar (pull #1076).
- A read-only global reader no longer sees write affordances it does not have: the rename, close
  and voice shortcuts, the phone conversation-to-terminal toggle, Re-verify on an
  authentication-quarantined session, and bulk Repair over sessions the reader cannot write; each
  shows the shared read-only hint (pull #1083).
- A touch on a mailbox or system event row disclosure triangle expands and collapses the row: the
  triangle is a 24px touch target and the row flashes on press instead of scaling (pull #1082).
- The inline title editor shows Confirm and Cancel icon buttons; leaving the editor cancels the
  edit and restores the old title, while switching away from the app keeps the draft, and Escape
  cancels from the input or either button (pull #1080).
- Work reference numbers carried by session titles render as clickable issue links on desktop
  slots, overview cards and the mobile session list; ambiguous or unsafe references keep their
  plain chips (pull #1074).
- Session tile header controls and the conversation panel actions use a shared themed tooltip
  instead of a native title: it appears on mouse hover and keyboard focus, never for touch, and
  is portalled so it never clips or shifts the layout (pull #1079).

## SDK 0.1.141

No daemon update or database migration is required. The edge gains one root-only route;
the other changes affect the workspace UI or are off-by-default test switches.

- The model badge details use the same text size as the session activity rows in both themes (pull #1059).
- An off-by-default, one-shot test switch makes one delivered send take the refused-then-reconciled
  path. Normal users cannot reach it (pull #1064).
- A conversation row classified as a plain notice, such as the card shown after a clear, collapses to
  its first line with a Show more control. Copy still returns the full text (pull #1067).
- The page rail keeps repository badges whenever four characters fit, and the elapsed-time chip has a
  fixed width with compact values. Completed and waiting rows share the Waiting colour, and
  non-focused desktop cards show Refresh before Copy (pull #1068).
- The root session list marks sessions without an ownership row as unowned. A new root-only claim
  route starts the audited ownership repair for one session at its exact current incarnation.
  Other principals are unchanged (pull #1070).
- An off-by-default, test-only edge switch gives one principal a fixture host that always reports
  offline, so the host-offline notice can be exercised without touching a real host (pull #1065).

## SDK 0.1.140

All three changes affect the workspace UI. None require a daemon update or a database migration.

- Desktop tile menus offer only the other view when switching between Conversation and Terminal (pull #1052).
- Showing or hiding the page rail keeps session tiles mounted, preserving their state (pull #1053).
- The page rail and picker use less space and highlight the current page header.
  They shorten timers of an hour or more and keep the full duration in the tooltip.
  The rail hides repository labels that no longer fit (pull #1055).

## SDK 0.1.139

No database migration is required. None of these changes need daemon support;
every change is a workspace UI change.

- Page index rows show each session's harness and role badges and its repository
  label, tinted with the session's machine colour (pull #1032).
- The header priority browser fixtures pin the Liberation Sans proportional font
  before measuring, so the layout checks no longer depend on the host default
  font (pull #1035). Fixture only; no consumer-visible change.
- The offline host notice uses the free space beside the search bar in the header
  row instead of shrinking it, and its compact label drops the leading `!`
  (pull #1036).
- Overview refreshes keep the selected session tile visible by following it
  across pages (pull #1037).
- Page index groups separate their session rows and highlight the page header;
  the current page's header takes the accent colour (pull #1042).
- Completed sessions show a static check; only the working dot pulses, and
  observation polls no longer reset stopped and uncertain timers (pull #1043).
- The page picker lists each page's sessions as one line of compact chips, with
  a `+N` count when they do not all fit (pull #1044).
- The page rail and header picker show each listed session's live status icon and
  elapsed time, matching its session card (pull #1045).

## SDK 0.1.138

No database migration is required. Only Claude shell escapes depend on daemon support.
If your daemon does not emit `shell_command` history rows, upgrade it to one that
implements the nils-cli v1.47.0 history contract.

- Claude replies starting with `!` are confirmed when a matching command input
  arrives. The conversation groups the command with its output (pull #999).
- Service board records include `dispatched_by` and `launched_by` only when the
  service grant covers the referenced sessions (pull #1015).
- Desktop tiles can switch between conversation and terminal in place. The device
  remembers the choice for each session (pull #1022).
- In the page menu and rail, each page and its sessions form one left-aligned
  button that opens the page (pull #1021).
- Drag the edge of the desktop page rail to resize it (pull #1023). On macOS,
  Command-B toggles the rail in the overview without changing the saved setting
  (pull #1025).
- Scrollbars in conversations, terminals, the mobile session list, the page menu
  and the rail hide when idle and reappear on scroll or near the gutter (pull #1026).
- Click a search bar chip label to open the filter panel. Only the × button removes
  the filter (pull #1028).

## SDK 0.1.137

- Settings > Version re-reads the server version when it mounts, when the page
  becomes visible again and when the connection changes (pull #1009, closes
  #964). A failed or empty read shows Unavailable instead of the previous
  value, and a response from a superseded read, an unmounted view or an old
  connection is ignored. The copied text follows the displayed values.
- The page picker menu lists the sessions on each page, with the agent icon and
  a truncated title (pull #1011, refs #1010). Choosing a page or a session
  opens that page and closes the menu; the current page is marked with
  `aria-current`. A new **Show page rail** setting, off by default and saved on
  the device, shows the same list in a left rail at desktop widths. The rail is
  not shown on phone widths and adds no wrapper element when off.

## SDK 0.1.136

- The dashboard top bar keeps the pager's previous and next arrows at every
  width (pull #962, refs #957). At the narrowest stage they shrink to 28px. The
  filter field is sized to its content and grows with its chips up to the
  dropdown panel's width. `updateHeaderCompaction` also rejects a stage whose
  controls overlap.
- The auth status principal carries `globalRead: true` for a read-only global
  viewer, and each session row that viewer does not own carries
  `read_only: true` (pull #986, closes #983). Both fields are display only; the
  edge still decides every write by ownership, and root is never marked. For a
  marked session the UI hides or disables the reply composer, rename, terminal
  attach, kill, recover, auto-resume and account switching, and shows a
  Read-only hint. A refused write reads as a read-only refusal and is not
  retried.
- A conversation message that holds only Thinking rows keeps its timestamp on
  the same line, in the time gutter (pull #993, closes #992).
- When the daemon offers the per-conversation history change stream
  (`GET /history/sessions/{id}/events/v1`), the edge wakes a watched
  conversation on a change event and rereads the latest messages window
  instead of waiting for the 3 s poll (pull #995). Change-driven reads are
  capped at one per second per conversation. A 422 keeps polling; a 429
  or a lost stream falls back to polling with a backoff from 3 s to 60 s. While
  the stream is healthy, polling stretches to a 30 s reconcile. The client is
  unchanged.
- The shared outbox accepts a `retire_submitted` operation (pull #997, closes
  #994). It moves only a `submitted` row of the caller's own
  dispatch-authorized target to `cancelled`, fenced by revision and
  incarnation, and keeps the text, request ID and receipt. It sends nothing to
  the daemon. Other row states return 409.
- **Repair sessions** uses `retire_submitted` to clear replies this device
  shows as Sent whose delivery its transcript does not prove (pull #1000, refs
  #994). The change syncs to every device of the owner. A reply inside the
  10-minute proof window plus transcript clock skew is never cleared; the
  window counts from when the reply was sent, not when it was queued. A
  session whose transcript cannot be read far enough is left alone and
  reported as not checked.
- The hover preview of a collapsed mailbox row opens under the pointer and is
  clamped inside the row (pull #1003, fixes #1001). Keyboard focus keeps the
  left placement, and touch pointers are skipped.
- Settings > Account hosts no longer shows a host's latest audit receipt
  (pull #1005, closes #1002). `last_change` is still returned by the machine
  preference API.

## SDK 0.1.135

- A live conversation now rereads its latest page on the existing 30 s
  reconcile period while the conversation resource stream is healthy, and still
  rereads when a turn completes (pull #985, closes #984). An unhealthy stream
  keeps the 3 s fallback poll and the focus and visibility reads. History reads
  now run under a 15 s deadline, so a stalled read settles as a failure, clears
  `loading` and lets the next trigger read again. No new request type is added.

## SDK 0.1.134

- A running session whose turn phase is `unresponsive` now counts as Needs
  attention (pull #979, closes #975). `classifySessionStatus` returns
  `"attention"` for `runtimeStatus: "running"` with `turnPhase: "unresponsive"`
  instead of `"unknown"`, so header counts, the status filter and session cards
  agree. A stopped session with that phase stays Stopped. The shared turn
  normalizer now keeps `provider_failure_kind: "usage_exhausted"` on a failed
  `turn_state.last_turn`; consumers that switch on this field should handle the
  new value or treat it as an unnamed failure. Other kinds, and any kind on a
  turn that did not fail, are still dropped.
- Thinking rows of an assistant message start in the message content column,
  next to the agent badge, with or without tool calls (pull #980, closes #977).
- System rows (mailbox rows, session notices, compaction and runtime command
  rows) start at the bubble and tool-row column and leave the badge column
  empty (pull #981, closes #978).

## SDK 0.1.133

A non-root principal in `AGENT_CONSOLE_PRINCIPALS` may set the optional
`globalRead: true` flag for a read-only global view (pull #973, closes #971).
Session and machine lists, the activity and resource event streams, history,
usage and the board read the same way they do for root, and history for a
session the principal does not own uses the stripped view. Write, control and
terminal routes are unchanged and stay limited to the principal's own sessions
and machines. The root principal cannot configure the flag, and a non-boolean
value fails startup.

## SDK 0.1.132

Agy conversations use the normal conversation view (pull #956). History and
activity, including mailbox wake notices, load through the existing history
pages. Agy replies, dictation and initial prompts go straight to the fenced
`/prompt/v2` route with the current session incarnation and
`require_idle: true`; Codex and Claude replies still use the shared outbox.

An Agy reply draft is kept after a refusal or an uncertain delivery, and an old draft
cannot be sent to a replacement runtime. When the daemon marks input read-only,
terminal output, selection and copy remain, and the special keys, input and
attachment controls are hidden. The edge attachment route refuses an Agy
upload before it forwards any file bytes.

Settings → Conversation gains a **Thinking blocks** choice (pull #961).
**Expanded** opens every reasoning block, the default **Collapse long** folds a
block longer than 300 characters, and **Collapsed** folds every block. The
choice is stored on the device under `ac.thinkingBlocks`. A collapsed Thinking
row shows a one-line preview of the reasoning, truncated to the available
width, and each row still toggles on its own.

A collapsed mailbox row shows a themed preview on hover or keyboard focus in
place of the native browser tooltip (pull #965). The preview appears only for
hover-capable pointers and keyboard focus, not on touch or on an expanded row,
and the row's accessible label is unchanged.

Two layout fixes:

- On coarse pointers, a collapsed session notice row is one text line tall
  again, so consecutive collapsed notices no longer leave a blank line between
  them. The toggle keeps its full touch hit area (pull #969, closes #967).
- The Thinking row label uses the same font size as tool rows; expanded
  reasoning text keeps the message size (pull #970, closes #968).

## SDK 0.1.131

A reply whose delivery could not be confirmed now resolves in one press
(pull #953, closes #951). In `GET .../outbox-blockers` an unconfirmed attempt
appears in both `blockers` and `retirements` under one `id`, and a retirement
carries `intent_id` only for the sender's own attempt. One
`DELETE .../outbox-blockers/:id` now also works on a still-blocking attempt: it
continues the queue and removes the saved text in one transaction. The new
`PUT .../outbox-blockers/:id` records the reply as submitted and keeps it in
history, with the same guard as `DELETE`.

The UI shows one **Mark as sent**
action in place of **Continue queue** and **Retire attempt**, and sends the
`PUT` by itself when the transcript shows the sender's own reply. Nothing is
resent. Only the sender or the session owner can mark another sender's
attempt; a viewer who may only release it keeps **Continue queue**. The
30-second grace for a pending receipt and the two-minute automatic release are
unchanged.

Test-only change: two timing-dependent waits in the edge succession-stop tests
are now deterministic (pull #950, closes #887).

## SDK 0.1.130

Session retitling is removed (pull #944, closes #932). The `@agent-console/shared/session-retitle`
export and its helpers and types are gone, as are the edge retitle and
retitle-v3 proxy routes, the title-summary route and the
`AGENT_CONSOLE_TITLE_SUMMARIZER_*` configuration. Deployments that still set
those variables start normally and ignore them. The edge no longer reports the
`session_retitle_v2` and `session_retitle_v3` capability flags or the
`retitle_receipts` debug-bundle field, and the client ignores any retitle
capability a runtime still advertises. Manual rename through the title menu is
unchanged. Consumers that import the removed shared export or call the removed
routes must stop before upgrading.

The provider icon in the session header toggles a per-provider command bar in
both the terminal view and the conversation view (pull #936, refs #933). In the
terminal view a tap inserts the command without Enter; in the conversation view
it sends the command through the composer's reply path. The terminal
context-command guard is removed: Enter after `/clear`, `/new`, `/resume` and
similar commands reaches the provider unchanged, the `onNewSession` and
`onSendAnyway` terminal pane props are gone, and the slash-command overflow row
of the terminal key bar moves into the command bar. The auth-quarantine refusal
is unchanged.

The Usage page orders account cards within each provider by the weekly window's
reset time, soonest first (pull #946, refs #945). Provider grouping is
unchanged, and accounts without a known weekly reset sort last in payload order.

`import-owner --repair-session` can move one same-owner session grant to the
session's current incarnation and a changed provider conversation when no
continuity chain exists (pull #941, refs #939). The maintainer names the
conversation with `--expected-current-provider-session-id`; ownership of the
earlier conversation, an unchanged provider and the absence of another owner of
the new conversation are all required, and a refusal writes nothing. `--check`
reports the planned `change` without writing. The automatic repair path is
unchanged.

A "Context compacted" row without summary text renders as a plain notice with
no expand control (pull #948, refs #947). A row with summary text still expands
to its Markdown summary.

Dependency-only change: the UI test DOM dependency `happy-dom` moves to 21.0.4
and the lockfile floors `ws` at 8.23.1 (pull #943, closes #942). Neither ships
in the packed packages.

## SDK 0.1.129

This release advances a continuity-proven ownership grant on the relay
board read and the owner session list (pull #935, refs #931). After an
out-of-band conversation clear followed by an in-place runtime replacement,
the board read no longer answers `409 session-incarnation-conflict` and the
owner's session list no longer hides the session, as long as the machine
reports a valid `provider_continuity` chain from the granted incarnation.
Unproven continuity is still refused. The continuity value stays internal
to the edge and never appears in a response. The `session-incarnation-conflict`
text now names the automatic recovery.

Mailbox sender rows can show a compact session identity (pull #928,
refs #927): a session may carry an optional `identity` `{name, scope?}` on its
sender-label record. The row shows the name and widens to name plus scope,
then to an 8-character session id prefix, only when names collide. The full
role, title, session id and machine stay in the expanded metadata and the
accessible label. Malformed or blank identities fall back to the previous
rendering.

Test-only changes: a root-exclusion test for service board completeness
(pull #929, closes #913), and edge tests that spawn CLIs no longer inherit
ambient `AGENT_CONSOLE_*` configuration (pull #930, closes #920).

## SDK 0.1.128

This release keeps reasoning-summary text parts in conversation history
(pull #919, closes #914): the edge keeps assistant text parts and passes
the summary presentation through; the UI renders each summary part as a
collapsed "Thinking" row instead of a reply bubble; the shared normalizer
caps parts at 256 per message and 64 KiB in total, and the UI recovers a
truncated answer's tail from the message text.

The terminal context-command guard is narrowed (pull #924, refs #922): a
complete non-context command chosen from the slash menu (`/model`,
`/status`, `/effort`) is no longer refused, an uncertain draft can offer
"Send anyway" to release one Enter, and a known context command can offer
an optional New session action. The new `TerminalPane` prop `onNewSession`
is optional and gates the New session action. The Send anyway action is
part of the pane and is offered for an uncertain draft in every host;
`onSendAnyway` is an optional callback that reports the release. The
narrowed guard applies to every host.

## SDK 0.1.127

This release includes opt-in scoped conversation submissions (pull #916,
issue #915) plus service-board grant completeness reporting (pull #904).
The scoped submission contract is additive and opt-in; consumers without
the submission scope hook keep the existing generic pane and outbox
behavior.

## SDK 0.1.126

This release includes reply queue recovery (#910, closes #909).

Before upgrading from 0.1.120 or earlier, stop older edge writers and take a
SQLite-consistent backup including committed WAL data. Rollback requires restoring
that backup. When the new edge first opens a database without queue
acknowledgements, a forward migration records earlier unconfirmed attempts as
acknowledged with reason `pre-queue-upgrade`. They stay in history as
unconfirmed with their original recorded time and are never replayed. The edge
sends only eligible newer replies.

The edge automatically releases an unconfirmed attempt after two minutes, on
its next dispatch check, with reason `unconfirmed-delivery-timeout`. The
attempt is never resent. The sender or session owner can press **Mark as sent**
to release it sooner. One `DELETE` on the attempt's `outbox-blockers` entry
continues the queue and removes the saved text in one transaction. A blocker
and its retirement are one attempt and share one `id`.

When the transcript shows the sender's own reply, the UI sends one `PUT` to the
same entry instead. The edge records the reply as submitted and keeps it in
history. The retirement entry carries `intent_id` for the sender's own attempts
only. A viewer who may release but not retire another sender's attempt keeps
**Continue queue**.

A reply that expires while an earlier attempt still blocks the queue is refused
with `outbox-reply-blocked`. Use **Retry** to requeue the expired reply.

## SDK 0.1.125

Queued replies are sent immediately, including during a running turn, as before
0.1.121 (#907). The Claude daemon enforces the permission prompt hold; for
native Codex, the edge uses its latest session listing on a best-effort basis.
A reply that encounters a prompt within five minutes of admission or Retry can
wait up to 15 minutes while the edge remembers the prompt. Other replies that
cannot be sent within five minutes of admission or Retry are refused as stale.
After an upgrade, stale queued replies are refused; eligible replies still
within the age limit can be sent.

The idle-boundary wait, idle-round counter and no-boundary caps introduced in
0.1.123 and 0.1.124 are removed. The historical descriptions below describe
those earlier releases, not the current dispatch behavior.

This release adds no database migration beyond 0.1.123. Before the first
0.1.123 or later edge opens the database, take a SQLite-consistent backup
including committed WAL data. Rollback requires restoring that backup and
reconciling subsequent queue changes.

## SDK 0.1.124

When the server revision moves back, for example after a database restore, the
client recovers from the server snapshot. Queued or sending replies absent from
that snapshot remain visible as "Not on the server; it may have been sent" with
Discard; new replies show their server state. Unacknowledged replies shown as
"Uploading" are still uploaded again with their original ID, regardless of age (#894).

For gateable Claude and Codex sessions without an idle boundary, the edge sends one reply
ungated after five consecutive idle rounds, with at most one delivery per idle
period. Without a boundary, a reply is refused as stale after five minutes from
the later of admission or Retry and idle start, or after 15 minutes from admission
or Retry. The idle-round count and used idle period reset when the edge restarts.

Unconfirmed turn states are never sent and become stale at 15 minutes. A working
or permission-waiting session keeps the reply queued. A reply behind a
turn longer than 15 minutes is refused as stale once idle and needs Retry on this
path, until the daemon supplies idle boundaries again (#896; daemon follow-up
[nils-cli#4461](https://github.com/sympoies/nils-cli/issues/4461)).

This release adds no database migration beyond 0.1.123. Rollback to 0.1.120
still requires restoring the backup taken before 0.1.123 first opened the database.

## SDK 0.1.123

The edge database migrates forward to add outbox columns and indexes, including
`retried_at`, and an `outbox_gateable_sessions` table seeded from earlier attempts
(#886, #889). Stop older edge writers and take a SQLite-consistent backup including
committed WAL data before the new edge first opens the database. To roll back,
restore the backup and reconcile subsequent queue changes; never open a migrated
database with an older edge.

Review queued replies before enabling the new edge: it dispatches existing queued
items. Multi-line Claude replies on gateable sessions wait for the next observed
idle boundary regardless of age. On sessions without the idle gate, replies are
sent only within five minutes of admission or the last explicit Retry; older
replies are refused as `outbox-reply-stale` and need Retry. The observed idle
boundary for multi-line Claude replies is best effort (#886, #889).

Mailbox rows show sender identity and a plain-text preview (#882). Model details
use a themed popover accessible by hover, focus and touch (#878). Workspace filter
options reflect visible sessions and current selections (#876), and slot titles
have more space inside their focus outline (#879). UI extensions can place settings
panels in the Version section (#873).

## SDK 0.1.122

Reply queue retention now removes delivered text when history is pruned, while
retaining admission identities and receipt evidence. Senders or session owners
can retire released or obsolete unconfirmed attempts to remove their saved text
and free pending capacity. Retirement records remain subject to capacity limits;
pruned admission replays return a conflict (#865).

The forward-only SQLite migration compacts previously pruned deliveries and adds
retirement records. Stop older edge writers and take a SQLite-consistent backup,
including committed WAL data, before any new-version process opens the database.
Rollback requires restoring that backup and reconciling subsequent queue changes.
Previously deleted text can remain in free space until a later `VACUUM`; schedule
it after the backup and allow space for the migration WAL.

The relay forwards remote-message v3 `expect_label` envelopes. Upgrade receiving
agent-session daemons to v1.46.6 or newer before relying on labeled sends;
receivers v1.46.5 and older reject them and the sender retries until expiry without delivery (#867).
Root-filtered console and relay boards scope candidates to the reader before loading
rows (#861). Queue hold release persistence across restart has additional test
coverage (#862).

## SDK 0.1.121

The edge owns a durable, revisioned reply queue and dispatches in order at a fresh
idle boundary. Unconfirmed attempts pause dispatch until reconciled or explicitly
released; edits, holds and cancellation arbitrate with dispatch. Existing queues
migrate forward and browser queues transfer after confirmation (#830, #852). The
migration changes the state database; stop older writers and take a SQLite-consistent
backup before a new-version process opens it. Released or obsolete unconfirmed
attempts can still occupy the sender's quota (#859).

Operators can revoke an exact session ownership grant, clean up grants absent from a
fresh inventory, and audit a scoped claim of an unowned session (#837, #848, #851).
Service board root filters are scoped before loading records (#855). The UI recognizes
agy sessions while independently gating unsupported capabilities (#849).

Coalesced transcript turns reconcile eligible outgoing attempts without clearing
unrelated refusals (#838). Sent image names stay tied to their source and have bounded
local retention (#836). A light-dismiss dialog remains open when a pointer press starts
inside it and ends on the backdrop (#857).

## SDK 0.1.120

Mailbox rows name the sender by the extension role label, then the session title,
then the first eight characters of the session id; the full id and machine appear
when a row is expanded (#829). For service board callers, a hidden root now answers
exactly like a root that does not exist (#828). The Repair confirmation closes on
a backdrop click only while no repair is running (#831). Browser test fixtures stop
each browser process group before deleting its profile; test code only (#823).
No configuration field or database column is added.

## SDK 0.1.119

A delivered or reloaded single image-only reply keeps its original filename (#820,
closes #819). No configuration field or database column.

## SDK 0.1.118

Edge extensions can select the primary usage reader's providers synchronously
before a read, while retaining the existing usage decoration contract (#816). See
[Usage provider selection](package-boundary.md#usage-provider-selection).
No configuration field or database column.

## SDK 0.1.117

The shared outbox keeps pending keyed prompt receipts waiting and retries lookup with
the same key; abandoned or saturated attempts offer Resend (#813). Unresolved
attachment-only replies suppress Resend while ambiguous or while a turn runs;
sessions without turn state retain the warning-backed Resend (#812). Browser
fixtures are stabilized for load-sensitive runs (#810). None of these changes adds
a configuration field or database column.

## SDK 0.1.116

The Usage panel hides the rate-limit warning when retained usage is fresh (#800).
Delivered attachment replies retain their original names without a stale queued echo (#802).
The relay passes through the destination's `409 send-label-mismatch` response (#804).

Shared replies remain queued while Claude compacts. Submission allows 80 seconds,
compaction retries are bounded, and live attempts are protected across edges.
This change adds no database column (#805).

## SDK 0.1.115

Refreshing a conversation rebuilds this device's cached history pages and repeats
its delivery proof. Confirmed submitted or delivered echoes are retired, while
unconfirmed replies remain. Previous history stays visible while fresh history
loads or after it fails; unknown replies stay on Checking delivery without Resend
until fresh history is available. Other devices, the server outbox, the session,
the keyboard shortcut and terminal reconnect are unchanged (#793).

The read-only `GET /api/coordination/board/service/v1` route is available to
explicitly granted services. The optional `boardServiceGrants` principal field
specifies a service id, exact generation, source machines, owners and machines.
Grants are refused by default and on root and managed principals. Lineage
references outside the grant are null. Existing routes are unchanged. Older edges
reject the new field at startup; remove it before rolling back (#795).

## SDK 0.1.114

Shared replies with an unknown delivery outcome show Checking delivery first. If a
session remains idle for about 30 seconds without a matching reply, the reply shows
Not delivered and offers a single Resend. A delivered reply is never marked Not
delivered (#783).

Delivered image-only replies retain their original filename, including after restart
and when a document precedes the image (#786).

Replies queued mid-turn can be reconciled against older history pages. The client
searches pages sequentially within a per-search budget and keeps unknown replies on
Checking delivery without Resend while the search is incomplete. If the page limit
or three failed reads end the search, the reply remains in that state until the pane
is reopened (#790).

## SDK 0.1.113

Principals can receive `dispatchMachines` for owner-dispatch extension input without
session creation, terminal access, other machine-scoped access or machine listings.
The grant also satisfies the opt-in `outboxOwnerReplyRead` check. Managed principals
and the root principal cannot receive this grant; existing principals retain their
previous behavior (#779).

Unknown principal fields now fail startup. Check the configured principal list before
upgrading and before rolling back to an older edge after adopting `dispatchMachines`.

Wrapped session-filter chips have inner padding in the open filter panel (#780).
Local validation platform prerequisites are clarified without a runtime change (#776).

## SDK 0.1.112

Native hosts can register a connection storage adapter before mount. Credentials load and save
through the adapter without entering WebView storage, URLs or logs; legacy WebView tokens migrate
into the adapter. Sign-out retains the origin, and changing the origin clears the previous
credential.

Storage errors are reported without falling back to WebView storage, including a retry for
pairing saves. Rejected writes on authorization failure or self-revocation still sign
out. Hosts can declare iOS to avoid Android and macOS routing. Existing browser, Android and
macOS behavior remains unchanged without an adapter (#773). Native device and simulator
acceptance is pending.

## SDK 0.1.111

Reply drafts normalize CRLF to LF and tabs to spaces before queueing. Other control characters
and oversize text produce specific errors while preserving the draft (#761). The usage account
popover stays within its panel (#763), and Codex rate-limit resets use the account switch key
(#770).

Pending session recovery claims expire sooner when the child is absent and settle when another
principal owns the session (#767). On-behalf outbox limits document credential rotation and
per-caller quotas (#765). Test coverage also adds on-behalf reply ordering boundaries (#766)
and protects key row scrollbar styles (#764).

## SDK 0.1.110

A separate, default-off route capability allows `firstReplyAfter` to read the first reply after
an on-behalf item's own receipt in its exact session incarnation (#751). It returns
`history_order_unavailable` when another user message intervenes. A holder of both dispatch
and read capabilities can read back the first reply, which may include earlier conversation;
see [the capability boundary](package-boundary.md) before granting them.

Startup recovery settles interrupted session ownership only under bounded pending-claim
conditions, with a per-principal cap (#755). Stale shared-reply sync warnings clear when nothing
is pending; a pending admission offers Retry (#694).

## SDK 0.1.109

The release rejects blank-looking attachment names (#739), protects outbox stop
fences from text normalization (#744), and admits extension outbox items on
behalf of a session owner with a per-route capability disabled by default (#747).
It keeps pane content visible behind overlays (#756) and adds a copy action for
managed attach commands (#754). It also stabilizes UI layout tests (#738, #741),
expands attested create coverage (#745), and fixes package-consumer containment
test paths (#748).

## SDK 0.1.108

The release sanitizes attachment display names (#692), fences outbox stops across
principals (#693), preserves paired device names on rename (#701), and adds
attested root and succession-stop relays (#703, #719). Both relays require an
operator flag and remain disabled by default. It rejects duplicate authorization
headers on coordination relay routes (#733), improves macOS validation cleanup
(#721, #727), explains unavailable conversation images and offers their source
(#731), and adds a disclosure cue for clipped status notices (#732).

## SDK 0.1.107

The release adds a regression guard for assistant text between tool calls (#675),
an opt-in resume-move relay with the v1.1 request contract (#677, #678, #687),
owner renaming of paired devices (#681), and original filenames on image-only
history rows when available (#683). The relay remains disabled by default and
its live rollout requires coordinated acceptance.

## SDK 0.1.106

Grouped tool-call summary rows remain clickable while pressed (#672, refs #671).
Previously, pressed-state scaling could shrink the group toggle under a press near
its left edge or chevron, causing the release to land outside the control. The
button now uses the same non-moving pressed feedback as single tool rows. Grouping
and row content are unchanged.

SDK consumers can keep their current configuration. The container runtime remains
pinned to nils-cli v1.42.6.

## SDK 0.1.105

Details that previously appeared only on hover are now reachable by touch and keyboard
(#668, closes #639). The status notice has a details control and fits narrow phone
screens. History paths and session IDs, attachment names, terminal links, and account
identity are accessible through their existing detail views. Usage keeps the account
identity hidden until you open its alias.

The Usage card shows "Plan unavailable" in text, and terminal copy actions have distinct
visible labels. A validation guard flags new hover-only title hints.

SDK consumers can keep their current configuration. The container runtime remains
pinned to nils-cli v1.42.6.

## SDK 0.1.104

Native shell code can import `nativeConnection()` from the new public subpath
`@agent-console/ui/native-connection` (#666, closes #665). It returns a synchronous,
read-only snapshot of the configured server URL and credential, or
`{ unavailable: true }` if either is missing. Keep the credential out of URLs,
logs, diagnostics and errors. SDK consumers can keep their current configuration
and existing integrations behave as before.

In the published container image, the system configuration at `/etc/codex/config.toml`
turns off Codex's own command sandbox for managed runs (#667, closes #658). This clears
the startup warning and lets Codex run tool commands. Host installs keep Codex's own sandbox.

Run the image with the [supplied Compose settings][container-isolation]. They provide
the isolation boundary through a non-root user, a read-only root filesystem with
writable work and state volumes and temporary mounts, all capabilities dropped,
privilege escalation disabled, and a loopback-only published port. A hand-written
`docker run` without those settings removes that boundary and is unsupported.
The image workflow smoke test checks a Codex tool command and zero startup warnings.
The container runtime remains pinned to nils-cli v1.42.6.

[container-isolation]: container-development.md#codex-command-isolation

## SDK 0.1.103

Every outgoing reply bubble menu offers **Copy text** (#663, closes #661).
Open the menu with a long press, a right-click or the keyboard menu key.
The action copies the reply as sent, with uploaded-file paths shortened to
their file names. Salon briefly confirms a successful copy and shows a notice
if the clipboard is unavailable or denies access.

**Dismiss reply** is available only for replies with an **Unknown outcome**.
Moving your finger during a long press cancels the gesture.

SDK consumers can keep their existing configuration. The container runtime
remains pinned to nils-cli v1.42.6.

## SDK 0.1.102

Once Salon hands a reply to the agent, the reply bubble shows the provider's
delivery status (#660, closes #659). Claude shows **Queued for Claude; read after the current step.**
Codex shows **Sent into the current turn.** Other providers show **Handed to the agent**.

**Dismiss reply** is available only for **Unknown outcome**. Refused replies
still offer **Discard** and **Retry**. The [README](../README.md#track-outgoing-replies-and-attachments)
describes the updated reply statuses.

SDK consumers can keep their existing configuration. The container runtime
remains pinned to nils-cli v1.42.6.

## SDK 0.1.101

The container updates its pinned nils-cli runtime from 1.42.1 to 1.42.6.
Managed Codex control stays ready when Codex uses an API key. This restores
the initial prompt and Conversation replies for API-key Codex sessions in
the container (#653, #656).

SDK consumers can keep their existing configuration. For standalone container
launches, mount `/run/salon` owned by UID 1000 with mode `0700`, as shown in
the [container test procedure](testing/container-acceptance.md#check-codex-api-key-prompt-delivery-offline).
A wholly unreachable provider endpoint can still prevent thread attachment.
[nils-cli #3995][codex-unreachable] records that case.

[codex-unreachable]: https://github.com/sympoies/nils-cli/issues/3995

## SDK 0.1.100

The read-only extension facade `conversation.firstReplyAfter` returns the
first assistant reply after an extension's own delivered input in the exact
session incarnation. The response carries a durable event ID and order, bounded
text, and typed unavailability. Codex is supported. Claude returns
`unavailable` because it lacks a receipt binding (#650, #652).

The container adds a documented command to add or remove Claude's
`apiKeyHelper` while preserving its activity hooks. The edge and UI explain
`structured-prompt-unavailable` for a refused initial prompt or Conversation
reply (#653, #654).

You can upgrade with your existing SDK configuration.

## SDK 0.1.99

Usage providers can mark cached last-good quota windows with `retained: true` and
optionally supply `backoff_until` in Unix seconds. The edge passes these fields
through. The UI shows retained windows as stale with their age for up to six
hours and drops them when they reset. Unmarked windows keep the ten-minute
cutoff (#643, #645).

The container installs `agent-hook` from the pinned nils-cli archive and
configures warn-only Claude activity hooks so Salon can report session state.
The edge stores its SQLite state database in the existing runtime volume,
which enables shared replies in the Conversation view (#647, #649).

You can upgrade with your existing SDK configuration.

## SDK 0.1.98

Conversation tool cards use **OK** and **Error** for results. Collapsed groups
show **1 Error** or **N Errors**, with the same font weight and color as the
single-card error label (#636, #637).

Outgoing reply bubbles show **Uploading**, **Sending**, **Handed to the agent**,
**Refused**, or **Unknown outcome**. A definite refusal shows a short reason and
offers **Retry** for the current session. The labels reflect the existing delivery
flow (#638, #640).

You can upgrade with your existing SDK configuration.

## SDK 0.1.97

Container startup adds Codex trust for the default workspace while preserving
existing trust decisions and other settings. The
[container guide](container-development.md#set-workspace-trust) documents
Claude's one-time setup. The session-start hint points to sign-in or first-run
setup on the selected machine (#627, #628).

The header keeps the provider badge visible at every usage display step on
narrow screens. Intermediate steps show as much usage detail as fits
(#630, #635).

Themed confirmation dialogs cover ending a shell, restoring a saved draft,
and revealing a terminal link. A regression guard checks for new native
confirmation calls (#629, #634).

Checkboxes, select pickers, disclosure markers, and focus rings follow the
active theme. A regression guard checks native form controls for theme coverage.
Escape dismisses an open select picker and leaves the enclosing dialog open
(#631, #633).

You can upgrade with your existing SDK configuration.

## SDK 0.1.96

When the runtime refuses to start a session and returns a typed reason, the UI
shows the runtime's message. If provider sign-in is required, the UI tells you
to sign in on the selected machine. New stays available, and a definite refusal
leaves no stopped placeholder. The unknown-outcome banner still appears when the
result is uncertain, such as after a lost response (#621, #624).

The Compose smoke script accepts an optional project name after the Compose file.
The argument takes precedence over an exported `COMPOSE_PROJECT_NAME`
(#622, #625).

You can upgrade with your existing SDK configuration.

## SDK 0.1.95

The publish workflow runs the Compose smoke check against the exact pushed
image digest on a fresh runner before recording the digest in the release notes
(#615, #617).

The image pins agent-session 1.42.1 and installs `procps`. Default session
creation now reaches provider setup, fixing session creation in the 0.1.94
image (#614, #619).

The image includes Claude Code alongside Codex. The
[container guide](container-development.md#set-up-provider-authentication)
covers API-key and subscription sign-in, logout, and credential removal for
both providers (#616, #618). Add the named `claude-state` volume when upgrading
an existing Compose file. The [pull-only example](../compose.image.yaml)
already declares it.

This release uses the existing SDK configuration.

## SDK 0.1.94

The one-line notice **Show more** and **Show less** control uses the theme's
inline text-control styling. It has a transparent background, themed text, a
visible keyboard focus ring, and a 44 px target on touch devices (#611, #612).
This release uses the existing configuration.

## SDK 0.1.93

The phone header usage strip shows complete account entries without clipping
or overlap. As space narrows, it shows fewer accounts, one full account, and
then compact details or stacked percentages. Countdown text changes keep the
same step at a given width (#608, #609). This release uses the existing
configuration.

## SDK 0.1.92

Meta/Ctrl+Shift+S in an editable field is left to the field on every client,
and Android Back closes the header layout menu instead of leaving the app
(#594, #597, #602). System notices render on one line with the kind, time and first
line, plus an expander; stored text is unchanged (#603, #604).

The edge removes layout keys for unconfigured machines and for closed sessions
beyond board retention before pruning, preventing stale keys from filling the
256-key bound (#600, #605). The optional host-backed layout store only receives
the unconfigured-machine cleanup. This lifts the 0.1.91 capacity limitation for
the internal layout store. No configuration change is required.

## SDK 0.1.91

Idle clients no longer repeatedly write the shared layout order at the 256-entry
bound (#598, #599). Clients preserve keys outside their local view. Stale keys can
accumulate toward that bound until edge cleanup is available (#600). No configuration
change is required.

## SDK 0.1.90

Concurrent session list reads for the same selection and projection share one upstream
observation, reducing spoke reads (#593, #595). Explicit refresh still reads fresh, and
per-reader projection and cancellation behavior remain unchanged. No configuration change
is required.

## SDK 0.1.89

Snapshot and closed board records retain `last_terminal_activity_at` as a string or null
(#590). Records stored before the upgrade serve null until re-ingested. No configuration
change is required.

## SDK 0.1.88

**Breaking config change.** Every `AGENT_CONSOLE_CONSOLE_START_SERVICES` entry
requires a nonempty `capabilities` array containing `message`, `console-start`, or
both. A missing key or unknown value fails config loading at startup (#587).

Before upgrading, add `capabilities` to every entry. Use
`["message", "console-start"]` to retain both grants, or list only the capability
the service needs. See [Service admission](service-console-starts.md#admission).

## SDK 0.1.87

Edge extensions can admit and read authorized session inputs through `ctx.outbox.admit` and
`ctx.outbox.get`. The public types are available from `@agent-console/edge/extensions`.
Caller-supplied input IDs make identical retries idempotent. Records include structured source
metadata and delivery state, and the facade returns typed errors such as an input ID conflict
(#584). See [Extension outbox](package-boundary.md#extension-outbox).

## SDK 0.1.86

The Conversation and Terminal file inputs keep their pending picker results across document
visibility changes. Hidden panes pause live traffic and stay mounted (#580).

## SDK 0.1.85

Speech synthesis providers advertise their available voices and a default voice. Requests can
name a voice, and the edge returns a typed error for an unknown voice. A synthesis provider setting
must be an object, and invalid types fail at startup. Providers without synthesis remain
transcription-only (#574).

On Android, Desktop Auto uses one column at phone widths and two at wider widths.
The Desktop picker stays visible and Auto stays selected (#576).

## SDK 0.1.84

The edge exposes an authenticated speech synthesis route through its configured speech providers.
It bounds input text and output audio and returns typed errors (#565).

Paired devices can list their owner's companion inbox and acknowledge messages idempotently.
The inbox accepts messages through authenticated producer ingress and persists messages and receipts
(#566).

Confirmed companion replies use an idempotency key and support receipt lookup. The edge checks the
target session incarnation before dispatch, and delivered input carries companion provenance
(#568).

The console unsubscribes hidden terminals and skips redundant updates to cut idle traffic on
relayed links. The session list recovers on slow links (#570).

The latest refused reply keeps its retry and discard actions above the composer (#571).

## SDK 0.1.83 and earlier

The coordination relay admits service sources for peer discovery and delivers admitted service-origin
messages with the original service identity intact. The relay returns typed refusals (#560).
Replies to service origins are out of scope for 0.1.83.

A repository lookup that returns no usable destination shows a visible, accessible notice (#563).

Browser test profile teardown tolerates late writes (#562, test only).

A revoked or signed-out device returns to sign-in with a short reason and clears its credential
(#549). Network failures, HTTP 403 responses and unconfirmed refusals keep the credential.
Browser re-login and pairing wait for cookie cleanup.

The top bar shows number-only status counts with accessible names. The account usage control
shows the five-hour and weekly percentages at narrow widths (#554).

The notice-layout browser fixtures load their font explicitly before measuring (#550, test only).

Grouped tool-call rows use the conversation row layout again (#545): avatar gutters and bubble edges align,
group end times appear in the timestamp column, and expanded timestamps keep their clearance.
Only the first visible row of an agent run shows an avatar, and rounded outlines stay continuous.
This UI change leaves history APIs and message data unchanged.

The owner pairing link carries the canonical 20-character code so native shells can import tapped
and scanned links (#541). The native importer remains strict.

The container startup test waits for the edge to listen before shutdown, allowing its children to
be cleaned up (#539). This test-only change does not alter runtime behavior.

The coordination relay advances an existing owner's grant on a proven clear/restart continuity chain
(#530). The edge shuts down gracefully on SIGTERM and SIGINT and closes SQLite (#532).

Composer uploads appear as removable attachment chips while delivered text remains unchanged (#535).
Consecutive tool calls are grouped into one summary row, and Load older fills visible rows when tools
are hidden (#536).

The coordination relay adds an `excluded` array to its remote-peers response (#523). A policy-visible
running recipient whose incarnation and provider conversation changed is reported with the typed,
content-free `ownership-binding-stale` reason. The existing owner-scoped claim re-bind restores its
eligibility; see [Coordination resume](coordination-resume.md).

Pairing regression coverage retains the client consistency checks and refused-item retry device
binding (#524). This carried change adds tests without changing runtime behavior.

Status-count chips retain their accessible names on Android toggle buttons (#519). Each chip
keeps `aria-pressed`, `aria-label` and `title`, adds visually hidden text equal to its full name,
and keeps its visible count and labels `aria-hidden` in the session list and both header modes.
Visuals, geometry and desktop names stay unchanged.

Device sign-in exchanges a one-time code for an independently revocable credential with a fixed
30-day authorization lifetime (#509). Enrollment, approval and explicit Renew require the main
credential. Metadata lists expiry and last use; selective revocation remains effective across
bearer, cookie, attach-ticket, HTTP, SSE, WebSocket and queued-work paths. Activity never renews
authorization.

Pairing uses the existing state database with added pairing-request, device-credential, rate-counter
and renewal-audit tables, plus an issuing device identifier on durable outbox intentions. Retain the
state database across edge replacement. `AGENT_CONSOLE_PAIRING_TTL_SECONDS` configures the code
lifetime (60–600 seconds, default 300).

TLS-terminating consumers must configure
`AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS` with exact immediate-proxy IPs and overwrite
`X-Forwarded-Proto` from the actual TLS connection; direct TLS needs no proxy list.

Extension
handlers that await work beyond `readJsonBody` must call `ctx.assertAuthorized()` immediately
before a protected side effect to enforce revocation of the captured credential. See the
[device sign-in contract](device-sign-in.md) for configuration, storage and extension obligations.

Browser and native flows provide owner code comparison, explicit recipient account/server consent,
and device listing, Renew and Revoke (#514). Native claim/exchange uses a separate HTTPS transport
without redirects or a saved bearer. The edge accepts app-shell Origins only for anonymous native
claim/exchange POSTs with no Cookie, Authorization or WebSocket subprotocol header. The
[device sign-in guide](device-sign-in-guide.md) describes the user flow. Packaged native transport
and real redirect-downgrade acceptance remain separate from browser and mocked transport checks.

Native shells import received HTTPS pairing links through the public `importPairingLink(url)` from
`@agent-console/ui/pairing` (#526). Parsing requires an HTTPS root and fragment-only payload; explicit
consent precedes claim and credential installation. Generation and import-identity fences prevent stale
imports from installing credentials.

Optional `mountApp` hooks `scanPairingLink` and `openPairingLinkInApp` add connection-screen scanning and
an explicit browser-to-app handoff before claim. Consumer-supplied `EdgeConfig.androidAppLinks` can serve
the Android association document; it is absent by default, and alias paths return 404. No default package
names or signing identities are supplied. See the
[link-import contract](device-sign-in.md#import-a-pairing-link-from-a-native-shell) for parsing and cancellation rules.

The reply composer and terminal input carry their accessible names on the input element itself,
without separate hidden label nodes. Status-count chips expose one name with the label and count
once in the session list and both header modes; their visible count and label are hidden from
accessibility (#511). Existing desktop names, placeholders, CSS and geometry stay unchanged.
Android native accessibility mapping remains a separate device acceptance check.

Copy, More, layout and Reply icon-only popup or disclosure triggers retain their accessible names as
visually hidden DOM text. Active compact filters retain their placeholder as hidden text when chips
are shown. Existing aria-labels, visuals and geometry stay unchanged (#501). Android native name
mapping remains a separate device acceptance check.

Tool status labels (OK and Error) and the shared `--ok` / `--danger` tokens use the dark theme
palette: green `#addb67` and red `#f78c6c`. AA contrast is pinned for both themes; Paper values stay
unchanged (#497).

The New session dialog keeps a typed absolute working directory and rejects a relative path with an
inline reason. Runtime startup refusals show their reason and explanation to the creating principal,
including when the creation outcome remains unknown (#493).

Release tooling reports failing child commands, their exit status or signal, and a stderr tail. It
resumes verification for an exact complete release and refuses a provider draft without a tag (#491).
These tooling changes do not change package behavior.

Tool rows show the command or file path as their collapsed title and the description as secondary
text instead of raw JSON (#487). Masked rows and owner-only projection remain unchanged.

Sessions carry a marker for a draft the runtime saved, and the composer can show, restore and discard it
(#282, #383). The UI API also exports `discardSavedDraft` for this action.
A refused shared reply always names its refusal reason (#298). Settings shows the server
version and build when the consumer supplies them (#297), and session cards show the session's
current work issue references (#293), which open through the external-link path (#306).

The image viewer suppresses the native context menu (#304), and outgoing image rows render
thumbnails, neutral labels and one timestamp side (#305). Uploads return the sanitized original file
name, pending outgoing replies keep that name and a local image preview, and history rows show an
optional runtime-supplied original name (#307). Non-image attachments render as file cards with a
kind icon, a one-line name that keeps its extension, kind and size, and a copy action (#312).

In multi-user mode a principal receives the authoritative turn state of its own sessions on the
activity stream (#320). An auth-quarantined session names the quarantine, offers Re-verify for bound
Claude sessions, and the terminal refuses input and shows the quarantine notice until release
(#265).

Conversation images share a bounded in-memory cache, keep loaded thumbnails while scrolled out of
view, and load through a visible-first queue with per-image progress, distinct transient and
unavailable states, and Retry (#319). Caption bubbles under user images align right with the
previews (#324).

A freshly started session that is waiting before its first turn keeps its authoritative waiting
state instead of showing unknown (#326).

An acknowledged runtime command such as a compaction request hands its local echo over to its
classified history row once, also across reloads (#267).

In multi-user mode the usage route keeps host-bound accounts for the root principal (#332).

The image Retry button keeps its position while pressed, so a pointer click retries (#335).

Undelivered replies of a previous session incarnation are cancelled on the server, so every client
drops them (#333).

After an archive and a resume of the same session, a successful archive releases its outbox
lifecycle fence, so replies of the new incarnation are admitted and refused ones keep Discard and
Retry (#339).

Fences left by older edges no longer block a session forever: new fences carry an ownership token
and their operation kind, archive and maintenance fences recover on a confirmed different running
incarnation through an exact-row compare-and-swap, and an operator-invoked one-row repair tool
handles legacy rows (#340).

[Outbox lifecycle recovery](outbox-lifecycle-recovery.md) defines incarnation-bound replacement
recovery and the owner-local repair procedure for verified legacy archive fences.

Session notices of the monitoring, role and session kind families carry their family title instead
of the generic one (#276).

The saved-draft list opens reliably when chosen right after the composer mounts (#325).

A history image refused as outside the session folder shows that reason and the file name from the
message (#167).

Session create forwards the validated capacity-refusal proof (#347).

Resend of a failed turn and the user bubble drop paste wrapper tags, so the resent text matches what
the user sent (#351).

A delivered non-image upload shows its sanitized original name and size when the runtime supplies
managed file parts, including archived History rows; otherwise it keeps the neutral file-kind label
(#307).

A conversation image whose source is a remote URL is never fetched. Its tile says the external
image is not loaded, shows the origin and offers an explicit link to open it (#360).

A completed delete or maintenance-delete refusal releases the session's outbox lifecycle fence, so
a resumed session can be archived or deleted again; uncertain direct deletes stay fenced (#340).

History card previews drop paste wrapper tags (#362).

A refused remote image tile also uses the runtime's typed remote-url refusal reason, so the
external-image state appears without a Markdown association; a valid lower-case http(s) origin is
shown only when supplied, and invalid origins are dropped (#367).

A user-attachment image stored as an image block offers Copy file path from the runtime-supplied
upload path when present; earlier runtimes keep the quoted-text fallback (#271).

`UiExtension` accepts an optional row-presentation hook, applied in the live and History views: a
user row may show a short source label with a recognised leading prefix removed from the displayed
text, and a notice row may fold its body behind a closed summary. Copy and Resend keep the original
text; no hook, an empty or malformed result, or a throwing hook render as before (#374).

Conversation history is read 100 messages at a time, and when tool-call and tool-result records fill
a page the edge reads a small, bounded number of older pages so the window still shows readable
rows; an internal deadline returns the rows already accepted with the current older cursor. The
Working indicator stays at the bottom of a short conversation (#377).

Correlated, status-bearing debug events retain a bounded daemon error code without response text.
When session creation has an unknown outcome, the response carries the claimed session identity so
the UI can focus that session when it appears (#380).

Saved drafts can be discarded through the runtime discard route; the Discard button is hidden when
no saved drafts remain, and runtimes without the route retain read-only access (#383). A resume relay
provider-ownership refusal returns a typed 422 `resume-source-unknown` envelope (#385).

Session create, resume and resume preflight accept the generic `account` field or the matching
provider-specific field, and reject conflicting or wrong-provider fields. The edge forwards `account`
when the target advertises `session_account_field`; otherwise it uses the provider-specific field (#388).

Composer-unobservable refusals retain the runtime’s fixed-word `observation`. For a multi-row
draft (`region-not-single-row`), both outboxes instruct the user to send or clear the draft (#391).

The Saved drafts button, panel and error occupy their own spaced row, and the header saved-draft
marker truncates with an ellipsis (#393).

The edge forwards optional `notice_kind`, `notice_source` and `notice_id` on session creation
and service starts, and passes through `session.launch_notice` (#406).

Refused outbox replies keep the history side inset on phones (#396).

The edge serves remote conversation images using only the source URL from a typed runtime refusal,
with bounded caching, concurrency limits and cross-site protections (#402). Remote images require
a runtime that reports the source URL in that typed refusal.

Visible remote conversation images load through the authenticated edge and open in the image viewer.
Refusals retain the external link and explain why the image could not load (#400).

Retained conversation images are cleared when authentication or connection identity changes, and
visible images reload after authentication succeeds (#412).

The Machines list in Settings can be reordered by dragging or with up and down buttons, and the
Session filter shares that order. The optional `machineOrderDefaults` UI extension field supplies a
default order, and Restore defaults clears the saved order (#417).

The Usage panel shows one row per granted limit reset, reports a program the provider does not offer
as "Not offered", and shows an "as of" age when `limit_resets_checked_at` marks reset data stale. Usage
windows accept an optional `scope`, and a `weekly_scoped` window renders as a per-model weekly meter
(#419).

Image tiles retry transient remote image refusals, and the image observer is attached after a branch
swap (#423).

Dragging a machine in the Machines list targets the nearest slot, including across row gaps (#431).

A session created on a phone or touch viewport opens according to the phone open preference. A machine
without history keeps the terminal and shows no notice (#430).

A Machines drag keeps reordering until release, wherever the pointer moves, and commits reliably. The
drag is tracked on the document, so a release off the handle is not lost (#444).

`@agent-console/ui/reorder-list` exports `ReorderList` and `useReorderDrag`, so a consumer can reuse
the list behind the Machines setting for its own ordered settings (#446). The package stylesheet
for the list loads with the module under the generic `reorder-*` class names, so the consumer copies
no CSS. The old Machines list class names are gone. The list has the same drag and up/down controls
as Machines.

`ReorderList<T>` takes these props:

- `items`: the items in their current order.
- `itemKey`: returns each item's unique string key.
- `itemName`: optional human-readable name for the drag and up/down controls. For example,
  `itemName={role => role.title}` names a role with key `lead` as "Project lead". When omitted, controls use the key
  (#456).
- `renderLabel` and `renderActions`: render the row's label and its trailing actions.
- `onReorder`: receives the items in the new order after a drop or a move button.
- `restore`: optional node rendered after the list, such as a restore-defaults button.

`useReorderDrag({ keys, list, onReorder })` is the pointer-drag hook alone. It takes the current
keys, a ref to the list element whose rows carry `data-reorder-key`, and a callback that receives the
new key order. It returns `shownKeys`, `draggingKey` and `begin(event, key)`, which a handle's
`onPointerDown` calls.

A container image is published for each release tag, and its digest is recorded in the release notes.
`compose.image.yaml` runs that image pull-only (#442).

Start-service admission entries accept an optional `console_role`. Service creation records that role,
so a coordinator root started by a service matches coordinator messaging selectors (#451).

Codex sessions hand a submitted echo over to its history turn using the runtime's accepted request
identity, without a duplicate. Claude keeps its existing matching behavior (#455; follow-up #23).

Test-only changes make remote-image cache timing deterministic and cover reorder gaps and slot
invariants (#453, #454).

The connection notice in the Desktop header stays on one line at header-button height on narrow
screens, without collapsing or pushing the header down (#466).

Test-only coverage protects Codex echo handover follow-ups and the create preference on wide
touch-primary viewports (#465, #459). CI guards image-digest reruns and validates smoke probes (#460).

Assistant tool calls, bounded results and unified diffs appear in live and saved conversations.
Collapsed tool controls expose the details, and separate results join their calls by identity (#461).

The [reply queue design](design/reply-steering.md) proposes an edge-owned editable queue and steering;
it changes no runtime or product behavior (#462).

Every assistant tool row, including the first, aligns with the turn's content column in live and
saved conversations. Each tool timestamp follows its content with the same placement as assistant
text timestamps (#474).

Tool call and result rows show the runtime's unmasked text only to the session owner. Shared viewers
keep masked text and never receive owner-only fields (#481).

A tool row's chevron reliably opens and closes the row at every width (#482).

Settings → Conversation includes a Show tool calls switch, on by default, that hides or restores
tool rows in live and saved conversations (#483).

## Import baseline and provenance

These notes record where the core packages came from.
They do not describe current behaviour.

### Import baseline

- The upstream import baseline is merged source commit
  `c0d52234c8a5c62180f38b319c30903f4563ee35`.
- It includes the earlier refused-reply and conversation-image repairs.
- It includes the accepted submitted-reply handover change.
- At that baseline, the six submitted-reply implementation and test files were
  byte-identical to accepted review head `112e886557533c44e9db50280ea32d37bc4fc2e8`.
- The merge also includes the separately accepted fresh-document Sign out fixture.
  That fixture differs from the submitted-reply review head.
  Its adaptation gives each synthetic fresh document its own boot clock.
  All native and browser assertions and their time bounds are unchanged.

### Source manifest

- At the baseline, the [source manifest](core-source-manifest.json) recorded 600 selected package paths.
- The retained inventory then had 601 paths: the 600 baseline paths plus the added save adapter.
- The current manifest lists 574 files.
- `adaptedFiles` entries keep upstream and retained hashes separate:
  `upstreamSha256` is the historical upstream file, and `importedSha256` is the current file here.
- The manifest records baseline and final hashes for 13 retained local adaptations:
  package metadata, owner command entrypoints, and license, comment and end-of-file adjustments.
- The three package metadata adaptation hashes track the current package versions.
- The image-toolbar input is recorded by source commit and patch digest,
  with input and final hashes for each of its 10 paths.
  It is not an approved upstream baseline.
- The manifest keeps the original reviewed snapshot and the completed downstream test transfer.
- It also keeps the upstream hashes and historical input identities.
- No upstream Git history, private composition or environment files are imported.

### Later retained changes

- SDK 0.1.4 retains the actionable terminal-draft refusal wording and its regression test
  from [PR 29][terminal-draft-repair].
  It merged as `300502a4ae8777d9678aae83d44efbce42e336e2` after review at
  `e11a6c1b880ffba9a79c9e6490507b906b681bfe`.
- These later changes do not redefine the baseline, reviewed snapshot or implementation input.
- The import keeps three helper-module renames.
  They stop component and model output paths colliding on case-insensitive filesystems.
- The package builder checks emitted JavaScript, declarations and copied assets.
  The project gate also checks tracked paths.

### Shared reply and terminal recovery

The SDK patch includes the canonical refused-reply and terminal recovery repair:

- Only definitely refused replies offer **Discard** and **Retry**.
- Discard sends nothing and records the cancellation durably,
  including for an earlier session incarnation.
- Capacity pruning keeps that cancellation.
  An old admission cannot recreate or send a discarded intent.
- Retry needs the current incarnation and item revision.
  It keeps the intent and allocates a fresh provider request ID.
- After rejected or unconfirmed terminal input, a later provider-confirmed submission
  for the current pane and provider releases input uncertainty.
- Historical events, transport acknowledgements and Clear draft alone do not release it.
- Locally tracked slash drafts stay guarded after recovery.
- The port keeps the canonical shared, edge and mounted UI behaviour tests.
- A definite terminal-draft refusal explains that the owner must clear the draft
  in the terminal before an explicit retry.
- That wording does not fix native empty-composer classification
  ([nils-cli#2922][native-composer-classification]).
  Application, provider and native acceptance stay separate.

### Legacy local reply discard

- The conversation view offers **Discard** for one definitely refused reply
  kept by the legacy local queue, including one from an earlier session incarnation.
- The durable transaction removes only the selected local row and its echo.
- Retry, unconfirmed replies, unrelated state, and shared or server rows stay intact.
- Discard does not submit again.
- This is separate from submitted-reply identity reconciliation.
- Real native IndexedDB and client acceptance for this discard is still pending.
- Source-package validation claims no real browser, native or cross-window result.

[terminal-draft-repair]: https://github.com/sympoies/salon/pull/29
[native-composer-classification]: https://github.com/sympoies/nils-cli/issues/2922
