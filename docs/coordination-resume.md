# Coordination resume relay

The edge core relays authenticated resume checks and creates for a managed caller.

- This contract requires matching origin and target daemon support.
- Package fixtures do not establish deployed Console or real-provider acceptance.
- Operator repairs for ownership grants live in [Operator runbooks](operator-runbooks.md).

## Read-only check

The origin sends `POST /api/coordination/resume-preflight/v1` with its configured relay
bearer and this body:

```json
{
  "source_session_id": "caller-session",
  "source_incarnation": "caller-incarnation",
  "machine": "target",
  "session": {
    "agent": "claude",
    "resume": "a18a563c-3913-4f21-a82a-7ca859b94a04",
    "account": "work"
  }
}
```

Request:

- `machine` defaults to the authenticated relay machine.
- The session may also include `cwd`, `agent_profile` and `agent_args`.
- `agent_args` accepts only the agent options listed in
  [`agentArgs.ts`](../packages/edge/src/agentArgs.ts), as every session create does. Anything
  else is `invalid-request`.
- The target owns provider and profile admission.
- Other check fields are rejected, including prompts, owner selection and operation identifiers.

Edge checks:

- The edge verifies the caller's exact existing ownership grant.
- It verifies the owner's machine access and provider-history access.
- Existing provider ownership must match.
- Unclaimed provider history requires the existing `provider_import` permission.
- A conversation another principal's session grant names is refused, even with
  `provider_import`. Its grant holder and its registered provider owner are
  unaffected.
- The check never claims a grant or advances an incarnation.
- Only `session` is sent to target `POST /resume-preflight/v1`.
- It uses the target's configured daemon credential.

Success:

- HTTP 200 with schema `cli.agent-session.resume-preflight.v1` and `ok: true`.
- Data contains `agent`, `provider_session_id`, `machine` and a nonempty `account`.
- These values must match the request and selected target.
- An optional additive `history_scope` (`account` or `shared`) is accepted and kept under the same v1 schema.
- Filesystem paths, history content and arbitrary upstream fields are not returned.

Errors:

- Errors use the same schema with `ok: false`.
- Target admission codes are kept with `error.details.session_created: false` and `safe_to_retry: false`.
- That includes account-transition recovery refusal.
- Unsupported, malformed or missing target capability is `resume-unsupported`.
- Unavailable transport is `resume-preflight-unavailable`.
- An account the edge's [session account check](package-boundary.md#session-account-check) refuses is
  `409 resume-account-mismatch`.
- Authentication and ownership failures keep their own codes.
- No check creates an operation, session, prompt or receipt.

## Owned creation

- The existing `POST /api/coordination/sessions/v1` request carries `session.resume` through
  ordinary owned creation.
- The edge assigns a new managed session ID.
- It sends resumed creates only to target `POST /sessions/resume/v1`.
- It keeps account, workspace, authenticated origin, lineage, role, work references, title
  mode, prompt and ordinary provider arguments.
- The successful response must confirm the requested provider conversation before ownership is claimed.

A managed start can include `session.replaces` to name a session the caller owns on the destination.
See [Replace a session at capacity](service-console-starts.md#replace-a-session-at-capacity).

### Select an Antigravity account on a fresh create

Check `data.machines[].capabilities.agy_create_account` in `GET /api/sessions` for the target.
Only `true` indicates support. Send `{"agent":"agy","account":"example"}` as the session.
Omit `account` to use the default login. Account selection excludes resume and provider-specific account fields.

The edge checks the target again before dispatch. If support is absent, it returns
`409 agy-account-unsupported` without starting a session. The daemon can still refuse a specific login.

### Preserve explicit account consent

- A resumed create may include the optional boolean `session.resume_account_explicit`.
- The origin derives it from the original account request.
- It does so before inserting the preflight-resolved account pin.
- The relay keeps `true` and `false` unchanged.
- It never infers consent from the resolved `account` pin.
- The target checks the account pin separately.
- The target uses this flag to tell deliberate cancellation consent from a resolved execution
  account when an account transition appears later.
- Omission stays omitted for compatible clients.
- Non-booleans (including `null`) are rejected before target I/O.
- A present flag without `session.resume` is also rejected before target I/O.
- This create-only field is excluded from the read-only preflight contract.

### Retain creation safeguards

- Existing provider ownership rules, including the session-grant refusal above, and
  provider mutation serialization apply.
- Terminal pre-create refusal codes and their no-create/no-retry details survive this hop.
- Missing or unsupported endpoints refuse.
- They never fall back to legacy `/sessions` or provider-import creation.

## Start a prepared move

The edge relays a prepared cross-host move under the frozen [start contract][move-start]
and its [transport supplement][move-transport].

Configuration:

- The routes exist only when the operator sets `AGENT_CONSOLE_RESUME_MOVE=1`.
- Without it they return 404.
- The destination machine also needs its own `AGENT_CONSOLE_COORDINATION_RELAYS` entry.
- The relay sends that entry's ingress token to the destination.
- The relay pins each move receipt to that configured machine name.
- The destination itself enforces its signer identity.

Routes:

- `GET /api/coordination/resume-move/v1` is the origin capability handshake.
  - It takes no query, body, relay-token header or binding header.
  - It answers with the authenticated origin machine and the capability `resume-move-start/v1`.
- `POST /api/coordination/resume-move/v1` starts the move.
  - It uses the v1.1 request shape and the same `agent-session.console-resume-move.v1` schema version.
  - The `caller` object contains exactly `session_id` and `session_incarnation`.
  - The relay refuses `caller.owner` with `resume-move-binding-mismatch` before contacting the destination.

Destination checks:

- For each operation the relay asks the pinned destination's `GET /sessions`.
- It looks for the `resume_move_start_v1` capability and the matching machine name.
- It never reuses a positive answer, follows a redirect or falls back to another route.
- The status read and the start POST send the machine bearer, the ingress token and a relay-built binding header.
- The binding header scope is `read` or `start`.
- The relay derives the owner in that header from the exact caller grant.

Receipt digest:

- The relay's SHA-256 receipt digest covers `machine`, `caller.session_id` and `caller.session_incarnation`.
- It also covers the five `session` members `move_id`, `agent`, `resume`, `account` and `cwd`.
- The relay correlates `operation_id` separately from the digest.

Dispatch:

- Before the first start the relay reads the move status.
- Only a staged move with a fresh proof is forwarded, once, under the durable dispatch fence.
- Other observations refuse without reserving the move.
- Each of these maps to the frozen refusal code: an expired proof, a prepared move or a missing
  proof, an unverified proof, an admitted writer, an existing session and an aborted move.
- After a start may have been dispatched, only a durable `created` or `aborted_no_writer` status resolves the outcome.
- Anything else stays unknown, and the start is never forwarded again.

## Recover a stale mailbox ownership binding

### Continuity evidence

An authenticated running-session snapshot may include `provider_continuity`:

- Schema `agent-session.provider-continuity.v1`, a provider, and up to 16 ordered links.
- Each link records `kind` (`clear`, `restart`, or `resume`), `from_incarnation`,
  `to_incarnation`, `from_conversation`, `to_conversation`, and `at_epoch`.
- Clear changes the conversation; restart and resume keep it.
- Adjacent endpoints must match.
- Times are Unix seconds from 0 through 2^53 - 1 and cannot decrease.
- Identifiers must be nonblank, control-free strings of at most 256 UTF-8 bytes.
- Once an incarnation or conversation is replaced, it cannot return later in the chain.
- A link must change at least one of these values.
- The last endpoint must match the current incarnation.
- The snapshot's resume metadata must name the chain's provider and that endpoint's conversation.
  A chain without both is ignored.
- Only daemon-performed lifecycle operations on the same managed session supply this evidence.

### Automatic advance

- The chain must include the granted conversation at or before the granted incarnation
  and continue without gaps to the current snapshot.
- Then the relay atomically advances both values for the same owner and selectors.
- The same write records the owner's provider ownership of the new conversation, so a later
  `import-owner --repair-session` can start from it.
- When the conversation changes and another principal owns the new one, or has a session grant
  that names it, the grant keeps its earlier values. The session stays usable in the same
  incarnation. A restart is then refused, and `import-owner --repair-session` refuses that
  conversation too. A later clear to a conversation nobody else holds lets the grant advance.
- A restart that keeps the conversation still advances. It records no provider ownership when
  another principal holds that conversation.
- Mailbox routes, peer discovery and the relay board read (`GET /api/coordination/board/v1`)
  check the caller's own machine snapshot.
- The owner's session list checks the listed snapshot.
- A clear that keeps the incarnation advances the granted conversation at the next of these reads.
  If the chain does not prove that change, the grant stays as it is and the session stays usable.
- The chain keeps only its newest 16 links. If enough clears happen without such a read, it no longer
  holds the granted conversation, and the next restart is refused until a maintainer repairs the grant.
- If a clear changes the conversation and a resume updates only the granted incarnation,
  refresh the owner's session list after the next resume. The read repairs the grant automatically
  while the chain still contains both values in order.
- The session list never returns `provider_continuity`.
- Missing, malformed, inconsistent, or stale evidence is ignored.
- The existing refusal and recovery procedure still apply.

### Stale binding exclusion

Peer discovery (`GET /api/coordination/peers/v1`) returns authorized current identities in
`peers` and a separate `excluded` array.
A running recipient whose incarnation changed, and whose provider conversation differs from its
durable ownership binding, appears as:

```json
{
  "machine": "target",
  "session_id": "recipient-session",
  "reason": "ownership-binding-stale"
}
```

- This record is an exclusion, not permission to send.
- Discovery includes it only when the existing owner's machine access and the sender's
  messaging policy allow visibility.
- It contains no provider conversation, incarnation, credential or session content.
- Other ownership exclusions stay omitted.
- An empty `excluded` array means none of these stale bindings were visible.
- Message delivery still refuses an unproven incarnation.

### Manual repair

The relay adds no endpoint or automatic re-bind for this case.
A maintainer can repair the binding with the `import-owner` command:

- [Re-bind through the existing owner maintenance command][rebind]
- [Choose between repair and claim](operator-runbooks.md#choose-between-repair-and-claim)
- [Repair a stale session grant](operator-runbooks.md#repair-a-stale-session-grant)
- [Revoke one session grant](operator-runbooks.md#revoke-one-session-grant)
- [Clean up deleted session grants](operator-runbooks.md#clean-up-deleted-session-grants)
- [Repair one unowned session](operator-runbooks.md#repair-one-unowned-session)

[rebind]: operator-runbooks.md#re-bind-through-the-existing-owner-maintenance-command
[move-start]: https://github.com/sympoies/nils-cli/blob/77a6e22bd3a524716f24d81b243f95b0f8bf11f0/crates/agent-session/docs/specs/console-resume-move-v1.md
[move-transport]: https://github.com/sympoies/nils-cli/blob/77a6e22bd3a524716f24d81b243f95b0f8bf11f0/crates/agent-session/docs/specs/console-resume-move-transport-v1.md

## Exclude a rejected message

A rejection alone cannot prove that a delayed copy will never arrive.
For same-owner sends to `POST /api/coordination/relay/v1`, the relay keeps the send error code.
When the recipient check fails before ingress, it adds
`error.details.stage` set to `pre-ingress` and a reason.

| Send error | `error.details.reason` |
| --- | --- |
| `message-not-found` | `recipient-unknown` |
| `session-incarnation-conflict` | `recipient-restarted` |
| `remote-messaging-unsupported` for the exact stopped incarnation | `recipient-retired` |

Source failures, cross-owner sends and wake-status checks carry no recipient details.
The original sender's daemon can request proof with `POST /api/coordination/exclude/v1`
using its relay bearer. It sends only the following fields.

- `schema_version` is `agent-session.remote-exclusion.v1`.
- `message_id`, `created_at_epoch` and `expires_at_epoch` come from the original envelope.
- `from` and `to` each contain the original `machine`, `session_id` and `session_incarnation`.
- `envelope_sha256` is the original envelope digest in 64 lowercase hexadecimal characters.

The relay requires a live sender on the authenticated machine.
Both stored grants must match the original incarnations and name the same owner with access to both machines.
The relay rechecks both grants after looking up the sender and never advances either grant.
A missing row, a different owner, a changed incarnation or lost access stops the request before forwarding.

The original recipient can be absent from the session list.
The relay forwards the unchanged request to `POST /coordination/messages/exclude/v1` on the original machine
with the machine bearer and ingress token.
The receiver decides expiry so it can replay a saved result even after expiry.

A 200 response can mean either exclusion or prior delivery.
The relay checks the `agent-session.remote-exclusion-receipt.v1` schema, all six original binding fields
and the persistence time (`persisted_at_epoch`).

| State | Reason | `retain_until_epoch` |
| --- | --- | --- |
| `excluded` | `recipient-retired` or `recipient-unknown` | 24 hours after expiry |
| `delivered` | `already-delivered` | `null` |

Only `excluded` proves the original can no longer arrive.
The relay never selects or sends to a successor.

- For [known refusals][exclusion-contract], the relay preserves the status and code and supplies its own message.
  For `remote-exclusion-ineligible` it also returns the reason, such as `coverage-gap` or `recipient-active`.
- An older destination that answers 404 or 405 yields 422 `retarget-unsupported`.
- A timeout, lost response, invalid receipt or unknown refusal yields 502 `exclusion-unknown`.
  Repeat the identical request to recover a saved result.

[exclusion-contract]: https://github.com/sympoies/nils-cli/issues/4355#issuecomment-8156562248

## Wake status

After a message is delivered, its sender can ask whether the recipient was woken.
The sender's daemon sends `POST /api/coordination/wake-status/v1` with its relay bearer:

```json
{
  "message_id": "7f502746-1a36-45b6-83aa-484f370e280a",
  "from": { "machine": "origin", "session_id": "sender", "session_incarnation": "sender-incarnation" },
  "to": { "machine": "target", "session_id": "recipient", "session_incarnation": "recipient-incarnation" }
}
```

- `from.machine` must be the authenticated relay machine.
- The edge applies the same sender and recipient checks as a send. A refusal has the same
  status and error, and the recipient daemon is not asked about the message.
- The edge forwards the same three fields to the target's
  `POST /coordination/messages/wake-status/v1`.
- The response repeats the three fields and adds `wake` with `state`, `reason` and `detail`.
- Only codes from the [wake status contract][wake-status] are returned. An unknown detail becomes
  null. Other fields are dropped.

When the wake result is not known, the response is HTTP 200 with state `unavailable`:

- `wake-status-unsupported`: the target daemon does not have the route.
- `wake-status-unavailable`: the target is unreachable, does not answer within three seconds,
  refuses the lookup, or returns an unknown state or a different message or address.
  An unknown message gives this result too.

[wake-status]: https://github.com/sympoies/nils-cli/blob/73adabcd238149d5aedd79491c96aee26eb8a448/crates/agent-session/docs/specs/coordination-federation-v1.md#wake-status

## Transfer mail from a stopped session

A stopped session can still hold unread mail that its successor needs. It has no ready broker,
so the relay refuses its ordinary messages with `remote-messaging-unsupported`. Its daemon sends
a separate envelope to the same route, `POST /api/coordination/relay/v1`, with schema
`agent-session.remote-transfer.v1`.

Envelope:

- It has the same fields and limits as `agent-session.remote-message.v2`.
- `forwarding` is required. Its last hop must match the envelope's `from` and `to`.
- `from` must be a session, not a service. `expect_label` is not accepted.

Source checks, which replace the ready-broker check for this schema only:

- `from.machine` must be the authenticated relay machine.
- The ownership grant must name exactly `from.session_incarnation`. A transfer never advances
  the source grant.
- A fresh snapshot from the source machine must list the session with the same incarnation,
  `status` exactly `stopped`, and `coordination_available` not `true`.
- The source daemon must support remote messaging, and the session's coordination mode must be
  `advisory` or `enforce`.

Recipient checks:

- The recipient must pass every check of an ordinary message, including a ready broker.
- It must have the same owner as the source. Cross-owner messaging rules do not apply.

The relay checks the source grant and owner again immediately before it submits. It forwards the
envelope unchanged and returns the usual delivery receipt.

These refusals send nothing to the destination:

| Case | Status and code |
| --- | --- |
| Invalid envelope, or `forwarding` missing | 400 `remote-message-invalid` |
| `from.machine` is not the relay's machine | 403 `origin-forbidden` |
| No ownership grant for the source | 403 `ownership-unknown` |
| Recipient has another owner | 403 `principal-forbidden` |
| Source missing from the snapshot | 404 `message-not-found` |
| Grant or snapshot has another incarnation | 409 `session-incarnation-conflict` |
| Source is not proven stopped | 409 `transfer-source-not-stopped` |
| Source daemon or coordination mode unsupported | 422 `remote-messaging-unsupported` |
| Source snapshot unavailable | 503 `remote-messaging-unavailable` |

Other refusals and the `delivery-unknown` result are the same as for an ordinary message.

Limits:

- The relay cannot stop the source from being resumed after the check. The source daemon must
  hold its own guard during the transfer and keep the original until it has a delivery receipt.
- If the source was resumed and stopped again before its grant advanced, the transfer is refused.
  Use the [manual repair](#manual-repair).
- The destination daemon must also accept this schema.

## Attested Console roots

Configuration:

- Attested creation is off by default.
- Enable `AGENT_CONSOLE_ATTESTED_CREATE=1` only after all target daemons support attested admission.
- Configure `AGENT_CONSOLE_ATTESTED_CREATE_GRANTS` as a JSON array of objects.
- Each object contains `machine`, `session_id`, and `role` (which must be `steward`).
- Each grant names an origin relay and caller session.
- Every request also checks the caller's live incarnation.
- Removing a grant revokes it on the next request.

Credentials:

- Configure `AGENT_CONSOLE_ATTESTED_CREATE_CREDENTIALS` as a JSON object.
- It maps each destination machine to its dedicated credential.
- Each destination needs a distinct credential.
- It is separate from machine, relay, ingress, and browser credentials.
- Configure the matching `AGENT_SESSION_CONSOLE_ATTESTED_CREATE_TOKEN` on the destination daemon.
- Restart that daemon after rotation.
- Protect both hops with HTTPS.
- Loopback HTTP is supported for local fixtures.

Dispatch:

- The authenticated capability endpoint is `GET /api/coordination/attested-create/v1`.
- The relay sends an attested create once.
- It verifies the returned identity and context before claiming ownership.
- It keeps a durable destination-and-ID fence.
- Definitive typed 4xx refusals are recorded and replayed on an exact retry.
- So is a 415 reported as `console-create-attestation-unavailable`.
- A 5xx, a 408, 425 or 429, a transport failure, a timeout or a malformed reply stays unconfirmed.

Exact retry:

- An exact retry reads the pinned destination once the first request has settled.
- It sends no other create.
- It claims ownership only for a record with the exact ID, role and attested context.
- It also requires that the fence row belongs to that operation.
- The relay never falls back to ordinary creation.
- A 408, 425 or 429 may arrive before the destination creates a record.
- Then the exact retry reads and returns unavailable.
- A new operation for the same managed ID returns 409.
- The operation stays unconfirmed.
- Making this case retryable requires destination-side idempotency.
- That needs operation-ID proof in a later contract revision.

Limits:

- Reconciliation depends on one relay per destination credential and a durable fence store.
- It also depends on a destination that reserves the attested initiator.
- A compromised credential, a second relay or a lost fence store is outside this proof.
- Operator repair is then required.
- A fence store created more than 60 seconds after the operation was minted refuses to reconcile.
- It also refuses to dispatch again.
- Within that 60-second skew window, a replacement store can dispatch again.
- The operation ID timestamp is the only clock.
- A conforming destination rejects the duplicate managed ID.
- Removing a grant takes effect after the relay restarts.
- The grant and credential environment variables are validated at startup even when the capability is off.

## Console succession stop

Succession stop relays a fenced stop of a successor's predecessor under one Console owner.
It follows the frozen [console succession stop contract][succession-stop].

Configuration:

- The feature is off by default.
- Enable `AGENT_CONSOLE_SUCCESSION_STOP=1` only after every destination daemon supports the contract.
- Set `AGENT_CONSOLE_SUCCESSION_STOP_ISSUER_TOKEN` to a dedicated bearer of at least 32 bytes.
- It must differ from every machine, relay, ingress, browser and attested-create credential.
- It authorizes only the two grant routes.
- Every other caller is refused before the request is parsed.
- Set `AGENT_CONSOLE_SUCCESSION_STOP_DESTINATIONS` to a JSON array of configured machine names.
- It defaults to empty.
- Listing a machine is an operator assertion that it runs a v1 succession stop destination runtime.
- The relay does not probe it.
- An unlisted machine is only read and never receives a repeat copy.
- Startup fails for an unknown or duplicate name.

Grants:

- The coordinating service registers a grant with `POST /api/coordination/succession-stop-delegations/v1`.
- It withdraws it with `DELETE /api/coordination/succession-stop-delegations/v1/{delegation_id}`.
- Both use the contract's media type.
- The relay derives the owner from its ownership grants.
- It records the grant durably and keeps it after revocation.
- `delegation_id` is the issue idempotency key.
- One active grant may exist for a predecessor tuple.
- The relay reserves each stop `operation_id` globally when it issues a grant, including after revocation.
- Reuse with another tuple is a conflict.
- This keeps the outbox receipt and destination deduplication tied to one operation, not ambiguous IDs.

Stop requests:

- A managed successor stops its predecessor through its source daemon at
  `POST /api/coordination/sessions/{machine}/{id}/stop/v1`.
- It reads the receipt at `GET /api/coordination/sessions/{machine}/{id}/stop/v1/{operation_id}`.
- Each request is checked against the exact caller and predecessor tuples.
- It is also checked against one shared owner and the one active grant bound to that operation.
- The relay checks again before it returns a result.

Claim and fence:

- The relay claims the operation durably before it contacts the destination.
- It uses the operation store beside the outbox.
- A claim is refused while input could still reach the predecessor.
- A verified terminal receipt becomes an admission block for that incarnation.
- That block is kept indefinitely.
- A relay refusal before the claim leaves no operation entry.

Forwarding:

- The relay forwards the exact body bytes once with the destination bearer, its ingress token and a binding.
- It never follows a redirect.
- Only an exact, typed reply bound to the operation is trusted.
- Any other reply leaves the operation unresolved.

Retry:

- An exact retry before the deadline first reads the destination receipt.
- A recorded operation settles from that receipt, and no second stop is sent.
- Only a verified absence of that exact ID, at a destination the operator has listed, permits
  one more copy of the request under the same fence.
- That is safe because the destination deduplicates on the operation ID.
- A failed or malformed read, a retry after the deadline and the internal reconcile never send a stop.

Reconcile:

- At startup and every minute the relay reads every unresolved operation with the internal `reconcile` scope.
- It does so even after revocation.
- A receipt learned after revocation is stored, but never shown to the successor.
- Absence never settles an operation.
- Pending or unknown operations stay unresolved past the deadline.
- The deadline is 24 hours after issuance by the relay clock.

[succession-stop]: https://github.com/sympoies/nils-cli/blob/f723809fe5df744caba335a060c113ceb6c88cbd/crates/agent-session/docs/specs/console-succession-stop-v1.md
