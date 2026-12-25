# Reply steering design

> **Status: not implemented.**
> This is the steering part of the design for [#433][issue].
> Current behavior is documented in [Reply delivery](../reply-delivery.md).
>
> Shipped from the original design:
>
> - The durable edge-owned waiting queue with FIFO order and one dispatcher per target.
> - Server queue operations `hold`, `release_hold`, `edit`, `cancel` and `move_before`.
> - At-most-once claims, receipt lookup and the unconfirmed-attempt queue release.
> - Immediate dispatch with `require_idle: false`, the prompt wait and the stale limits.
>
> Not shipped:
>
> - **Steer now**, the `queue` or `steer` action field and every runtime steer contract.
> - The Send/Queue button switch and the Ctrl+Enter steer shortcut.
> - The composer **Queued (count)** list with Edit, Cancel and Move controls.
> - **Resume queue**, and the **Syncing**, **Checking delivery** and **Not delivered** statuses as described here.
> - See [Reply delivery](../reply-delivery.md) for the current **Check and resend** and **Resend** actions.

## Decision and example

Decision:

- Extend the existing durable edge outbox with an editable waiting queue.
- While a turn is running, default to **Queue**.
- Offer **Steer now** as an explicit alternative.
- Offer it only when the exact runtime supports acknowledged same-turn input.
- An unsupported steer becomes Queue before provider dispatch.
- The runtime owns provider admission and receipts.
- The runtime does not own a second editable queue.

Example:

- Queue “Add a regression test” while an agent works.
- It stays on the server and can be edited or cancelled from another client.
- “Use the smaller fixture instead” can explicitly steer the running turn on a capable runtime.
- Once either reply is claimed for dispatch, it cannot be edited or retracted.
- An unconfirmed result never creates another send automatically.

Guarantee:

- The guarantee is **at-most-once dispatch per attempt**, including across edge and daemon restarts.
- It is not guaranteed delivery, model consumption or exactly-once execution.
- A definite pre-delivery refusal permits a new attempt.
- An unknown attempt is never sent again automatically.
- The user can create a fresh attempt with **Resend**.
- This distinction follows the [prompt contract][prompt] and the [Resend behavior][resend].

## Baseline at design time

Source findings, not live provider or device acceptance:

- Salon baseline commit: `cf813ab5d0e62d4d2e8ec0e04d91b0e9193353d0`.
- nils-cli baseline commit: `8783300d30d4d339495a675ad9f1b03a29da1065`.
- Provider documentation was checked on 2026-11-13.

Findings at that baseline:

- [ConversationComposer](../../packages/ui/src/ConversationComposer.tsx) sends new
  supported-provider replies through `SharedOutboxClient.enqueue`, including voice submissions.
- Desktop Enter submits. Shift+Enter and phone Enter keep newline behavior.
- A busy session still admits a reply.
- [SharedOutboxClient](../../packages/ui/src/sharedOutboxClient.ts) journals local admissions
  in IndexedDB before network I/O.
- It reuses their immutable IDs and refreshes server revisions.
- Codex history can hand over an echo by accepted request identity and its edge intent association.
- The client does not dispatch input.
- [OutboxStore](../../packages/edge/src/outboxStore.ts) already uses durable SQLite transactions,
  item revisions, attempt records and cancellation tombstones.
- New rows opt into native handoff.
- Only definite refusals have Retry/Discard.
- The `queued` label then did not promise an editable idle queue.
- [SharedOutboxDispatcher](../../packages/edge/src/sharedOutbox.ts) claims before POST.
- It submits with `require_idle: false` and recovers uncertain claims with receipt GETs.
- It deliberately does not wait for an idle turn.
- [ConversationOutbox](../../packages/ui/src/conversationOutbox.ts) keeps the older
  browser-local queue, grace period, Codex idle guard and receipt lookup.
- The composer still services retained rows.
- Migration must retire its dispatch owner, not copy those rows into another active sender.

## Provider support and fallback

What steering means:

- Steering is acknowledged input to the particular running turn, without interrupting it.
- Acceptance does not mean the model has already read it.
- A busy native handoff and a provider's own queue are different guarantees.

| Runtime | Evidence | Proposed Salon behavior |
| --- | --- | --- |
| Managed Codex app-server | Official [app-server docs][codex] define `turn/steer`, matching `expectedTurnId`, and a returned accepted turn ID. The runtime already uses this for [mailbox notices][mailbox]. | Enable after the owner-prompt adapter and request-bound receipt proof are implemented and accepted. |
| Claude terminal | [Interactive-mode docs][claude] describe queued messages entering at tool boundaries or after a turn. The [current daemon contract][prompt] acknowledges a new turn or a newly observed exact queued entry. | Queue only. Existing queue acknowledgment does not prove steering into a specific active turn. |
| Raw, imported, unsupported or unobservable runtime | No demonstrated request-bound same-turn acknowledgment in the audited owner-prompt path. | Queue if safe idle delivery is supported; otherwise keep the reply locally and explain that sending is unavailable. |

Codex:

- Codex owner prompts use `turn/start` for [native busy replies][native].
- They do not use the strict steer operation.
- The mailbox implementation shows a transport building block.
- It is not an owner-prompt API that already exists.
- Do not infer capability from the provider name, a version number alone or a text hint.
- Expose capability for the exact live incarnation, control connection and turn.

Claude:

- Claude's terminal queue can affect the current turn.
- Its current receipt cannot promise which turn consumed a particular item.
- This design does not switch Claude harnesses.
- It does not synthesize Ctrl+Enter, Escape or interrupt keys.
- Those transports need separate evidence before they can advertise steer.

Fallback:

- If support is absent at admission, persist the same intent as Queue.
- Show “Queued: steering is unavailable.”
- Do the same if the target turn ends or capability changes before dispatch.
- The strict runtime route may return a durable **definite non-delivery** refusal for a lost
  turn or unsupported steer.
- Then keep that attempt and convert the item to Queue in one transaction.
- After any possible dispatch, timeout, malformed acknowledgment or unknown receipt, do not
  fall back to Queue.
- Keep the exact attempt for read-only lookup.
- A generic provider error is not proof of non-delivery.
- Real draft, authorization, account and attention refusals stay visible refusals.
- They are not automatic fallback.

## Steering in the queue

Item fields the design adds:

- Each item stores an immutable admission ID and admission fingerprint.
- It also stores current text, chosen action (`queue` or `steer`) and effective action.
- It keeps a stable ordering key, item revision and target identity.
- Separate immutable dispatch attempts keep request IDs, payload fingerprints and receipts.
- The admission fingerprint stays unchanged after editing.
- A delayed original PUT therefore returns the current item instead of restoring old text.
- Include the original action in that fingerprint.

Mutations:

- Queue admission has no provider attempt.
- An atomic revision-checked mutation can also promote an unclaimed item to Steer.
- Reuse existing capacity limits.
- Reject overflow without clearing the local draft.

Ordering:

- A separate, deliberate Steer can overtake waiting items when its runtime fences permit.
- It never retries or resolves an unknown attempt.
- Explain this ordering choice in the action menu.
- Waiting Queue items count as pending work for the [lifecycle fences][lifecycle].

## Composer on desktop and phone

Main button and menu:

- When idle with no queued items, the main button says **Send**.
- During work or with a waiting backlog, it says **Queue**.
- The action menu offers **Steer now** only when currently supported.
- Its explanation says it can overtake queued work.
- If readiness is unknown, keep the draft or admit Queue with “Waiting for session status”.
- Never imply steering support.
- Queue stays the default after using the alternative.
- No new preference setting is needed.

Keyboard and touch:

- On desktop, Enter invokes the displayed default.
- Shift+Enter inserts a newline.
- Ctrl+Enter (Cmd+Enter on macOS) invokes Steer while busy and supported.
- The visible menu provides the same action for discovery and keyboard access.
- An unavailable alternative keeps the draft and announces why.
- It does not send with a different meaning.
- IME composition never submits.
- On phones, Enter stays a newline.
- Phones use the labelled primary button and an adjacent action menu.
- No hover or modifier is required.
- Voice submission uses the displayed default.

Queued list:

- Show a compact **Queued (count)** list above the composer on both layouts.
- Show preview, position and status.
- Server-accepted waiting items appear across clients.
- Device-owned local admissions and echoes do not.
- Offer Edit, Cancel, Move earlier/later and, when supported, Steer now.
- Drag reordering can be added only as a convenience.
- Buttons cover touch and assistive technology.

Editing hold:

- Opening Edit first commits a revision-checked server hold on that item.
- The held head also pauses later Queue items.
- Save updates the same intent and releases the hold.
- Cancel editing releases it without changing text.
- Keep an ordinary composer draft separate.
- A hold survives browser disconnection and server restart.
- Show **Resume queue** to release an abandoned hold explicitly.
- Saving after another client releases it must conflict and keep local edits.
- Do not silently expire a hold and send text while someone is editing it.

Statuses:

- Only acknowledge **Queued** after durable server admission.
- Before that, show **Syncing** and keep the local draft journal.
- Claimed items show **Sending**.
- Confirmed handoffs show **Sent** until transcript handover.
- Unknown items show **Checking delivery** while the transcript is checked.
- Offer **Resend** with a warning that the reply may arrive twice.
- Offer it once the older-page search finishes.
- Do not offer it while transcript candidates stay ambiguous.
- Do not offer it for an attachment-only reply that targets a busy turn.
- Keep those replies checking without Resend.
- Ambiguity keeps blocking Resend even after the bounded check.
- After the bounded check finds no matching turn and these guards clear, show **Not delivered** and **Resend**.

Resend and accessibility:

- Resend submits the original text and attachments as a new request with a new attempt identity.
- A matching transcript turn removes the bubble and Resend.
- Edit and Cancel stay unavailable for the unknown attempt.
- Hide removes only an echo.
- Announce mutations and conflicts.
- Keep focus after reordering.
- Keep actions reachable with the phone keyboard open.

## Existing reply paths and duplicate prevention

One contract:

- Extend the shared outbox, its normalizers, edge routes, dispatcher and renderer as one current contract.
- Stop new browser-local queue admissions and dispatch for these sessions in the same change.
- Keep `conversationOutbox` receipt and transcript reconciliation for already attempted rows.
- Do not add another sender.

Browser-local migration:

- Migrate proven unattempted browser-local rows once through a durable local transfer record.
- Keep their intent IDs and target incarnation.
- A crash repeats the same edge admission ID and never creates a second intent.
- Anything with a dispatch claim, attempt timestamp or ambiguous provenance stays lookup-only
  under its original key.
- Definite refused rows keep Retry/Discard.
- An explicit retry transfers ownership to the shared outbox atomically with a stable ID.
- Do not migrate uncertain text as an unattempted reply.

Existing shared rows:

- Keep attempted payloads and receipts unchanged.
- Convert only proven unclaimed native-handoff rows to the new waiting policy.
- Keep held rows paused.
- Upgrade all edge writers together and invalidate stale client bundles.
- No dual dispatchers, old action aliases or indefinite dual wire forms are part of this proposal.

One intent everywhere:

- All pending, refused and outgoing views render the same intent.
- A definite refusal permits revision-checked Retry with a new attempt.
- An unknown attempt receives only automatic status checks.
- Explicit Resend creates a fresh request with its original payload and a new identity.

Transcript matching:

- Transcript matching can hand over a local echo.
- It cannot automatically authorize a new provider dispatch or manufacture a daemon receipt.
- Keep the existing one-use transcript proof for repeated identical messages and command echoes.
- Keep Codex request/intent identity handover.
- Claude text matches stay display evidence.
- Receipts win over HTTP status alone.

Attachments and commands:

- Attachments keep the current upload paths and target binding.
- Editing can remove or replace references before claim.
- Local filenames and previews stay local metadata.
- No upload or queue text is copied to logs or public evidence.
- Queued commands stay subject to the runtime command guard and cannot steer.
- The [proposed explicit command-intent contract][intent] is a separate dependency.
- Keep text/command intent distinct from queue/steer delivery policy.
- Migrate its agreed callers together when that contract lands.

## Runtime contract deltas

These are proposed nils-cli changes, not current API claims:

1. Expose per-session reply delivery capability and an opaque active-turn steer
   target in the existing session projection.
   - Bind it to exact runtime, conversation and account identity.
   - Invalidate it on replacement or lost control.
   - Expose a monotonic idle-ready boundary only after trustworthy provider/composer admission checks.
   - Consuming it permits one guarded queued attempt.
   - The next attempt needs renewed readiness, not a repeated stale snapshot.
2. Extend guarded `prompt/v2` submission with an expected idle-ready boundary for queue callers.
   - Validate and durably consume it under the runtime claim fence before input.
   - Busy or stale-boundary rejection is definitely before dispatch.
   - Bind it into the keyed payload fingerprint.
   - Keep ordinary `require_idle` semantics for other current callers.
   - This is an additional queue fence, not a second implementation of idle detection in Salon.
3. Add a strict authenticated `POST /sessions/{id}/prompt/steer/v1` operation.
   - It takes exact text, expected incarnation, request ID and opaque steer target.
   - Resolve the private active turn and use acknowledged Codex `turn/steer`.
   - Reject unsupported transport, stale turn, command input and unsafe admission before
     dispatch with typed refusal receipts.
   - Keep all existing owner, account, lifecycle, quarantine and real-composer protections.
4. Reuse the existing receipt GET and durable claim namespace for both prompt operations.
   - Fingerprint operation kind and exact target along with payload.
   - Changing kind or turn under the same request ID conflicts.
   - Record confirmed delivery kind in receipts.
   - Steering success requires the matching accepted active turn.
   - It must not claim a new turn or merely observe an unrelated hook.
5. Keep request-bound steer proof across restart when the provider supplies it.
   - Missing or ambiguous acceptance stays unknown, with lookup only.
   - Extend current reconciliation without weakening its identity fences.
   - Do not read a queue sighting as same-turn proof.
   - Freeze the exact provider-version support only after schema checks and a disposable live
     acceptance probe.

Change rules:

- Update runtime prompt/observation specs, edge forwarding, shared receipt types, all affected
  request constructors and fixtures together.
- This adds an explicit operation.
- It does not rename `require_idle` or keep a retired contract alive.
- Old claimed attempts stay evidence and are never rewritten as steer or queue attempts.
- The runtime stores no editable idle queue and exposes no raw provider turn IDs.

## Rejected options

| Option | Reason |
| --- | --- |
| Editable queue inside each runtime daemon | Duplicates the existing edge store and spreads multi-client edits, auth and retention across machines. Keep admission near the existing shared UI API. |
| Browser-only queue | Delivery stops when the browser closes; clients disagree on order and cancellation. |
| Provider-native queue as the editable server queue | Handoff already crossed the cancellation boundary; neither current adapter provides safe remote edit/reorder/cancel. |
| Treat `require_idle: false` as Steer | Current native handoff does not guarantee a specific running turn. |
| Default to Steer | Unintentional redirection is costly; Queue keeps an explicit chance to review or cancel. |
| Automatic retry or enqueue after an uncertain steer | The first attempt may have arrived; a new send can duplicate it. |
| Replace the Claude harness in this spike | A separate transport project is unnecessary for a useful durable queue. |

## Ordered implementation issues to file

- The maintainer files these after accepting the design.
- None are created by this spike.
- Runtime items belong in nils-cli; consumer items belong in Salon.

1. **Runtime: queued-input readiness fence.**
   - Specify and implement the incarnation-bound capability, idle-ready boundary, claim
     consumption and receipt fingerprint change.
   - Prove stale snapshots and concurrent consumers cannot submit two Queue items into one idle boundary.
2. **Runtime: strict keyed owner steering.**
   - Implement the Codex steer route, typed non-delivery refusals and request-bound receipt/reconciliation.
   - Verify lost acknowledgments, restart, changed turn/account and duplicate keys.
   - Claude stays Queue-only until a separate adapter proves strict steering.
3. **Salon: durable editable queue and single dispatcher.**
   - Add action/order/hold mutations with revision checks.
   - Keep tombstones and attempt history.
   - Implement guarded FIFO and fallback.
   - Migrate existing local/shared rows without a second sender.
   - Depends on item 1; enabling steer depends on item 2.
4. **Salon: composer choice and queue controls.**
   - Implement the phone/desktop actions, cross-client waiting list, editing hold and accessible ordering.
   - Update pending/refused/unknown views together.
   - Depends on item 3.
5. **Integration: restart and provider acceptance.**
   - Exercise a counting daemon through the real edge API.
   - Cover admission replay, edit/cancel/claim races, crash-before-POST, lost response, late
     receipt, busy retry, stale idle boundary, multi-client order and obsolete incarnation.
   - Then schedule disposable live Codex steering, Claude idle delivery and phone/desktop
     acceptance through the normal test owner.
   - Confirm input arrival as well as at-most-one provider send.

Documentation checks validate this note's structure and links.
They do not prove the proposed protocol, runtime readiness or provider acceptance.

[resend]: https://github.com/sympoies/salon/issues/782
[issue]: https://github.com/sympoies/salon/issues/433
[prompt]: https://github.com/sympoies/nils-cli/blob/8783300d30d4d339495a675ad9f1b03a29da1065/crates/agent-session/docs/specs/serve-prompt-v1.md
[native]: https://github.com/sympoies/nils-cli/blob/8783300d30d4d339495a675ad9f1b03a29da1065/crates/agent-session/docs/specs/native-busy-replies.md
[mailbox]: https://github.com/sympoies/nils-cli/blob/8783300d30d4d339495a675ad9f1b03a29da1065/crates/agent-session/docs/specs/serve-mailbox-automation-v1.md
[intent]: https://github.com/sympoies/nils-cli/blob/8783300d30d4d339495a675ad9f1b03a29da1065/crates/agent-session/docs/specs/owner-prompt-intent.md
[codex]: https://learn.chatgpt.com/docs/app-server#steer-an-active-turn
[claude]: https://code.claude.com/docs/en/interactive-mode#queue-messages-while-claude-works
[lifecycle]: ../outbox-lifecycle-recovery.md
