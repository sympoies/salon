# Testing docs

Acceptance recipes and fixtures outside the [project gate](../../DEVELOPMENT.md#validation):

- [Container acceptance](container-acceptance.md): container gate, isolated checks and
  scheduled provider acceptance.
- [Conversation update latency](conversation-latency.md): push versus poll fixture for history
  updates.
- [Status notices](status-notices.md): host-offline, attention and phone history notices.
- [Device sign-in acceptance coverage](device-sign-in.md): pairing, renewal, revocation and
  secret-exclusion coverage for the device sign-in protocol.
- [Coordinator handover](handover.md): a handover and its rollback between real hosts, with a
  separate test relay.
- [Outbox refusal reconciliation](outbox-refusal-reconciliation.md): a delivered send that the
  edge reports as refused.
