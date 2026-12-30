# Reply maintenance pause

An operator can pause all new replies on an edge while its process or image is replaced.
The [pause command](operator-runbooks.md#pause-replies-while-you-replace-the-edge) controls it.

## Pause record

- The pause is one row in the outbox database. It survives an edge restart, so a new edge starts paused.
- Its owner is the token that the caller chose. Another token cannot end or replace a live pause.
- It ends on `resume` or at its expiry. The longest pause is 15 minutes.
- The edge compares the expiry with the clock on each request. A caller that dies cannot leave the edge paused.
- Without a durable state database there is no pause.

## What a pause refuses

New work gets HTTP 503 with the code `outbox-maintenance`. An extension gets `maintenance`.

| Work | During a pause |
| --- | --- |
| New outbox reply, transfer, resend and extension input | Refused. Nothing is stored. |
| An ID that the outbox already knows | Returns its existing result. |
| Queued reply | Stays queued. The edge claims nothing. |
| Direct `send`, `prompt` and `prompt/v2` | Refused before the request to the host. |
| **Check** on an unknown reply | Refused, because it can submit the prompt. The earlier check result stays. |
| Companion device reply | Refused before its key is claimed. The same key works after the pause. |
| Send that was already open | Continues and settles. |
| Receipt lookup, queue edit, hold, cancel and discard | Work as usual. |

- The pause does not cover terminal and shell connections, session create, resume and other lifecycle
  actions, or coordination messages between sessions.
- It does not stop a program that talks to a host directly.
- The web UI keeps a refused reply in its browser journal. It sends the same ID again after the pause.

## Drain

`status` reports two groups:

- `in_flight` counts requests to a host that can still be open. It must reach 0 before the edge is replaced.
  A request that a dead edge left behind stops counting at its own deadline.
- `queued`, `sending` and `unknown` count replies that stay in the database. The next edge continues with them.
  It never posts a claimed attempt again.

A timed-out direct request leaves `in_flight`, although the host may still act on it.

## Deadlines after a pause

- The [stale limits](reply-delivery.md#stale-limits) of a queued reply start again when the pause ends.
- The 30-minute compaction limit does not stop during a pause. A reply that passes it is refused and keeps its text.

## Older releases

The pause adds two tables and changes no other table. A release without the pause opens the same database,
ignores the record and accepts replies.
