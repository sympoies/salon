# Handover evidence

The relay must be able to prove what it decided before it hands work from one coordinator session to another.
This page explains the files it needs, how to keep them apart, and what to do when the proof is missing.

Keep `AGENT_CONSOLE_HANDOVER` unset in every deployment for now. No route uses these files yet. Turn it on only after
all three relay changes of [issue 1635][issue] are merged and the matching `agent-session` release is installed.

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

While the switch is off, the edge opens none of the files and does not check the two directory values.

While it is on, the edge refuses to start if a directory value is missing or relative, or if both name the same
directory. A pair without continuity does not stop the edge. It logs one line with the code, and refuses only handovers.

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
- Keep a former machine as a participant while Salon still has an ownership record of that owner for it.
- Use `excluded` only for machines that were never provisioned for the owner.
- Raise `revision` for every content change. White space and the order of object members do not count as content.
  The order inside a list does.
- Never remove a participant while a handover of that owner is open. You can add one with a higher revision.
  If that owner's entry then fails a check, the whole file is refused for every owner until you correct it.

A participant may be offline. Reading the file never contacts a machine.

A refusal is `handover-evidence-unavailable` with the cause `coverage-gap`. Its `failure` says what to correct:

| `failure` | Meaning |
| --- | --- |
| `placement-missing`, `placement-invalid` | The file is absent, or its protection, format or lists are wrong. |
| `owner-not-listed` | The owner is not in the file, or is not a configured principal. |
| `machine-uncovered` | The owner can use a machine, or has records on it, that is not a participant. |
| `machine-excluded` | The same, for a machine in `excluded`. |
| `machine-unknown` | A participant is not a configured machine and has no record of the owner. |
| `revision-lower`, `revision-reused` | The revision is older than the accepted one, or has other content. |
| `participant-removed` | An open handover still needs the machine. |

## Plan storage

One measured handover with 256 mail rows, 100 children and three machines recorded 1,995 journal rows. The journal grew
from 12 KiB to 1.7 MiB and the witness from 20 KiB to 72 KiB.

While the edge runs, each database also has a `-wal` file of about 4 MiB and a `-shm` file of 32 KiB. More machines,
longer names and resume records add to the journal. Nothing is deleted from it, so its size grows with each handover.
