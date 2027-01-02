# Handover evidence

The relay must be able to prove what it decided before it hands work from one coordinator session to another.
This page explains the files it needs, how to keep them apart, and what to do when the proof is missing.

Keep `AGENT_CONSOLE_HANDOVER` unset in every deployment for now. The routes cannot finish a handover yet. Turn it on
only after all three relay changes of [issue 1635][issue] are merged and the matching `agent-session` release is
installed.

Before you turn it on, run the [acceptance recipe](testing/handover.md) with the same versions.

The [domain handover contract][contract] defines the handover itself. It wins over this page.

[issue]: https://github.com/sympoies/salon/issues/1635
[contract]: https://github.com/sympoies/nils-cli/blob/main/crates/agent-session/docs/specs/domain-handover-v1.md

## Files

| File | Where | Who writes it |
| --- | --- | --- |
| `handover-journal.sqlite` | The journal directory | The edge |
| `handover-witness.sqlite` | The witness directory | The edge |
| `current-coordinator.json` | `/etc/agent-session` (`/private/etc/agent-session` on macOS) | The host operator, as root |
| `handover-placement.json` | The same protected directory | The host operator, as root |

The journal holds every handover event in order: bindings, requests, effects, decisions and receipts. The witness holds
the last sequence and digest of the journal, and one row per decision. Both hold identifiers, digests, codes and
counters. They never hold message text, subjects or credentials.

## Set up the pair

1. Create two directories that belong to the user of the edge process, with mode `0700`. Put them on different disks.
2. Exclude the witness directory from every backup, snapshot and restore job.
3. Create both databases as the same user:

   ```bash
   agent-console-handover init --journal-dir /srv/handover-journal --witness-dir /srv/handover-witness
   ```

4. Check them. `continuity` must be `proved`:

   ```bash
   agent-console-handover status --journal-dir /srv/handover-journal --witness-dir /srv/handover-witness
   ```

`init` refuses when any file of an earlier pair is still there. The edge never creates a database at startup, so a lost
mount cannot start an empty history.

## Configure the edge

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_CONSOLE_HANDOVER` | off | `1` turns the handover evidence on. It requires `AGENT_CONSOLE_PRINCIPALS`. |
| `AGENT_CONSOLE_HANDOVER_JOURNAL_DIR` | none | Absolute path of the journal directory. |
| `AGENT_CONSOLE_HANDOVER_WITNESS_DIR` | none | Absolute path of the witness directory. |
| `AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY` | none | The name of this relay in reports of its own failures. |
| `AGENT_CONSOLE_HANDOVER_STAGE` | none | What every host must support: `forward` or `reversible`. Only `reversible` allows a rollback. Do not use it before every host refuses a copy that is older than its session. |

While the switch is off, the edge opens none of the files, has no handover route and does not check the other values.

While it is on, the edge refuses to start if:

- a directory value is missing or relative, or both name the same directory;
- the authority key is missing, is longer than 128 bytes or has control characters;
- the stage is missing or unknown.

Each host reports its own stage. A host with another stage than the edge stops the step with `stage-mismatch` and its
name. A change of the stage leaves the journal as it is.

Choose any fixed name for the authority key. It does not have to be one of the configured machines. An operator sees it
as the `machine` of a failure that the relay itself has to fix, for example a wrong placement file.

A pair without continuity does not stop the edge. It logs one line with the code, and refuses only handovers.

## Routes

The daemon of the coordinator sends each request to one of two routes:

| Route | Supported now |
| --- | --- |
| `POST /api/coordination/handover/transfer/v1` | A preview of the mail, and the move of one batch, in both directions. |
| `POST /api/coordination/handover/parent/v1` | The move of one direct child, and its return. |

Before it calls any daemon, the edge checks the origin credential, the caller, the designation, the ownership of every
session and the placement. It repeats the last three before each change and before it returns a result. It calls only
the hosts of the coordinator, of the two endpoints and of the child. A preview writes nothing to the journal.

### Move a batch

A transfer with `apply` works in this order:

1. It looks at all required hosts. A problem here leaves no record in the journal.
2. It records the handover, the request and the unread messages of this moment.
3. It reserves the two sessions on each host, also when there is no mail.
4. It moves one message at a time. The destination stores its copy before the source gives up the message.

Each step is in the journal before a daemon hears of it. Send the same request again after any interruption. It
continues with the recorded decisions and never makes a second copy. Mail that arrives later needs a new request key.

| Answer | Meaning |
| --- | --- |
| 200 | The batch result. A message that is `queued` or `delivery-unknown` needs the same request again. |
| 202 | Time ran out after 100 seconds of work. Send the same request again. |
| `handover-binding-conflict` | The key has other content, or another handover holds one of the sessions. |
| `handover-reconcile-required` | Another request is working on the same handover, or a host refuses a call after this request already changed something. Send the request again. If the answer stays, see [below](#when-the-answer-stays-handover-reconcile-required). |
| A refusal that names a `machine` | That host did not confirm a step. Restore it, then send the same request again. |

A message that is `blocked` or `rejected` keeps this result for its request key. Correct the reason, then use a new key.

A message that was forwarded before can lack its copy at the destination. The edge then aborts the move of this message
on every host and moves the others. At the end, the request fails with `handover-evidence-unavailable`, the cause
`missing-evidence` and the destination as `machine`. The message stays unread at the source. The same request key always
gets this answer again. After the destination has the copy back, use a new request key.

An answer that is lost never counts as a refusal. The edge asks the host what it stored. Only the decision in the
journal ends a reservation. If a first reservation is aborted, the sessions are free again.

#### When the answer stays `handover-reconcile-required`

The caller does not learn why a host refuses, because the plain code would read as if nothing had changed. The audit
record has it: `machine` is the host and `refused` is its original code.

With `session-incarnation-conflict`, one of the two sessions started again after the handover began. The same request
key never gets another answer then. Look up both sessions and use a new request key that names them as they run now.

### Continue after a restart

The successor can start again during a handover. Each daemon keeps a record of every start since the handover began,
also of the failed ones. The edge checks this whole chain on each request, and the next change records what is new.

1. Make sure that the last start of the successor succeeded.
2. Send the request with a new request key and the current launch of the successor.

Messages that have moved stay with the successor, and the handover keeps its other results. A restart of the
predecessor ends the forward direction: its launch must stay the one that the handover began with, and it must be
stopped. The other messages stay unread there.

| Answer | Meaning |
| --- | --- |
| `session-incarnation-conflict` | The request names another launch than the last one, the last start of a session failed, or the predecessor started again during the forward direction. |
| The same, and the audit has `failure` `resume-chain-invalid` | The reported starts do not fit together, or not with the recorded ones. This is not an ordinary restart. Keep both sessions and examine the host in `machine`. |
| The same, and the audit has `failure` `resume-failed` | The last start of the session on `machine` failed. Start that session again. For the successor, the message of the answer says what a rollback needs. |
| The same, and the audit has `failure` `resume-missing` | A rollback needs a predecessor that has started again. Start it. |
| `handover-evidence-unavailable` with `missing-evidence` | The host in `machine` cannot prove a start, or a start is still pending. |

### Move a child

A parent request gives one direct child of the predecessor to the successor. Move the mail first. A child can move only
when both of these are true:

- every required host has confirmed the reservation of the two sessions;
- one recorded batch is clean. All its messages are delivered, and the source reported no blocked or rejected message.

If not, the answer is `handover-order-invalid`. Correct the messages, then send a transfer with a new request key. Mail
that arrives after a clean batch does not stop the children.

A parent request works in this order:

1. It looks at all required hosts. They must have the same lifecycle setting, and the child must match the request.
2. It reserves the change on each host, then asks each host a second time within 15 seconds.
3. It records the decision, and sends it to the host of the child first. Only this host writes the new parent.

Send the same request again after any interruption. After the decision, it always returns the recorded change, also when
the child has moved on since then.

| Answer | Meaning |
| --- | --- |
| 200 | The new parent of the child and its new revision. |
| 202 | Time ran out after 100 seconds of work. Send the same request again. |
| `lineage-revision-conflict` | The child has another revision. `current_revision` in the details has it, if it is known. |
| `handover-evidence-unavailable` with `policy-mismatch` | The host `machine` has another lifecycle setting than the host of the child. |
| `handover-reconcile-required` | An earlier step is not resolved on a host, or another copy of this request changed the child. Send the same request again. |

A refusal before the decision aborts the reservation on every host. The same request key can then try again. If a host
did not confirm the abort, the next answer is `handover-reconcile-required` until it does.

### Replies of the successor

The successor can answer a message that it received through the handover. If the predecessor stopped before it read the
answer, a transfer with `final` brings the answer back to the successor. A transfer without `final` leaves it unread and
still counts it.

The edge accepts an answer only with its whole proof: its author, the copy that it answers and the recorded delivery
of that copy. Each answer comes back once. Every other message that would return to a session that already had it is
refused. An answer that came back cannot be forwarded again. Let the successor handle it before it stops.

### Check that a handover is complete

A transfer with `final` also asks every participant of the placement for its direct children of the predecessor. This
is the only way to learn that nothing is left.

- Without `apply`, it lists the messages and the `children`. It changes nothing. Use it to find the children to move.
- With `apply`, it first moves the mail like any other transfer. Then it asks for the children.

`complete` is `true` only when all of these are true in one applied pass:

- both unread counts are zero, and every listed message is delivered;
- every step of the handover is confirmed on its hosts;
- every participant answered completely, and `children` is an empty list.

The result covers the moment of the scan. Mail or a child can arrive later. Run a pass with a new request key directly
before you delete the predecessor, and keep placements, starts and restores paused in between. After the deletion, one
more request [ends the handover](#after-the-predecessor-was-deleted).

If a participant cannot answer completely, `children` is `null`. It is never a part of the list. Without `apply`, the
request is refused. With `apply`, the answer is still 200 with the result of the messages, and `scan_error` has the
`machine` and the `cause`:

| Cause | Meaning |
| --- | --- |
| `unreachable` | The host did not answer. Restore it. |
| `stage-mismatch` | The host has no handover service, or another version of it. |
| `incomplete-scan` with a host | The host could not read all its sessions, its answer was cut off, the owner has switched it off, or a child there has no matching ownership record. |
| `incomplete-scan` with the authority key | All hosts together have more than 1,024 children, or no time was left. |
| `coverage-gap` | The placement does not cover the owner, or it changed during the scan. |

Correct the cause, then send the same request again. It does not move a message twice, and it always asks all
participants again. A host that is offline stops only this check. Messages and children on other hosts can still move.

### Return the mail

A transfer with `direction` set to `rollback` gives the unread mail back to the predecessor. It needs the stage
`reversible` on the edge and on every host. With the stage `forward`, the answer is `handover-rollback-unavailable`,
before any call.

The source is now the stopped successor, and the destination is the predecessor. The predecessor must have started again
successfully since the handover began. Use the same handover ID and a new request key.

- Without `apply`, the request lists the messages. It changes nothing, and the forward direction stays open.
- The first request with `apply` closes the forward direction for good. Before that, it resolves every forward step
  that is still open. It is refused while a host does not confirm one.
- A copy that the successor has not read goes back once. So does unread mail that was sent to the successor itself.
  Mail that the successor has handled stays there.
- A message that the predecessor had forwarded to the successor before the handover also goes back, if the successor has
  not read its copy. The edge cannot check what happened to that copy before the handover. It relies on the host of the
  successor for that part, and only for a copy that its own journal has as `already-forwarded`.
- After either session starts again, send a new request key that names both current launches. The same rollback
  continues.

| Answer | Meaning |
| --- | --- |
| `handover-rollback-forbidden` | No handover with this ID holds the two sessions, or a copy has no complete proof of its way. In the second case, the audit has `failure` `return-invalid` and the host in `machine`. |
| `handover-order-invalid` for a forward request | A rollback has closed the forward direction. |
| `handover-reconcile-required` | A step of the other direction is not resolved. Send the request again. If the answer stays, the handover may not have held both sessions yet. Repeat the forward request first, because a rollback cannot end that. If the rollback then answers `handover-rollback-forbidden`, nothing had moved, and nothing has to go back. A forward request that had already changed something also gets this answer after the rollback began, and keeps it. The audit then has `handover-order-invalid` in `refused`. |

A journal from before this version needs no conversion, and its mail can go back.

### Return the children

Every transfer with the direction `rollback` also asks all participants for children, with and without `apply`. Do not
send `final`. `children` lists only the children that this handover moved and that still have to go back. Other children
of the successor are never listed.

Send a parent request with `direction` set to `rollback` for each listed child, with its `runtime_generation` and
`if_revision` from the list. As in the forward direction, one batch of the rollback must be clean first. Each child goes
back once.

`handover-rollback-forbidden` means that this handover did not move the child, has already returned it, or that the
child was changed since then. `handover-order-invalid` means that the first rollback or its clean batch is missing.

The edge compares each moved child with its recorded move:

| What the host of the child proves | Result |
| --- | --- |
| The child still belongs to the successor, with the recorded revision | It is listed in `children`. |
| The child has a later revision, whatever its parent is now | It does not go back and is not listed. |
| The child was deleted after the move | The same. |
| Nothing, or something that contradicts the record | With `apply`, `children` is `null`, and `scan_error` has `missing-evidence` and the host. Without `apply`, the request is refused with the same cause and host. |

The edge records each child of the second and third row in the audit. Compare these records with your own changes before
you finish. There is no way to skip a child without proof. The rollback then stays open until its host can answer.

`complete` is `true` when both unread counts are zero, every message is delivered, every step is confirmed and no child
is left to return.

### End the handover

A handover ends in one of two ways: with a complete rollback, or after the predecessor was deleted. In both cases the
edge tells every host that took part to release both sessions, also the host of an earlier coordinator and the host of
a child that has left. If a host cannot agree to this step, the request fails, and the handover stays open. Send the
same request again.

Once the edge has recorded the release, it cannot be undone, and the handover ID takes no new work.

If a host was offline and missed the release, the request still succeeds. Both sessions stay bound until that host has
confirmed, so a new handover with one of them gets `handover-binding-conflict`. Send the same request again when the
host is back. If a session has started again since then, or another session is the coordinator, send any transfer with
`apply` for the two sessions with this handover ID. It is refused, but the edge sends the release first. The table
`handover_audit_effects` has the release, with the target `close`, once all hosts have confirmed it.

An earlier version of the edge cannot read a journal with a release. Do not go back to one after the first release.

#### After a complete rollback

The applied rollback that reaches `complete: true` also ends the handover. You send nothing extra.

| Request with this handover ID | Answer |
| --- | --- |
| The same rollback request | Its recorded messages, `complete: true`, both counts 0 and no children. No host is asked. |
| The same parent request in the direction `rollback` | The recorded change, from the host of the child. |
| A recorded request key with other content, or from another coordinator | `handover-binding-conflict` |
| A new request in the direction `forward` | `handover-order-invalid` |
| A new request in the direction `rollback` | `handover-rollback-forbidden` |

The repeated answer describes the moment of the release. It says nothing about later mail.

A rollback that an earlier version finished is released by the next rollback request with this handover ID.

#### After the predecessor was deleted

A complete handover in the direction `forward` stays open, because it could still be rolled back. To end it, delete the
predecessor and send one more request:

1. Delete the predecessor with the guarded delete of `agent-session`. Its host then keeps a proof of the deletion.
2. Send a transfer with `final` and `apply`, the same handover ID and a new request key. Name the predecessor with its
   last launch.

The edge moves no mail in this request. It asks all participants for children once more, and then it ends the handover,
whatever they answer. After the deletion nothing can go back, so a child that is left over cannot hold the two sessions.
The edge records the answer together with the release.

| Answer | What to do |
| --- | --- |
| `complete: true` | Nothing. The successor can now hand over in its turn. |
| `children` has entries | The handover has ended, but these children still name the deleted predecessor. Move each one with the ordinary operator command of its host. |
| `scan_error` | The handover has ended, but the edge does not know if a child is left. Correct the cause, then look for children on that host. |
| `handover-evidence-unavailable` with `missing-evidence` and the host of the predecessor | The host has no proof of the deletion. A session that is only missing proves nothing, and nothing was released. |
| `session-incarnation-conflict` | The request names another launch than the last one of the deleted session. |

Do not delete the predecessor after a rollback has begun. The rollback would have no destination, and the forward
direction is closed by then. Nothing could end the handover, and both sessions would stay bound.

Keep the ownership record of the predecessor in Salon until the handover has ended. The edge checks it before this
request, and a cleanup of the records of deleted sessions would remove it.

After the deletion, any other request with this handover ID is refused until the handover has ended. After that, the
edge answers a recorded request from its journal, without a new scan:

| Request with this handover ID | Answer |
| --- | --- |
| The request that ended the handover | The same answer as the first time, with its `children` or its `scan_error`. |
| An earlier transfer with `final` | Its recorded messages and both counts 0. `complete` is `false`, and `scan_error` has `missing-evidence` and the authority key, because the result of its scan is not recorded. |
| An earlier transfer without `final` | Its recorded messages, both counts 0 and `complete: false`. |
| An earlier parent request | The recorded change, from the host of the child. |
| A recorded request key with other content, or from another coordinator | `handover-binding-conflict` |
| A new request in the direction `forward` | `handover-order-invalid` |
| A new request in the direction `rollback` | `handover-rollback-forbidden` |

An earlier pass can have returned `complete: true` before the deletion, and its repeat now returns `false`. This does
not open the handover again and does not undo that result.

### Finish interrupted work without a coordinator

The next request for a handover finishes what an earlier one left. While no coordinator is designated, every request is
refused, so an operator can do it with a command. Use it before you change the participants or upgrade the relay:

1. Revoke the [designation](#designation).
2. Run the command as the user of the edge, with the same environment. The edge can keep running:

   ```bash
   agent-console-handover reconcile
   ```

3. Repeat it until `unresolved` is empty. Only then make the change, and designate a coordinator again.

The command sends each recorded decision again, aborts undecided work and ends a handover whose release is recorded. It
starts nothing new, moves no further message and shows no receipt. A handover that is still open keeps its two sessions
bound.

If work is left, the command exits 1. Each entry of `unresolved` has:

- `handover_id`, `effect_id` and `target`, which is `pair`, `mail`, `child` or `close`;
- `decision`, which is `commit`, `abort` or `null`;
- `machines`, the hosts that have not confirmed. One of them can be waiting for another;
- `failure`, what stopped the last attempt, with the `machine` and the `cause` or the original code in `refused`.

Restore the named host and run the command again. Never delete a journal to get an empty list.

| Code on stderr | Meaning |
| --- | --- |
| `coordinator-designated` | A coordinator is designated, perhaps since the command started. Its next request finishes the work. |
| `coordinator-record-invalid` | The designation cannot be read, so it does not count as revoked. Correct or unlink it. |
| `handover-evidence-unavailable` | The journal is not proved. Nothing was sent. See [Restore the journal](#restore-the-journal). |
| `handover-not-configured`, `handover-config-invalid` | The environment is not the one of the edge, or the switch is off. |
| `handover-command-failed` | Something else failed, for example the audit record. Run `status`, then run the command again. |

A distribution whose principals hold permissions of its own extensions calls `runHandoverCli` from
`@agent-console/edge/handover` with these extensions instead.

A restart of the edge releases nothing. Every reservation stays until one of these two ways ends it.

## Audit

The edge records every attempt in the table `handover_audit` of its state database, `AGENT_CONSOLE_STATE_DB`. The record
has the operation, the result, the code, what to correct and only those names that were verified. If the caller got
`handover-reconcile-required` instead of the code of a host, `refused` has the original code. For a transfer that
asked for children, `scan` has the placement revision and, if the scan failed, its `machine` and `cause`. If a released
handover answered a request again from its journal, `from_journal` is `true`. The record has no message text and nothing
that a daemon wrote. A refused request never adds a row to the journal.

| `retention` | Records | Kept |
| --- | --- | --- |
| `routine` | Finished previews, repeats with nothing left to do, and refusals of an authenticated caller | The newest 4096 |
| `unverified` | Requests without a valid origin credential and caller | The newest 256 |
| `mutation` | Requests that may change state, also those that only finish earlier work | All |

The classes never push each other out. The table `handover_audit_dropped` counts what was removed, by class,
operation and code, with the first and last time.

If the edge cannot write the record, it refuses the request with `handover-evidence-unavailable`. A `mutation` record is
written as `started` before the first change and gets its result at the end. After an interruption, the next answer to
the same request marks it `interrupted`. The table `handover_audit_effects` has each finished effect once. It also has
each child that an applied rollback found changed (`diverged`) or `deleted`, with the forward effect, the revision and
the child. A failed write of either table does not stop the recovery of a recorded decision, and a later answer adds
what is missing.

A run of `agent-console-handover reconcile` that has work to do also writes a `mutation` record, with the operation
`reconcile` and the list `unresolved`. It stays `started` if the run was interrupted.

## How continuity is proved

For each event the edge commits the journal, then the witness, and only then acts. One lock covers the comparison and
both commits, also between processes. Before each use the edge compares the two databases:

| State | Result |
| --- | --- |
| Same sequence and digest | Proved |
| The journal is exactly one valid row ahead | Accepted. The edge adds the row to the witness and keeps its decision. |
| The journal is two or more rows ahead | Refused |
| The journal is behind, or a digest or journal ID differs | Refused |
| A file is missing, empty or unreadable | Refused. It never counts as an empty history. |

A crash between the two commits leaves the journal one row ahead. No decision is missing then, so the edge continues.
It does not assume that nothing acted on that row.

A refusal is `handover-evidence-unavailable` with the cause `missing-evidence`. It applies to new effects and to both
decisions. There is no override, timeout or automatic repair.

## Back up the journal

Copy the journal with the command, also while the edge runs. A plain file copy can miss recent rows:

```bash
agent-console-handover backup --journal-dir /srv/handover-journal --output /srv/backup/handover-journal.sqlite
```

The command checks the copy, then prints its last sequence and SHA-256. Store both values with the copy.

Never back up or restore the witness. If both databases return to matching older copies, they agree with each other and
the edge cannot see that decisions are missing. Keeping the witness out of every backup is the only protection.

## Restore the journal

A restored journal is complete in itself, but it may lack decisions made after the copy. The witness still knows the
last row, so the edge refuses a journal that is behind. A copy is usable only if nothing was recorded after it.

1. Stop the edge.
2. Move `handover-journal.sqlite` and its `-wal` and `-shm` files out of the directory. An old `-wal` file next to a
   restored database can damage it.
3. Put the copy in place as `handover-journal.sqlite`, owned by the edge user, with mode `0600`.
4. Run `status`. Start the edge when `continuity` is `proved` or `recoverable`.

If it is `unavailable`, put the original files back. Do not delete either file and do not run `init` to get past the
refusal: that discards the record of earlier decisions. Salon has no tool that rebuilds a lost journal.

## Write the two protected files

Both files and every directory above them must belong to root, without write permission for group or others. Symbolic
links are refused. Mode `0644` lets an edge that is not root read them.

The edge opens both files again on every check. To replace one, write and sync a new file in the same directory, then
rename it over the old one. To revoke a designation, unlink the file. Each change applies to the next check.

In a container, mount the whole directory read-only. Do not mount a single file: the container can keep the old file
after a rename or an unlink.

### Designation

`current-coordinator.json` names the one session that may hand work over. The contract defines its format and its limit
of 4096 bytes. The edge reports `coordinator-record-missing` or `coordinator-record-invalid`.

### Placement

`handover-placement.json` says which machines take part in a handover of each owner. It can have up to 256 KiB:

```json
{
  "schema_version": "salon.handover-placement.v1",
  "revision": 1,
  "owners": [
    { "owner": "owner-1", "participants": ["host-a", "host-b"], "excluded": ["host-z"] }
  ]
}
```

- List only owners whose coordinator can be handed over. Other owners are refused, and nothing else changes for them.
- List every machine that the owner may use in the edge configuration as a participant, including dispatch machines.
- Keep a former machine as a participant while Salon still has an ownership record of that owner for it, or while a
  handover of that owner is open. It stays valid there without its configuration, but the edge never calls it.
- Use `excluded` only for machines that were never provisioned for the owner.
- Raise `revision` for every content change. White space and the order of object members do not count as content.
  The order inside a list does.
- Never remove a participant while a handover of that owner is open. You can add one with a higher revision.
  If that owner's entry then fails a check, the whole file is refused for every owner until you correct it.

A participant may be offline. Reading the file never contacts a machine.

A refusal is `handover-evidence-unavailable` with the cause `coverage-gap`. The `machine` is a required host that the
owner's entry does not name, or else the authority key. The `failure` in the audit record says
what to correct:

| `failure` | Meaning |
| --- | --- |
| `placement-missing`, `placement-invalid` | The file is absent, or its protection, format or lists are wrong. |
| `owner-not-listed` | The owner is not in the file, or is not a configured principal. |
| `machine-uncovered` | The owner can use a machine, or has records on it, that is not a participant. |
| `machine-excluded` | The same, for a machine in `excluded`. |
| `machine-unknown` | A participant is not a configured machine, has no record of the owner and is in no open handover of the owner. |
| `revision-lower`, `revision-reused` | The revision is older than the accepted one, or has other content. |
| `participant-removed` | An open handover still needs the machine. |

## Plan storage

One measured handover with 256 mail rows, 100 children and three machines recorded 1,995 journal rows. The journal grew
from 12 KiB to 1.7 MiB and the witness from 20 KiB to 72 KiB.

While the edge runs, each database also has a `-wal` file of about 4 MiB and a `-shm` file of 32 KiB. More machines,
longer names and resume records add to the journal. Nothing is deleted from it, so its size grows with each handover.
A release after a deletion also records the children that were left over, up to 1,024 with their complete names.
