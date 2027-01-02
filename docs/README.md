# Salon docs

Index of the documentation under `docs/`, grouped by audience.

## Users

- [User guide](user-guide.md): day-to-day use of the Salon web UI.
- [Sign in another device](device-sign-in-guide.md): pair a new browser or app with a one-time code.
- [Reply delivery](reply-delivery.md): how a reply is queued, sent and shown in a conversation.

## Operators

- [Container development](container-development.md): run the core packages in one non-root container.
- [Operator runbooks](operator-runbooks.md): ownership repairs, account host preferences and archive fence repair.
- [Reply maintenance pause](reply-maintenance-pause.md): refuse new replies while an edge is replaced.
- [Handover evidence](handover-evidence.md): files, backup and placement rules for a coordinator handover.
- [Outbox lifecycle recovery](outbox-lifecycle-recovery.md): archive, delete and stop fences on reply admission.

## SDK consumers

- [Core package boundary](package-boundary.md): what the reusable core packages contain.
- [Build and consume compiled packages](package-consumption.md): build the core packages and use them elsewhere.
- [SDK changelog](sdk-changelog.md): changes in each core SDK release.
- [SDK release](sdk-release.md): how the core SDK is prepared, published and verified.
- [Core source manifest](core-source-manifest.json): the source manifest of the imported core.

## Protocol implementers

- [Companion API](companion-api.md): companion inbox and reply v1 for paired devices.
- [Coordination resume relay](coordination-resume.md): resume, create, move, attested create, stop and wake status.
- [Device sign-in protocol](device-sign-in.md): the pairing and device credential protocol.
- [Service admission and console starts](service-console-starts.md): service messaging and console-owned starts.

## Contributors

- [Development guide](../DEVELOPMENT.md): contributor setup, validation and delivery boundaries.
- [Development log](devlog/README.md): durable implementation decisions and their evidence.

## Testers

- [Testing docs](testing/README.md): acceptance recipes and fixtures outside the project gate.

## Design

- [Salon icon](design/icon.md): the Salon mark and its design direction.
- [Reply steering design](design/reply-steering.md): the unshipped reply steering proposal.
