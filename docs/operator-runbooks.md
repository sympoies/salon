# Operator runbooks

Repair procedures for edge maintainers.
The contracts they protect live in [Coordination resume](coordination-resume.md)
and [Outbox lifecycle recovery](outbox-lifecycle-recovery.md).

## Before you start

- These runbooks use the `import-owner` and `agent-console-outbox-lifecycle` commands.
- Only a maintainer authorized to manage the edge's ownership database runs them.
- Run `import-owner` from the repository root.
- Use the deployment's private edge configuration.
- It includes `AGENT_CONSOLE_MACHINES`, `AGENT_CONSOLE_PRINCIPALS` and `AGENT_CONSOLE_STATE_DB`.
- Keep configuration and identity values out of public logs.
- Run each command with `--check` first, then repeat it without `--check` to apply.

## Re-bind through the existing owner maintenance command

Use the existing scoped `import-owner --claim-session` command.
It re-associates a session with its current conversation.

1. Confirm the existing owner in the edge store.
   Confirm the recipient's current running incarnation in the authenticated daemon inventory.
   Set `OWNER`, `MACHINE`, `SESSION_ID` and `CURRENT_INCARNATION` to those verified values.
2. Check the exact session without committing any ownership changes:

   ```bash
   node --conditions=source packages/edge/scripts/import-owner.ts \
     --principal "$OWNER" --machine "$MACHINE" \
     --claim-session "$SESSION_ID" --expected-incarnation "$CURRENT_INCARNATION" --check
   ```

3. After a successful check, apply the same scoped command without `--check`:

   ```bash
   node --conditions=source packages/edge/scripts/import-owner.ts \
     --principal "$OWNER" --machine "$MACHINE" \
     --claim-session "$SESSION_ID" --expected-incarnation "$CURRENT_INCARNATION"
   ```

4. Repeat authenticated peer discovery.
   The recipient should appear in `peers` and no longer appear in `excluded`.
   Delivery still requires its current incarnation.

What the command checks:

- It verifies machine access, a running session and the exact current incarnation.
- It refuses a session or provider conversation owned by another principal.
- It also refuses a conversation another principal's session grant names, as the changed-conversation repair does.
- The transaction updates only the selected session and its provider ownership.
- It keeps the session's existing dispatcher, launcher, role and tree metadata.
- Check mode rolls the transaction back.
- If the runtime changes or ownership conflicts, stop and inspect the new state before retrying.
- This procedure adds no relay endpoint or automatic re-bind.

## Choose between repair and claim

Use `--repair-session` first:

- Use it when a session's existing grant names an earlier incarnation.
- It writes only that grant.
- It writes only from the old incarnation you name.

Use `--claim-session` when repair does not apply:

- Verify ownership yourself first.
- Examples: a session with no grant, a changed conversation under the same incarnation, or an
  earlier conversation with no recorded owner.
- Claim does not check the old grant state.
- It also records ownership of the current conversation.
- Do not use it to get around a refusal that names another principal.

## Repair a stale session grant

Verify the owner, the stored incarnation and the current running incarnation.
Then run the check:

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --machine "$MACHINE" --repair-session "$SESSION_ID" \
  --expected-old-incarnation "$OLD_INCARNATION" \
  --expected-current-incarnation "$CURRENT_INCARNATION" --check
```

- The output's `change` object shows the old and new incarnation and conversation.
- Repeat without `--check` to apply.
- With only these flags, the session must be unbound or keep its provider conversation.
- The principal must own the current conversation.

### Changed conversation without a continuity chain

This covers a changed conversation that the daemon reports without a continuity chain.
An example is an unreported clear followed by an in-place runtime replacement.
Also name the current conversation. Check first, then repeat without `--check`:

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --machine "$MACHINE" --repair-session "$SESSION_ID" \
  --expected-old-incarnation "$OLD_INCARNATION" \
  --expected-current-incarnation "$CURRENT_INCARNATION" \
  --expected-current-provider-session-id "$CURRENT_CONVERSATION" --check
```

This move requires all of the following:

- the principal owns the session grant at the old incarnation;
- the principal owns the earlier provider conversation;
- the provider is unchanged;
- no other principal owns the new conversation or has a session grant that names it;
- the daemon reports the session running at the named incarnation and conversation.

How it writes:

- The command reads the daemon again just before writing.
- It checks ownership inside the write transaction.
- A refusal changes nothing.
- The move keeps the grant's dispatcher, launcher, role and tree metadata.
- It leaves provider and history grants as they are.
- The owner's next session list records ownership of a new unowned conversation.

Limits:

- The daemon and the ownership store do not share a transaction.
- A runtime that changes after the second read leaves the grant on a superseded incarnation.
- Exact checks refuse that grant.
- The edge never performs this move on its own.
- Only a continuity chain advances a changed conversation automatically.

## Revoke one session grant

An owner database maintainer can withdraw a session grant.
Provider and history grants stay.

- Verify the stored owner, machine, session ID and incarnation.
- First add `--check` to verify the exact grant without committing a change.
- Then repeat without it to revoke.

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --machine "$MACHINE" \
  --revoke-session "$SESSION_ID" --expected-incarnation "$CURRENT_INCARNATION" --check
```

- The command refuses a missing or changed grant.
- Check the store afterward to confirm the grant is absent.
- Revocation removes the live session grant used for new reads and sends through that grant.
- It does not revoke provider or history grants.
- The principal may still read the transcript, resume from history, or create another session
  on the same provider conversation.
- An already-open terminal attachment also stays usable until disconnected.
- Full withdrawal is tracked separately in [#844](https://github.com/sympoies/salon/issues/844).

## Record a missing conversation owner

A conversation can stay without a recorded owner while another principal's session grant names it. Then:

- its History is unavailable;
- a session on it can also leave its principal's session list after a runtime replacement.

Verify independently whose conversation it is. Set `OWNER` to that principal, then check:

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --machine "$MACHINE" \
  --import-provider "$PROVIDER" --provider-session-id "$CURRENT_CONVERSATION" --check
```

- Repeat without `--check` to apply.
- The command records the owner even though another principal's session grant names the conversation.
- It refuses a conversation that already has another owner.
- If the session is still missing from the list, then [repair its session grant](#repair-a-stale-session-grant).

## Clean up deleted session grants

This removes grants whose session records no longer exist on one machine.

Here `--principal` is the principal who holds the grants to remove.
To remove a grant that names another principal's conversation, name the grant's holder.

Cleanup records no owner, and it does not bring back a session that has already left the list.
For that, [record the conversation owner](#record-a-missing-conversation-owner).

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --cleanup-deleted "$MACHINE" --check
```

Check and apply:

- Check mode reports only the numbers examined, eligible and revoked.
- It makes no ownership changes.
- Repeat without `--check` to apply.
- Apply reads a fresh inventory.
- It keeps any grant whose session ID is present.
- That includes stopped sessions and sessions with a different incarnation.

Safety:

- Apply refuses an empty inventory when grants exist.
- A wrong daemon target with a non-empty inventory can still make every grant eligible.
- Run `--check` first and stop if the eligible count is unexpectedly high.
- If cross-owner or role-based messaging rules are configured, back up the access store before applying.

What deletion does:

- Each deletion matches the stored owner, machine, session ID and incarnation.
- Inventory and ownership updates are separate operations.
- A deleted session record restored with the same incarnation between the inventory read and
  deletion can lose its grant.
- Use `--claim-session` to restore the grant for a running session after verifying its identity.
- Deleting the row also removes its dispatcher, launcher and console role.
- `--claim-session` does not restore that metadata.
- Removing an absent middle session can cut a lineage-based cross-owner viewer off from a present child.
- Provider and history grants are kept, as described above.
- Apply commits each grant separately.
- A failure can leave earlier deletions in place.
- Rerunning the command converges on the remaining eligible grants.

## Repair one unowned session

Use this repair for an already-running session that has no owner and no pending claim.

- Automatic recovery of a lost create response requires a durable pending claim.
- It does not claim older unowned sessions from lineage alone.
- Verify the machine, session ID, current incarnation and intended principal independently.
- Then check before applying:

```bash
node --conditions=source packages/edge/scripts/import-owner.ts \
  --principal "$OWNER" --machine "$MACHINE" --repair-unowned "$SESSION_ID" \
  --expected-incarnation "$CURRENT_INCARNATION" --operator "$OPERATOR" --check
```

Apply:

- Repeat without `--check` to claim that session.
- The command refuses an existing owner, a pending claim, a stopped or missing session, or a changed incarnation.
- It runs the same claim, so it also refuses a conversation another principal's session grant names.
- Apply records the operator, principal and exact session identity in the ownership store.
- It does so in the same transaction as the claim.
- Check mode records nothing.
- The operator ID is self-declared.
- Authority comes from the operator's access to the host and ownership store, not from that ID.

Reservations:

- An unresolved attested-create or resume-move reservation of another principal also blocks repair.
- It blocks even after its proof expires.
- Neither reservation has a revoke path.
- An attested create older than 24 hours cannot be settled.
- A resume move whose origin caller grant is gone cannot be settled.
- Operator repair therefore stays refused for that session.
- A reservation for the target principal does not block this operator repair.

From the console API:

- The root principal can start the same audited repair from the console API.
- Send `POST /api/sessions/<machine>/<session>/claim`.
- Pass the exact current incarnation as `expected_session_incarnation`.
- Root's session list marks every session without an ownership row as `unowned`.
- The gap is therefore visible before repairing.
- The claim records the authenticated root principal as the operator.
- It refuses a session that has an owner, a pending claim or a changed runtime, exactly as the command does.

## Enable or disable a host for an account

Host preferences belong to the account, so a change applies on every device. A host
without a stored preference is enabled.

From the console API:

- `GET /api/machine-preferences` lists the granted hosts with `enabled`, `active` and `last_change`.
- `PUT /api/machine-preferences/<machine>` changes one host. Send `enabled` (true or false)
  and a non-empty `reason`.
- Add `initialize_only: true` to set a value only when the account has none.
  - The edge answers 409 when the account already has a value.
  - The edge refuses `initialize_only: true` with `enabled: false`. It answers 400 and
    writes neither a preference nor an audit row.
  - To disable a host, leave `initialize_only` out.

From the edge host, for example when an account cannot sign in to change it:

```bash
agent-console-machine-preferences --db "$STATE_DB" --principal "$PRINCIPAL" --machine "$MACHINE" --enable --reason "$REASON" --actor "$OPERATOR"
```

- Run it as the owner of the state database.
- It applies the change at once. It has no `--check` mode.
- The command refuses a database that the group or others can access.
- The edge creates the database with mode 0600. At startup it removes group and other
  access from an existing database and its `-wal` and `-shm` files.

## Find out why a machine is unavailable

The edge reads the session board of every configured machine about every 30 seconds.
`GET /api/board` lists each machine under `data.board.machines`:

```json
{
  "machine": "example-host",
  "available": false,
  "last_seen_at": "2030-01-01T00:00:00.000Z",
  "failure": { "class": "http-status", "status": 401, "since": "2030-01-01T00:00:30.000Z" }
}
```

- `last_seen_at` is the last good read, or null when there was none.
- `failure` is present only while the last read failed. A good read removes it.
- `failure.since` is when the current run of failures began. Another class or status code
  starts a new run. An edge restart does not.
- `failure.status` is present only for `http-status`.

| `failure.class` | Meaning |
| --- | --- |
| `http-status` | The machine answered with an HTTP status other than 200. With 401, check the operator token in the edge configuration. |
| `timeout` | The full answer did not arrive within 10 seconds. |
| `connection` | The connection could not be opened, or broke before the answer was complete. |
| `response-too-large` | The answer was larger than 4 MiB. |
| `invalid-body` | The answer had HTTP status 200, but its body was not a valid board for this machine. |

- To find a refused token, alert when `status` is 401 and `since` is more than an hour old.
- `available: false` without `failure` means that the last good read is over 90 seconds old,
  that no read has finished yet, or that the edge could not save what it read.
- The edge keeps only the class, the status code and the times. It never stores or logs the
  token, the response body, the URL or the error text.

## Repair one verified completed archive

This repairs one legacy [outbox lifecycle fence](outbox-lifecycle-recovery.md).

Before you start:

- Run the owner-local command as the database owner, with the edge package installed.
- The database, proof file and saved dry-run plan must be private regular files owned by that user (mode 0600).
- Keep their contents local.
- They are operational evidence and must not be committed or posted publicly.

1. Inspect exactly one row:

   ```bash
   agent-console-outbox-lifecycle --db "$STATE_DB" --machine "$MACHINE" --session "$SESSION"
   ```

2. Independently verify that this legacy row belongs to a completed archive.
   - Identify the original request's expected incarnation.
   - Keep its validated daemon acknowledgement.
   - Check that no later operation owns this row.
   - A running session alone, an old reply target or an unrelated archive response does not
     establish this binding.
   - If these facts cannot be verified, stop and leave the fence intact.

3. Create a private JSON proof with this shape.
   All values below are synthetic.
   Use the inspected owner token and the verified original daemon result:

   ```json
   {
     "schema_version": "outbox-archive-proof.v1",
     "machine": "fixture",
     "session_id": "example-session",
     "owner_token": "inspected-token",
     "fenced_incarnation": "earlier-incarnation",
     "verified_completed_archive": true,
     "archive_result": {
       "status": 200,
       "body": {
         "ok": true,
         "data": {
           "archived": {
             "history_id": "example-history",
             "provider": "codex",
             "provider_session_id": "example-thread",
             "cwd": "/work/example",
             "created_at": "2030-01-01T00:00:00Z",
             "updated_at": "2030-01-01T00:00:01Z",
             "archived_at": "2030-01-01T00:00:02Z"
           },
           "deleted": {
             "id": "example-session",
             "deleted": true,
             "killed": true,
             "cleanup_pending": false
           }
         }
       }
     }
   }
   ```

   - The explicit verification is an operator attestation.
   - It binds the row and the original archive request.
   - The command validates the acknowledgement shape, session identity and exact row token.
   - It cannot independently rebuild missing historical provenance.
   - It cannot authenticate a fabricated proof.

4. Save and inspect the dry-run plan.
   It does not assign provenance or release admission:

   ```bash
   umask 077
   agent-console-outbox-lifecycle --db "$STATE_DB" --machine "$MACHINE" --session "$SESSION" \
     --proof-file "$ARCHIVE_PROOF" > "$REPAIR_PLAN"
   ```

5. Apply that exact plan with the unchanged proof:

   ```bash
   agent-console-outbox-lifecycle --db "$STATE_DB" --machine "$MACHINE" --session "$SESSION" \
     --proof-file "$ARCHIVE_PROOF" --apply-plan "$REPAIR_PLAN"
   ```

   - This compare-and-swap only assigns the verified archive incarnation and archive operation
     to the named legacy row.
   - Missing proof, an invalid acknowledgement, changed proof or a changed row refuses repair.
   - Other rows stay untouched.
   - The command cannot repair an uncertain direct DELETE or a new provenance-bearing fence.
   - That includes a new unguarded DELETE with no recorded incarnation.

6. Send a deliberate reply or explicitly Retry through the edge.
   - The edge must independently confirm a different running incarnation.
   - Only then does it release the repaired fence, with another exact-row compare-and-swap.
   - Until that succeeds, admission stays fenced.
   - The repair command submits no reply.
