# Service admission and console starts

An admitted service can discover and message sessions, start console-owned
sessions, or do both through the coordination relay. The service has its own identity.

The daemon side is the "Service Console starts v1" section of
[session-coordination-v1.md][daemon-spec].

## Admission

`AGENT_CONSOLE_CONSOLE_START_SERVICES` is a JSON array. Omitting it refuses every service.

```json
[
  {
    "relay_machine": "host-a",
    "service_id": "integration",
    "service_generation": "generation-1",
    "capabilities": ["message"],
    "owners": ["owner-a"],
    "machines": ["host-a", "host-b"]
  }
]
```

Every entry requires a nonempty `capabilities` array. List one or both of the
following values.

- `message` allows peer discovery and relayed service messages.
- `console-start` allows session creation and board scans for
  sessions the service started.

To migrate an existing deployment:

- Add `capabilities` to each entry before upgrading.
- Use `["message", "console-start"]` to retain both grants, or list only the capability the
  service needs.
- Missing or unknown capabilities cause configuration loading to fail.

Entry rules:

- `relay_machine` must have an `AGENT_CONSOLE_COORDINATION_RELAYS` entry.
- The service daemon authenticates with that relay's token.
- `owners` must be configured principals. Root and interactive testers cannot be owners of service starts.
- `machines` must be configured machines.
- A request is admitted only when its target machine is also in the owner's own machine
  allowlist.

Optional roles:

- Only the admission can grant the coordinator messaging identity with `"console_role": "coordinator"`.
- An admission can pin the native `session_role` to `coordinator` or `domain-coordinator`.
  A request with a different role fails.
- Without a pinned role, the service may supply a native `session.role`.
  Both coordinator roles require a root. A native role grants no messaging authority.

To rotate a generation without downtime, list both generations as separate entries, then
remove the old one.

## Session info

Use `GET /api/sessions/:machine/:id/info` with a console session that can read the target.
The response includes the session identity and these fields under `data`.

- `parent` is a session reference with an `href`, or null for an unknown or hidden parent.
  The link checks `created_at` so a reused ID cannot open a different session.
- `opener` appears only for a visible opening session with a different identity from the parent.
- `badge_source` gives the native role first (`kind: "role"` and `role`).
  Otherwise it gives `kind: "parent"` and `depth` inside a coordinator tree, or null outside one.

## Create

`POST /api/coordination/sessions/v1` with the relay bearer and an
`x-agent-session-operation-id` UUIDv7 header:

```json
{
  "source_service_id": "integration",
  "source_service_generation": "generation-1",
  "owner": "owner-a",
  "machine": "host-a",
  "session": {"agent": "claude", "cwd": "/abs/path", "lineage": {"…": "…"}}
}
```

- The request may not carry `source_session_id` or `source_incarnation`.
- The daemon sends a console start with `lineage.opener` set to null.
- A service admitted for `console-start` can name a parent owned by the selected owner.
  Both the service and the owner must have access to the active parent machine.
  Set `lineage.parent` to null for a root or supply `machine`, `session_id` and `session_created_at`.
- A session-scoped caller can name only itself, with its authenticated incarnation.
- `session` may not set `id`, `resume`, `console_role`, `work` or `origin`.
- `session.session_mode` is optional: `terminal` or `structured`. The edge passes it to the
  destination unchanged. Without it, the destination uses its own default.
- A 201 response names the `session_mode` that the destination reported. If the field is missing,
  the destination did not confirm the mode.
- The created session belongs to `owner` and has no launcher or dispatcher.
- The current parent chain determines tree membership and depth.

| Code | HTTP | Cause |
| --- | --- | --- |
| `console-start-service-unauthorized` | 403 | no `console-start` admission for this relay machine, service and generation |
| `console-start-service-owner-denied` | 422 | `owner` is not admitted for the service |
| `console-start-service-target-denied` | 422 | the destination or parent falls outside the service or owner scope |
| `invalid-request`, `lineage-invalid` | 400 | malformed request or operation id |
| `console-start-operation-conflict` | 409 | the operation id belongs to a different request |
| `console-start-unavailable` | 409 | the operation has no confirmed session |
| `invalid-session-mode`, `session-mode-not-selectable` | 400 | the destination does not know the mode, or the agent has no choice |
| `session-mode-unsupported` | 422 | the destination cannot run that mode; `error.details.reason_code` says why |
| `session-mode-config-invalid` | 422 | no mode was sent and the destination cannot read its default |

A mode refusal creates no session, and the edge never tries the other mode.

### Replace a session at capacity

For a service or managed start, set `session.replaces` to the full session ID on the destination
machine, for example `"worker_1"`. Omit the field for an ordinary start. Console forwards the ID unchanged.
The destination can admit one replacement at capacity. The caller closes the old session after cutover.

The new session's owner must own that exact ID on the destination. For a service, this is the selected
`owner`. For a managed start, it is the caller's owner. Console checks the grant before contacting a daemon.
A prefix never selects a longer ID.

| Code | HTTP | Cause |
| --- | --- | --- |
| `replaces-invalid` | 400 | Use a nonempty string of ASCII letters, digits, hyphens or underscores. Null and empty strings are invalid. |
| `replaces-unsupported` | 400 | An attested create (`attest_role: true`) includes `replaces`. |
| `replaces-forbidden` | 403 | The ID is unknown on the destination or belongs to another owner. |
| `session-capacity-exceeded` | 409 | The destination refused admission. See `error.details.active_sessions` and `error.details.max_active_sessions`. |

The active count includes the replacement and can exceed the limit.
Upgrade both daemons to agent-session v1.47.20 or later and deploy the updated edge before sending the field.

## Idempotency

The access database reserves relay machine, service ID and operation ID before any daemon
call, and keeps the record.

- An identical request replays `{"ok": true, "data": {"session": {"id", "agent",
  "session_incarnation"}}}` with HTTP 201.
- Changing `session.replaces` under the same operation ID
  returns `409 console-start-operation-conflict`.
- An exact retry by the same admitted service returns the confirmed session even if the old session's
  grant is gone. A different service must pass its own ownership check.
- A replay never reaches the target daemon, including after a generation rotation.
- The replay does not name the `session_mode`. Read it from the first response or the session row.
- The role recorded by the first create stays.
- An operation that failed is never recreated: submit a new operation id.
- An operation whose outcome is unknown can leave a running session with no owner.
- Neither a retry nor the scan reveals that session.
- So check the target machine before submitting a new id.

## Board scan

`GET /api/coordination/board/v1?source_service_id=&source_service_generation=&owner=&machine=`
passes the same admission and answers an `agent-session.board-view.v1`.

It holds only sessions that:

- this service started, under any generation;
- are owned by `owner` on `machine`;
- have a lineage with `opener: null`, including sessions that now have a parent.

These rules also apply when `owner` has `globalRead`.
A `root` filter that names a session outside the grant returns the same empty list as an unknown ID.

A `lineage.parent` whose session is outside the grant is returned as null,
so a null parent does not by itself mean a root.

Session-scoped parameters are refused on this query.

## Peer discovery and message delivery

Discovery:

- Send `GET /api/coordination/peers/v1` with the relay bearer.
- Add the `source_service_id` and `source_service_generation` query parameters.
- The edge derives the caller's machine from the bearer.
- Discovery returns peers owned by the service's admitted principals.
- Those peers are on machines allowed by both the admission and the peer's owner.

Delivery:

- The relay accepts the runtime's `agent-session.remote-service-message.v1` and
  `agent-session.remote-service-message.v2` envelopes.
- The edge checks the same admission against the source and recipient.
- It preserves the service origin through delivery.
- The recipient remains a session.
- The current runtime refuses replies to a service origin.

| Condition | Result |
| --- | --- |
| No `message` admission for the authenticated relay, service and generation | Both routes return HTTP 403 with `coordination-unauthorized` |
| Existing recipient outside the admitted owner and machine scope | HTTP 403 with `principal-forbidden` |

[daemon-spec]: https://github.com/sympoies/nils-cli/blob/main/crates/agent-session/docs/specs/session-coordination-v1.md

## Read-only service board

- The federated service board has a separate grant from console-start admission.
- Add `boardServiceGrants` to an ordinary entry in `AGENT_CONSOLE_PRINCIPALS`:

```json
{
  "service_id": "board-reader",
  "service_generation": "1",
  "source_machines": ["source"],
  "owners": ["owner-a", "owner-b"],
  "machines": ["source", "target"]
}
```

Grant rules:

- The field is an array of such entries.
- Grants apply deployment-wide.
- The principal entry holding a grant does not become the service identity.
- Every list must be nonempty and explicit.
- Source machines must have configured relays.
- Target machines and owners must be configured.
- Owners can include managed testers. Listing an interactive tester lets the service read its sessions.
  The tester gains no service access.
- Their principal machine allowlists do not further restrict this grant.
- Root and managed credentials cannot carry grants.
- Remove an entry to revoke it.

Access checks:

- A service may read only when the relay bearer identifies a listed source machine.
- Both service selectors must also match the grant exactly.
- Console-start admission does not confer board access.
- A board grant does not allow a service to start sessions.

### Request

The daemon sends `GET /api/coordination/board/service/v1` with:

- `source_service_id` and `source_service_generation`;
- the existing board filters.

| Condition | Result |
| --- | --- |
| Missing or mismatched grant | `403 board-service-denied` |
| Machine filter outside the grant | `403 board-service-denied` |
| Unknown query key | Rejected |
| Root filter with no granted match | HTTP 200 with an empty record list |

A root filter matches a granted session by machine and session ID:

- It can return the matching record itself.
- It can return descendants that reference that root.
- Each result stays within the grant and subject to the other filters.

### Response

- The response is the `agent-session.board-view.v1` object.
- It is scoped to the listed owners and machines.
- It has no interactive viewer decorations.
- Each granted machine appears with `available` and `last_seen_at`.
- A machine whose last read failed also has [`failure`](operator-runbooks.md#find-out-why-a-machine-is-unavailable).
- An unavailable machine indicates a partial view.
- Inactive machines are excluded.

| Field | Meaning |
| --- | --- |
| `truncated` | Whether the record limit was reached. |
| `grant_complete` | True only when the grant covers all configured non-root owners and active machines. It is independent of query filters and availability. |
| `excluded_owner_count` | Counts omitted owners without naming them. It can be zero when only a machine is omitted. |

- Read-only testers and send-only principals do not count as owners.
- Adding an interactive tester makes existing grants incomplete until they list its ID in `owners`.
  To keep a grant complete, update it in the same configuration change that adds the tester.
- A complete grant does not mean that the response is untruncated or every machine is available.

Record contents:

- Lineage parent and opener references outside the grant are null.
  A null `parent` therefore does not by itself mean a root; a root also
  carries the `subtree` annotation.
- Records include fields such as title, summary and working directory.
- The endpoint exposes no message bodies or write operations.
- The existing console-start reconciliation route retains its separate, single-machine scope.

## Cross-owner access to service roots

`AGENT_CONSOLE_CROSS_OWNER_SESSION_ACCESS` grants an explicit viewer access to:

- an owner's service-started roots;
- their same-owner recorded descendants.

Each rule names an owner, a viewer and one or more admitted service selectors:

```json
[{"owner":"owner-a","viewer":"viewer-b","services":[{"relay_machine":"source","service_id":"resident","machine":"target"}]}]
```

Selector rules:

- Each selector must match a configured `console-start` admission for that owner and target.
- Use separate service identities for roots with different sharing policies.
- Service generation can rotate without changing a selector.

Binding rules:

- The edge confirms a start against its ownership and incarnation before it can grant access.
- An unconfirmed reservation, different owner or replaced incarnation is not shared.
- Verified incarnation advancement retains the binding.
- Removing the rule revokes sharing without changing ownership.

Migration:

- The former session-ID selector is no longer accepted.
- Migrate policy and callers together with the edge.
- Starts recorded before confirmation support have no binding.
- Start them again through an admitted service; do not infer bindings from old reservations.
- Coordinate the cutover.
- Preserve the previous configuration and database backup for rollback.
