# Operator runbooks

Repair procedures for edge maintainers.
The contracts they protect live in [Coordination resume](coordination-resume.md)
and [Outbox lifecycle recovery](outbox-lifecycle-recovery.md).

## Before you start

- These runbooks use the `import-owner`, `agent-console-outbox-lifecycle` and `agent-console-outbox-pause` commands.
- Only a maintainer authorized to manage the edge's ownership database runs them.
- Run `import-owner` from the repository root.
- Use the deployment's private edge configuration.
- It includes `AGENT_CONSOLE_MACHINES`, `AGENT_CONSOLE_PRINCIPALS` and `AGENT_CONSOLE_STATE_DB`.
- Keep configuration and identity values out of public logs.
- Run each command with `--check` first, then repeat it without `--check` to apply.
- `--cleanup-deleted` is different: it only reports until you add `--apply`.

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

This removes the session grants of one principal on one machine when the session was deleted.

Here `--principal` is the principal who holds the grants to remove.
To remove a grant that names another principal's conversation, name the grant's holder.

Cleanup records no owner, and it does not bring back a session that has already left the list.
For that, [record the conversation owner](#record-a-missing-conversation-owner).

### Which grants are removed

| Session | Grant |
| --- | --- |
| Live, saved or stopped | stays |
| Replaced by a new runtime under the same session ID | stays |
| Deleted or archived | removed |
| Not proven absent | stays, and the command reports why |

- The daemon keeps a session's record until the session is deleted or archived.
- Archiving keeps the conversation in History, but it removes the session.
- The machine's session board must be enabled, because only the board reports records that it skipped.

### Run the cleanup

1. Report what a cleanup would remove. This changes no grant:

   ```bash
   node --conditions=source packages/edge/scripts/import-owner.ts \
     --principal "$OWNER" --cleanup-deleted "$MACHINE"
   ```

2. Stop if the `eligible` count is higher than you expect.
3. Set `PLAN_FILE` to a new path in a private directory. Run the report again and save its plan:

   ```bash
   node --conditions=source packages/edge/scripts/import-owner.ts \
     --principal "$OWNER" --cleanup-deleted "$MACHINE" --plan-file "$PLAN_FILE"
   ```

4. [Back up the access store](#take-a-consistent-backup).
5. Apply the plan:

   ```bash
   node --conditions=source packages/edge/scripts/import-owner.ts \
     --principal "$OWNER" --cleanup-deleted "$MACHINE" --plan-file "$PLAN_FILE" --apply
   ```

6. Delete the plan file. It holds session IDs.

The command prints counts only:

| Count | Meaning |
| --- | --- |
| `checked` | Grants the principal has on the machine |
| `eligible` | Grants of deleted sessions; when applying, grants in the plan |
| `revoked` | Grants removed |
| `skipped` | Planned grants that stayed |

When applying:

- The command reads the machine again. A grant stays if its session is back.
- A grant that changed after the plan was saved stays.
- A grant that became eligible after the plan was saved stays until the next plan.
- All removals happen together. If one fails, none is kept.

### If the cleanup is refused

A refused run removes nothing, writes no plan and exits with status 1.

| Message | What to do |
| --- | --- |
| `machine is disabled` | Enable the machine in the configuration or [for the account](#enable-or-disable-a-host-for-an-account). |
| `daemon inventory request failed` | [Find out why the machine is unavailable](#find-out-why-a-machine-is-unavailable). |
| `daemon session board is unavailable or invalid` | Enable the board on the machine's daemon. Check that the configured machine name is the daemon's own name. |
| `daemon session inventory is incomplete` | Repair the session record that the daemon cannot read. |
| `daemon session inventory names another machine` | Correct the machine's configured address. |
| `daemon session inventory is empty` | Check that the daemon uses the right state directory. A machine with no sessions at all is also refused. |
| `cleanup plan is not usable` | Use a plan for the same principal and machine, in a private file that you own. |
| `cleanup plan file could not be created` | Choose a path that does not exist yet. |

### What still holds a conversation

Cleanup removes session grants only. These can still hold the conversation afterwards:

- its provider ownership;
- its history ownership;
- another session grant that names it, including another principal's.

Send and read grants for the deleted session also stay.
They can apply again if the same owner reuses that session ID.

### What removal also changes

- Deleting the row also removes its dispatcher, launcher and console role.
  `--claim-session` does not restore that metadata.
- A History entry can lose the mark that shows which session started it.
- Removing an absent middle session can cut a lineage-based cross-owner viewer off from a present child.
- The daemon and the store share no transaction.
  A session restored under the same ID after the last read can lose its grant.

### Undo a cleanup

- For one running session, verify its identity and use `--claim-session` to grant it again.
- To bring back every removed grant and its metadata,
  [restore the backup](#restore-a-verified-backup).
  This rolls back the whole state database, so read its warnings first.

## Back up and restore the access store

The access store (`AGENT_CONSOLE_STATE_DB`) uses SQLite WAL mode.
Recent grants can stay in `${AGENT_CONSOLE_STATE_DB}-wal` until SQLite checkpoints them.
Copying only the main database file while the edge runs can miss recent grants or produce a
corrupt copy.

### Take a consistent backup

Run these commands as the database owner with `AGENT_CONSOLE_STATE_DB` set.

1. Copy the live store through SQLite's online backup API to a new timestamped path.
   The command opens the source read-only, refuses an existing destination and keeps the backup
   private (`0600`) to the owner:

   ```bash
   umask 077 \
     && export BACKUP_DB="${AGENT_CONSOLE_STATE_DB:?Set AGENT_CONSOLE_STATE_DB}.backup.$(date -u +%Y%m%dT%H%M%SZ)" \
     && test ! -e "$BACKUP_DB" \
     && node --input-type=module -e '
       import { DatabaseSync, backup } from "node:sqlite";
       const db = new DatabaseSync(process.env.AGENT_CONSOLE_STATE_DB, { readOnly: true, timeout: 5000 });
       try { await backup(db, process.env.BACKUP_DB); } finally { db.close(); }
     '
   ```

2. Verify the backup and check its grant count before continuing:

   ```bash
   : "${BACKUP_DB:?Set BACKUP_DB}" \
     && test -f "$BACKUP_DB" && test -r "$BACKUP_DB" \
     && node --input-type=module -e '
       import { DatabaseSync } from "node:sqlite";
       const db = new DatabaseSync(process.env.BACKUP_DB, { readOnly: true });
       try {
         const check = db.prepare("PRAGMA integrity_check").get().integrity_check;
         const grants = db.prepare("SELECT count(*) AS n FROM session_ownership").get().n;
         console.log(JSON.stringify({ integrity_check: check, session_grants: grants }));
         if (check !== "ok") process.exit(1);
       } finally { db.close(); }
     '
   ```

   - The check must print `"integrity_check":"ok"` and the expected `session_grants` count.
   - Keep the backup local and private (`0600`).
     It holds credentials, browser sign-ins, ownership grants and account host preferences.
   - Remove the backup once the maintenance change is verified, or move it to private backup
     storage.

### Restore a verified backup

Run these commands as the database owner; `install` makes the current user the file owner.

Restoring rolls back the entire state database (`AGENT_CONSOLE_STATE_DB`).
Any grants or account host preference changes written after the backup are lost.
More importantly, access revoked after the backup can work again:

- session, provider, history, send and read grants;
- browser sign-ins;
- paired device credentials;
- managed test credentials;
- disabled account host preferences.

Repeat any revocations or host disables from after the backup before letting users reconnect.

The reply outbox and companion inbox use the same database:

- Replies queued after the backup, and companion inbox messages, acknowledgements and reply
  receipts recorded after the backup, are lost.
- A reply that was `queued` at backup time and delivered later returns to `queued`.
  When the edge starts, the outbox dispatcher can send it again with a new request ID if the
  backup is less than 5 minutes old (or while an edit hold or active session work keeps it from
  expiring) and the session still runs at the same incarnation.
- Rolled-back companion reply receipts lose their idempotency records, so a device retrying a
  post-backup companion reply can send it again.
- Check the `queued_outbox` count in step 2 before starting the edge; if any queued reply was
  already delivered, wait until the 5-minute dispatch window passes or confirm the target
  sessions first.

1. Stop the edge and any maintenance commands so no process holds the database open.
2. In the current shell, set `AGENT_CONSOLE_STATE_DB` and `BACKUP_DB`, then verify the backup
   and check its queued outbox count before touching the live store:

   ```bash
   : "${AGENT_CONSOLE_STATE_DB:?Set AGENT_CONSOLE_STATE_DB}" "${BACKUP_DB:?Set BACKUP_DB}" \
     && test -f "$BACKUP_DB" && test -r "$BACKUP_DB" \
     && node --input-type=module -e '
       import { DatabaseSync } from "node:sqlite";
       const db = new DatabaseSync(process.env.BACKUP_DB, { readOnly: true });
       try {
         const check = db.prepare("PRAGMA integrity_check").get().integrity_check;
         const grants = db.prepare("SELECT count(*) AS n FROM session_ownership").get().n;
         const hasOutbox = db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get("table", "outbox_items");
         const queued = hasOutbox
           ? db.prepare("SELECT count(*) AS n FROM outbox_items WHERE json_extract(intent_json, ?) = ?").get("$.state", "queued").n
           : 0;
         console.log(JSON.stringify({ integrity_check: check, session_grants: grants, queued_outbox: queued }));
         if (check !== "ok") process.exit(1);
       } finally { db.close(); }
     '
   ```

3. Move the current database and any `-wal` and `-shm` sidecar files aside together, then install
   the verified backup with mode `0600`:

   ```bash
   (
     set -euo pipefail
     umask 077
     : "${AGENT_CONSOLE_STATE_DB:?Set AGENT_CONSOLE_STATE_DB}" "${BACKUP_DB:?Set BACKUP_DB}"
     test -f "$BACKUP_DB"
     test -r "$BACKUP_DB"
     OLD_DIR="${AGENT_CONSOLE_STATE_DB}.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
     mkdir "$OLD_DIR"
     printf 'Moving previous store to %s\n' "$OLD_DIR"
     for f in "$AGENT_CONSOLE_STATE_DB" "${AGENT_CONSOLE_STATE_DB}-wal" "${AGENT_CONSOLE_STATE_DB}-shm"; do
       if [ -e "$f" ]; then mv -- "$f" "$OLD_DIR/"; fi
     done
     install -m 0600 -- "$BACKUP_DB" "$AGENT_CONSOLE_STATE_DB"
   )
   ```

   If `install` fails, do not start the edge: remove any partial file at
   `$AGENT_CONSOLE_STATE_DB` and move the files back from the printed pre-restore directory.

4. Start the edge, confirm that expected session grants are present, and repeat any revocations
   or host disables from after the backup before letting users reconnect.
5. After confirming the restored store, remove the moved-aside directory printed in step 3.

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

## Check pending replies before removing a session

Check for unresolved replies before you remove or replace a session, especially before running
`agent-session delete` directly on its host.

Before you start:

- Run the command as the database owner, with the edge package installed.
- The database must be a private regular file owned by that user (mode 0600 or 0400).

1. Count replies for the session:

   ```bash
   agent-console-outbox-lifecycle --db "$STATE_DB" --machine "$MACHINE" --session "$SESSION" --counts
   ```

   - The command opens the database read-only, runs no migration and never changes the database file.
     It adds no files while the edge runs, but after shutdown SQLite may leave two harmless files
     (an empty `-wal` and a `-shm`) beside the database.
   - For each session incarnation it prints reply counts by state, the oldest `created_at`, the
     newest `updated_at` and `blocks_removal`.
   - The counts cover every principal. The output omits reply text, reply IDs, principals and
     devices.

2. Read `blocks_removal`:
   - `blocks_removal` uses the same rule as the edge lifecycle fence.
   - If `blocks_removal` is `0`, no edge-admitted reply can still reach the session at the time
     of the check. A new reply can still arrive afterwards.
   - An empty `incarnations` list means that the edge has no replies under that machine and
     session. It does not confirm that the session exists. A mistyped machine name or session ID
     gives the same output (`blocks_removal: 0` and an empty `incarnations` list). Before relying
     on it, compare the machine name and session ID with the session you are about to remove.
   - If `blocks_removal` is greater than `0`, removing the session directly on its host can
     cancel waiting replies. Wait for them to settle or remove the session through the edge.
   - If the command exits non-zero, the database could not be read or its schema is unsupported.
     Do not treat a failed check as zero pending replies.

> [!NOTE]
> Replies that never left the browser are not included in these counts.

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

## Pause replies while you replace the edge

This refuses new replies during a [maintenance pause](reply-maintenance-pause.md).

Before you start:

- Run the command as the database owner, in the environment of the running edge.
- The database must be a private regular file owned by that user (mode 0600).
- Choose a new token for each replacement, for example a deployment ID.
- Measure how long the replacement and its checks take. The longest pause is 900 seconds.

1. Start the pause. Repeating the command with the same token returns the same expiry:

   ```bash
   agent-console-outbox-pause pause --db "$STATE_DB" --token "$TOKEN" --seconds 900
   ```

2. Read the status until `in_flight` is 0:

   ```bash
   agent-console-outbox-pause status --db "$STATE_DB"
   ```

   - One send can stay open for 80 seconds, so allow more than that.
   - If `in_flight` does not reach 0 in time, go to step 5 and keep the old edge.

3. Check that `remaining_ms` covers the backup, the replacement and its checks.
   If it does not, go to step 5 and keep the old edge. Otherwise replies can open on an unchecked edge.

4. Back up the database, replace the edge and check it. The new edge starts paused.

5. End the pause:

   ```bash
   agent-console-outbox-pause resume --db "$STATE_DB" --token "$TOKEN"
   ```

   - `"resumed": true` means that no new reply was accepted before this moment.
   - `"resumed": false` means that the pause had already ended. Replies may have been accepted since,
     so a restored backup could lose them.
