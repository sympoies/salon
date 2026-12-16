# Outbox lifecycle recovery

Lifecycle operations take a durable machine/session fence before upstream mutation.
The fence blocks reply admission while the operation may still change the session.

## Fence record

New fences record:

- a unique ownership token;
- the expected incarnation when available;
- the operation kind: archive, maintenance-delete, delete or stop.

Operation kinds:

- Archive, maintenance-delete and delete take the fence before upstream mutation.
- Stop is the [Console succession stop](coordination-resume.md#console-succession-stop).
- A stop fence uses the stop `operation_id` as its ownership token.
- Admission is refused with `outbox-lifecycle-pending` while any fence is held.
- A stop request that finds the fence held by another stop is refused with `session-stop-busy`.
- A stop request that finds another operation's fence is refused with `outbox-lifecycle-pending`.
- A stop fence is released only when the stop resolves as stopped or refused.
- An unknown stop keeps its fence.
- The replacement proof below never releases a stop fence.
- A verified stop also leaves a retained stop block that refuses admission for that incarnation.

## Release by replacement proof

- Admission and explicit Retry capture the fence before querying the daemon.
- They may release it only when the daemon successfully reports the same session running with
  a different incarnation.
- The exact stored token, incarnation and operation must still match.
- Only archive and maintenance-delete fences with a recorded incarnation qualify.
- A concurrent acquisition or repair invalidates that proof.
- The admission transaction checks the fence again.
- An operation acquired after observation therefore still blocks input.

## Release by outcome

- A validated successful archive releases only its acquiring token.
- So does a definite pre-action refusal.
- Malformed acknowledgements keep their fences.
- Uncertain current-incarnation operations keep their fences.
- Missing sessions, unavailable observations, non-running sessions and elapsed time do not prove replacement.

## Delete and incarnation

- Maintenance delete supplies its expected incarnation.
- Direct DELETE does not bind its upstream action to an incarnation.
- Its fence records an observation when already available, otherwise a null incarnation.
- It cannot recover automatically from replacement while its outcome is uncertain.

## Existing stores

Migration:

- Opening an existing store adds the provenance columns transactionally.
- Every legacy row receives a unique, persistent ownership token.
- Its incarnation and operation stay null.
- Nothing infers provenance from old reply targets, history, elapsed time or the currently running incarnation.
- A legacy fence could protect a later uncertain operation that admitted no replies.

Upgrades:

- All edge writers must be upgraded together.
- Do not run an old writer against the migrated store.
- After any verified stop, do not roll the edge back to a version before the stop fence introduced in #693.
- Older writers ignore the retained stop blocks.

Legacy fences:

- A legacy fence stays closed until an operator verifies its provenance.
- Automatic recovery of arbitrary legacy operations would need authoritative lifecycle evidence from the daemon.
- No bulk deletion or expiry is provided.
- To repair one legacy fence, follow
  [Repair one verified completed archive](operator-runbooks.md#repair-one-verified-completed-archive).
