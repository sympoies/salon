# Reply delivery

This page describes how Salon delivers a reply typed into a session today.
The unshipped steering proposal lives in [Reply steering](design/reply-steering.md).

## Guarantee

- Salon dispatches each attempt at most once, including across edge and daemon restarts.
- It does not guarantee delivery, model consumption or exactly-once execution.
- A definite refusal before delivery permits a new attempt.
- An unconfirmed attempt is never sent again automatically. Only a user who accepts a possible
  duplicate can send it again. See [Check and resend](#check-and-resend).
- This follows the [prompt contract][prompt].

## Admission

- The [composer](../packages/ui/src/ConversationComposer.tsx) sends supported-provider replies
  through `SharedOutboxClient.enqueue`.
- Voice replies sent from the composer use the same path.
- For Antigravity (`agy`), standalone dictation and the first prompt after creation also use the journal.
  Saving a prompt transfers it to the journal. Delivery still needs confirmation.
- Antigravity accepts text only. Attachments are refused.
- A reply starting with `!` is admitted for Antigravity only when the session lists `agy_shell_v1`.
  See [Antigravity shell replies](#antigravity-shell-replies).
- A Codex reply starting with `!` is admitted only when the session lists `codex_shell_v1` and the reply
  has no attachments. Otherwise the draft stays in the composer.
  See [Codex shell replies](#codex-shell-replies).
- Desktop Enter submits.
- Shift+Enter inserts a newline.
- On a phone, Enter inserts a newline.
- A busy session still admits a reply.
- The [client](../packages/ui/src/sharedOutboxClient.ts) journals each admission in IndexedDB
  before network I/O.
- It reuses the immutable admission ID and refreshes server revisions.
- The client never dispatches input itself.

## Queue ownership

- The configured edge state database owns the waiting queue, in [OutboxStore](../packages/edge/src/outboxStore.ts).
- Keep that database on a persistent volume.
- It uses durable SQLite transactions, item revisions, attempt records and cancellation tombstones.
- A browser cache is only a journal of unacknowledged admissions and display metadata.
- It is never the authoritative queue.
- Edge downtime delays delivery while the runtime may keep working.
- Losing the database is outside restart durability.
- In that case, stop dispatch and recover the database.
- Do not rebuild sends from browser echoes.

Scope and authority:

- Each item is scoped to principal, machine, session, exact incarnation and credential generation.
- Every mutation is authorized.
- The dispatcher checks access again before dispatch and after each asynchronous step.
- A changed credential generation or lost access refuses the item with `outbox-authorization-changed`.
- Queue order and the dispatch fence use machine, session and incarnation identity.
- Separate clients or principal views therefore cannot drain one queue concurrently.
- Access to a snapshot alone never grants edit or send authority.

## Queue actions on the server

The edge accepts these `PATCH /api/sessions/:machine/:id/outbox/:intent` operations,
defined in [the shared types](../packages/shared/src/sharedOutbox.ts):

| Operation | Effect |
| --- | --- |
| `hold` | Puts an edit hold on an unclaimed item. A held head pauses later items. |
| `release_hold` | Releases the hold without changing text. |
| `edit` | Replaces the text under the caller's hold and releases it. |
| `cancel` | Marks an unclaimed item `cancelled`. While Claude compacts, it can also be [requested for a claimed item](#cancel-while-claude-compacts). |
| `move_before` | Reorders an unclaimed item. It also checks the queue revision. |

- Each operation checks the item revision.
- A stale client gets a conflict and must refresh.
- A claimed item can no longer be edited or moved. It accepts `cancel` only while Claude compacts.
- Cancel keeps a tombstone, so a delayed admission retry cannot recreate the item.
- Capacity limits apply, such as `SHARED_OUTBOX_MAX_ITEMS` and `SHARED_OUTBOX_MAX_TEXT_BYTES`.
- The conversation uses `cancel` for both **Cancel** and **Edit**.
- **Move up** and **Move down** use `move_before` with both revisions. Each move crosses one visible waiting reply.
  Moving down inserts the reply directly after that neighbour, ahead of any hidden reply that follows it.
- Salon reads the queue again after a move. It explains conflicts and never retries the move automatically.

### Cancel while Claude compacts

After its first `claude-compaction-in-progress` refusal a reply is claimed almost all the time, because the host
holds each attempt for about a minute.

- The edge accepts `cancel` for such a claimed item. It stores `cancel_requested` on the item, so a restart keeps it.
- This also holds when a receipt lookup after a restart finds the attempt still pending.
- The open attempt decides. A definite refusal of any kind marks the item `cancelled` without a request ID.
  It is not tried again.
- If the attempt is accepted, the item is `submitted` and keeps `cancel_requested`.
- While the result is unknown, the request waits. A later proven refusal still cancels the item.
- A request ID conflict proves nothing, so the item stays `refused`.
- Later items keep their order.

### Cancel and Edit in the conversation

- **Cancel** and **Edit** show on this device's own reply while the edge holds it unclaimed in the current session.
  They also show on a claimed reply that waits for a compaction, until one of them is pressed.
- A read-only session, any other claimed reply and a reply that has not reached the edge do not show them.
- The refreshed outbox decides the result, not the response to the request.
- If the claim won, the reply keeps its real state and a note says that it was already being sent.
- If the edge put the reply back in the queue meanwhile, the client tries once more on the new revision.
- After a timeout the client only reads the outbox again. It never repeats the request.
- A requested cancel shows a note until the attempt ends. If Claude accepted the reply first, a note says that it was
  too late. Once the transcript shows the reply, **Dismiss** removes the note.
- An unknown reply with a requested cancel offers **Check**, not a resend.
- Uploaded files stay in the session's storage. After **Cancel** the browser drops its local previews.

**Edit** does not use `hold`, because a hold never expires and a closed tab would block later replies.

1. Before each cancel request, also a retry, the client saves the text and its attachments in the IndexedDB journal.
   If that fails, it does not send the request.
2. It cancels the reply.
3. Only when the outbox shows `cancelled` without a request ID does the text go to the composer.
   It is added after any draft there.
   If a held attempt delays that result, the conversation shows the copy with **Edit** and **Discard** instead.

- The edited reply is a new admission, so it joins the end of the queue.
- The saved copy goes when a draft that contains it is sent, or on **Discard**. It never sends itself.
- While no draft on the page holds the text, the conversation shows the copy with **Edit** and **Discard**.
- After a reload or a lost response, the next read settles the copy. A reply that was claimed keeps no copy.
  If the server no longer has the reply, the copy stays with a note that it may have been sent.
- The composer is not durable. A reload loses changes typed after **Edit**.
- A shell reply is never merged with other text.

## Dispatch

The [dispatcher](../packages/edge/src/sharedOutbox.ts) runs on the edge.

- It takes the head eligible item in queue order.
- It skips cancelled and terminal items.
- A held head item pauses the items behind it.
- It records the exact payload and a fresh request ID durably before provider I/O.
- Edit or cancel and the claim compete in one transaction; the winner decides.
- A claimed row is never posted again, even if the process dies before the POST.
- For Claude and Codex it submits through `prompt/v2` with `require_idle: false`, even mid-turn.
- For Antigravity it waits for `idle` or `waiting` and sends with `require_idle: true`.
  Neither mode needs an idle boundary token.
- A new Antigravity session reports `starting` until its first turn. Once `startup.state` is
  `ready`, the edge sends the first prompt anyway, and the daemon decides whether it is idle.
- If Antigravity becomes busy before delivery, a definite `busy` or `send-session-not-idle` refusal
  puts the reply back in the queue for another attempt after a delay.
- The daemon owns input admission and real-composer protection.
- The provider queues or takes typed input itself.
- One claim is in flight per target.
- A claim needs a `running` session with the exact incarnation.
- Uncertain claims are recovered through receipt GETs, never by sending again.

### Receipt checks after retirement

Retirement removes the reply text and frees the queue. If the saved receipt is `pending` or `unknown`,
the edge automatically checks the original request by GET. It checks the original sender’s access,
credential generation, device and session incarnation, even when a session owner retired the reply.
The check never sends a reply or blocks a new one.

The first check is due immediately. Each pass reserves up to four retired attempts, with at least
60 seconds between reservations for the same request. The edge records each reservation before
contacting the daemon. A failed or interrupted check counts toward the limit of ten.

The first valid terminal receipt ends recovery. After ten unresolved checks, the edge keeps the last
receipt. Direct receipt lookup and late acknowledgements remain available.

## Antigravity shell replies

- The client stores the reply as `!`, one space and the command.
- The edge checks the session's capability again before it claims the reply.
- It also requires root or the exact session owner. Send access is not enough.
- It sends the reply to the daemon's shell route, never to `prompt/v2`.
- The command runs in `/bin/sh` with a cleared environment and `PATH=/usr/bin:/bin`.
- The daemon stops it after 30 seconds. The working directory is not a sandbox.
- `command_dispatched` means the command ran, whatever its exit code.
- A refusal means it did not run. Only an explicit **Resend** makes a new attempt.
- An unconfirmed command may have run. The edge only looks up the original receipt.
  **Check** reads the result the daemon stored for it and never runs the command again.
- The transcript shows a command before it runs, so a transcript row never confirms delivery.
- The command and its output are separate transcript rows. The conversation joins them in one block
  when they are adjacent, or when no other command is waiting for output.

## Codex shell replies

- Codex reads a `!` prompt as plain text, which starts or joins a model turn. Salon never sends one.
- When the session lists `codex_shell_v1`, the edge sends the reply to the daemon's shell route.
  The text form, owner check and receipt rules are the same as for [Antigravity](#antigravity-shell-replies).
- Codex runs the command outside its sandbox with the full access of its process, even if the session is read-only.
  The composer says so while the draft starts with `!`.
- The reply does not wait for the current turn to end. It keeps its place behind earlier replies.
- `command_dispatched` means Codex accepted the command. It can still be running, and its output comes only
  from the transcript.
- A transcript row never confirms delivery, because the same command can come from the terminal view.
- Without the capability, the edge refuses a queued reply as `outbox-shell-unavailable` before it claims it.
  This also covers a reply queued before an upgrade, a resend and another attempt after an edge restart.
- That refused reply offers **Edit**, **Discard** and **Resend**, and does not block later replies.
- The direct routes `prompt` and `prompt/v2` always give the same refusal. For text that starts with `!` they read
  the session list first. If the list cannot be read, or does not show the session and its provider,
  they answer 503 and send nothing.
- Commands typed in the terminal view still show as command blocks.

## What holds a reply back

Permission prompt:

- A session at a permission prompt (`turn_state.phase` is `needs_input`) takes no input.
- Nothing is sent while the prompt lasts.
- The edge lists sessions again after each send, so it sees a prompt that opened meanwhile.
- For Claude, the daemon enforces the prompt wait.
- For native Codex, the wait is best effort from the edge's latest listing.
- A Codex reply that lands while an approval is open arrives as input.
- It does not answer the approval.

Busy terminal draft or blocked agent:

- A `composer-not-empty` or `agent-blocked` refusal delivered nothing.
- The edge tries again after a delay.
- The delay doubles from 2 seconds up to 60 seconds.
- Other definite refusals expose Resend and Discard.

## Stale limits

- The normal deadline is 5 minutes after admission or the last explicit resend.
- For Antigravity each observation of `working`, or of `starting` before its startup is ready,
  refreshes that window for the session.
  A long turn can finish without losing queued replies. The edge forgets these observations on restart.
- A reply that met a permission prompt within those 5 minutes may wait up to 15 minutes.
- The 15-minute allowance lives only in the edge process memory.
- An edge restart forgets it.
- An older reply is refused as `outbox-reply-stale`.
- This also applies while the session cannot be listed or claimed.
- A backlog from an outage or upgrade is therefore not delivered on its own.
- A reply held for editing does not expire while held.
- A [maintenance pause](reply-maintenance-pause.md) does not make a reply stale.
  Its deadline starts again when the pause ends.

While Claude compacts:

- Each `claude-compaction-in-progress` refusal restarts the 5-minute deadline for the session's queue.
  This survives an edge restart.
- The refused reply is retried for up to 30 minutes from its first such refusal. An edge restart does not
  extend this. Past it, the reply is refused as `outbox-compaction-retry-exhausted`.
- Later replies keep their order. Their deadline stops restarting 30 minutes after admission or their last
  explicit resend.
- The host can hold one attempt for about a minute. After 1 second the edge goes on to other sessions, so
  only the compacting session waits.
- At most 8 attempts are open at once. A reply for a further session goes out when one ends.
- If the host stops answering, the 5-minute deadline applies again.

## Check and resend

The outbox keeps the text and maps the keyed receipt to a delivery state.
A submitted receipt includes any available `delivery_proof`. A queued Claude submission counts as delivered.
Incoming mail, elapsed time and a similar transcript entry cannot turn an unknown attempt into a refusal.

The main button on an unknown reply is **Check and resend**. The browser chains two requests:

1. It settles the receipt, then reads the outbox again.
2. If the reply is now `refused`, it sends one `retry_refused`.
   The refreshed item decides, not the settle response.

The shared client runs one recovery of a reply at a time across all panes.
A reply that stays unknown gets one line on the reason. **Send again anyway** then asks for confirmation
and uses `resend_unconfirmed`. That offer is held in memory, so a reload needs a new check.
The button is only **Check** for an Antigravity `!` reply, a hidden reply and a reply the transcript already proves.

The check calls `POST /api/sessions/:machine/:id/prompt/v2/:requestId/settle` with
`expected_session_incarnation` in the query. The edge checks the principal and write access.
The daemon checks the original launch and claim and never pastes the text again.
It presses Enter at most once, and only when the visible draft reads exactly as the prompt.
Another draft leaves the receipt unknown. Proof of non-delivery requires at least 30 seconds of continuous idle.

An unknown result can stay unknown. Examples are a draft that Claude drew over several rows and
a slash command that ran without a turn. If a check times out, the daemon still finishes it and
a later check reads the result.

A 404 with `prompt-receipt-not-found` keeps the check available. Other 404 responses hide it.
Both keep the text and the unknown state. A user can check a migrated claim even after automatic lookup stops.

**Resend** uses the revision-checked `retry_refused` outbox action.
For an attempted reply, `resend_of` must identify the refused request, including a `prompt-not-delivered` result.
A runtime that rejects the keyed body before dispatch provides proof through `keyed-prompt-unsupported`.
A request ID conflict provides no such proof and permits only **Discard**.

Clients on Salon v0.1.173 or earlier send no `resend_of`:

- The edge accepts the request only when the stored receipt has the outcome `refused`.
- It queues the same intent again, because those clients list only the intents that they created.
- The new attempt still gets a new request ID.
- A `resend_of` that is present and wrong is refused.

After a 409 on **Resend** or **Discard**, the browser reads the outbox again.
A reply that changed shows its new state. An unchanged reply shows the reason for the refusal.

For a request with `resend_of`, the edge consumes the refusal and admits a new intent in one transaction.
The extension input key and prior intent IDs follow the successor. Each receipt ID still identifies one request.
The dispatcher assigns a new request ID. No unkeyed send follows a failed check or resend.
A reply refused before its first claim has no request ID and can return to the queue directly.

`resend_unconfirmed` is the only outbox action that sends an unknown reply again without proof.
The delivery may then arrive twice, so the edge never starts it on its own. The action requires:

- `confirm_duplicate: true`, which states that the user accepted a possible duplicate;
- `resend_of` with the unknown request, the item revision and the live incarnation;
- an inconclusive settle, or the edge answers 409 `outbox-settle-required`.

A settle is inconclusive when the daemon answers and the reply is still unknown, or when it answers 404.
A timeout, a transport failure, a malformed answer and an incarnation conflict do not count.
Each new settle withdraws the earlier result, and only the latest settle can set it again.

The edge retires the unknown reply, admits its successor and records the confirmation in one transaction.
A proven resend keeps the original's refused receipt, such as `prompt-not-delivered`, and has no row
in `outbox_confirmed_resends`, while a user-confirmed resend always has one.
The successor joins the end of the queue. An unconfirmed Antigravity `!` reply is refused with
`outbox-shell-resend-unavailable`, because its command may have run.

An unknown attempt pauses later items for up to 2 minutes. **Continue queue** releases the pause.
Only **Discard** removes the saved unknown reply. Neither action establishes delivery.

## Restart behavior

| Durable state at restart | Recovery |
| --- | --- |
| Waiting, unclaimed | Reload in queue order, revalidate ownership and incarnation, then send within the age limit. |
| Claimed or sending, with or without a known POST | Mark uncertain and GET the original receipt. Never dispatch that claim again. |
| Retired with a scheduled check | Resume at the saved due time with the remaining checks. |
| Submitted or command-dispatched | Keep terminal evidence. Never resend. |
| Definite refusal | Keep the refusal. Only the automatic draft and compaction retries, or an explicit resend, make a new attempt. |
| Cancelled or pruned terminal row | A retained tombstone or attempt record answers late admissions without recreating input. |

- Retirements from before automatic recovery lack the original lookup metadata and stay unscheduled.
  Attempts marked `pre-queue-upgrade` and attempts without a saved receipt also skip automatic recovery.
- Attempt identities and cancellation fences outlive visible-row pruning.
- They do not expire while their admission IDs can be replayed.
- When the session incarnation is replaced, waiting items are retired.
- Their attempts stay as history and are never retargeted.
- The [archive and delete lifecycle fences][lifecycle] block new admissions and claims.

## Labels in the conversation

Shown by [SharedOutgoingReplies](../packages/ui/src/SharedOutgoingReplies.tsx):

| Label or action | Meaning |
| --- | --- |
| Sending… | The reply is waiting or in flight. |
| Waiting for Claude to finish compacting | The edge retries while Claude compacts, for up to 30 minutes. |
| No badge | The session accepted the reply. Its transcript turn replaces the bubble. |
| Not delivered | A reason and recovery actions follow. |
| Unknown | **Check and resend** settles the original attempt and resends a proven refusal. |
| Send again anyway | Resends without proof after a check that could not decide and a confirmation. |
| Cancel | Takes back a reply that the edge has not claimed. It is never sent. |
| Cancel requested, Edit requested | Claude is compacting and an attempt is open. The reply is taken back if that attempt is refused. |
| Too late to take this reply back | Claude accepted the reply before the request took effect. |
| Edit | Takes the reply back in the same way and puts its text in the composer. |
| Taken back for editing | The reply was not sent. **Edit** opens it in the composer and **Discard** deletes it. |
| Release hold | Releases an edit hold that pauses the queue. |
| Continue queue | Releases the pause behind an unconfirmed attempt. |

Claude can write a reply's transcript turn before the send is acknowledged. While the reply is still
sending, its row is hidden when exactly one new user turn that names no request matches it, and no other
open reply could own that turn. This changes the display only. If the reply ends **Not delivered** or
**Unknown**, its row returns with its text and actions.

## Replies of a removed session

A session can be deleted outside Salon, for example with `agent-session delete`. Its conversation then goes away.
[LostReplies](../packages/ui/src/LostReplies.tsx) shows a notice above the sessions for each reply from this
device that was not confirmed.

| Reply | Notice |
| --- | --- |
| Cancelled by the edge as `outbox-session-changed`, or refused after the removal | Not delivered |
| Unknown, sent without an answer from the edge, or sending with a stored `pending` receipt | It may have arrived |
| Waiting, or sending without a receipt | None until the edge decides. The client keeps reading the outbox. |
| Submitted, cancelled by the user, or shown as **Not delivered** before the removal | None |

- A session counts as removed when a successful list from its machine lacks it and an earlier list had it.
  An unreachable machine proves nothing.
- The client reads the outbox before it records the removal. If the read fails, the next list tries again.
- The deletion also removes the daemon's receipts. The edge can then never decide an attempt with a `pending` receipt,
  so the client stops reading for it.
- The journal keeps the session title and the removal, so the notice survives a reload.
- **Copy** copies the text. **Dismiss** removes the notice on this device. Nothing is sent again.

[prompt]: https://github.com/sympoies/nils-cli/blob/afe628975aec397c39f9b8024763e384736a8d52/crates/agent-session/docs/specs/serve-prompt-v1.md
[lifecycle]: outbox-lifecycle-recovery.md
