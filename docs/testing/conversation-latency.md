# Measure conversation update latency

## How the edge reads history changes

- The edge wakes a watched conversation from the daemon history change stream when the daemon
  offers it.
- Otherwise it polls every three seconds.
- A daemon answer of 422 keeps polling.
- 429 or a lost stream falls back to polling with a backoff of at least the poll interval.
- A healthy stream keeps a 30 second reconcile read.
- A change reads immediately after idle.
- While changes continue, it reads at most once per second per conversation.

## Run the fixture

A fixture with a fake producer compares both paths with synthetic transcripts:

```bash
cd packages/edge
NODE_OPTIONS=--conditions=source node test/historyChangeLatency.fixture.ts
```

- It prints p50 and p95 latency from transcript append to the edge resource event.
- It also prints the daemon message reads.
- It includes a mix of eight conversations with two active turns.
- In that mix, the push total must not exceed the poll total.
- It needs no daemon or provider session.
