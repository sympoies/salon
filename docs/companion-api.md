# Companion API v1

The companion API lets a paired device read its owner's inbox and reply to a session.

- Inbox v1: a session puts a short prompter message in its owner's inbox.
- Paired devices poll that inbox and acknowledge messages.
- A message's reply target is the exact session incarnation that produced it.
- Reply v1: a paired companion submits a physically confirmed owner reply to that session.
- Both parts share one error envelope.

## Authentication

- Device routes require a live paired-device bearer or a paired browser's device cookie.
- An explicit credential takes precedence over cookies.
- The device credential identifies the owner; the edge derives the owner from it.
- Main credentials, managed tester credentials and no-auth mode cannot use these routes.
- Expiry, revocation and main credential changes follow the [device sign-in protocol](device-sign-in.md).
- Cookie-authenticated writes must pass the edge's normal origin check.

## Inbox

### List messages

Send `GET /api/prompter/v1/messages?limit=20&cursor=<cursor>` with device authentication.
A successful response uses HTTP 200.

```json
{
  "ok": true,
  "data": {
    "messages": [
      {
        "id": "12345678901234567890",
        "sender": "example-session",
        "body": "Which draft should we use?",
        "created_at": "2026-01-01T12:00:00.000Z",
        "color": "#C2E5F2",
        "urgent": true,
        "target": {
          "machine": "workstation",
          "session_id": "example-session",
          "incarnation": "example-incarnation"
        }
      }
    ],
    "next_cursor": "12345678901234567890"
  }
}
```

Fields:

- An ID is an opaque unsigned 64-bit decimal string. Keep it as a string.
- The edge sets `created_at` in UTC.
- The edge derives `sender` from the source session ID.
- The optional `color` and `urgent` fields are omitted when the producer omits them.
- Display the body as plain text.

Paging:

- The default limit is 20, with an inclusive range of 1 to 100.
- Omit `cursor` to start at the oldest retained message.
- The edge lists messages in insertion order, including acknowledged messages.
- Each page advances `next_cursor` to its last message.
- An empty page returns the input cursor, or `null` when none was supplied.
- Poll again from that position to see new messages.

Cursors:

- Save the cursor after processing the page.
- Reusing an earlier cursor can replay messages with the same IDs.
- Deduplicate by ID.
- Omit the cursor to replay the retained inbox after a lost checkpoint or HTTP 410.
- Cursors are owner-scoped and usable while their anchor messages are retained.
- A syntactically valid cursor that cannot be resolved for the owner returns the same HTTP 410.

Retention:

- Messages and their acknowledgement records are available for seven days from creation.
- The edge persists them across restart when a state database is configured.
- An owner can have up to 1,000 retained messages.
- At capacity, ingress returns HTTP 429 until space becomes available.

### Acknowledge a message

Send `POST /api/prompter/v1/messages/<id>/ack` with the same device authentication
and the following `application/json` body.

```json
{
  "state": "displayed",
  "idempotency_key": "0e4080c1-72d4-428c-a7b7-0e08c336d671"
}
```

States:

- Use `displayed` after presentation and `read` after a read action.
- The stored state for an owner's message only advances, with `read` taking precedence.
- Success is HTTP 200 with `{"ok":true,"data":{"id":"12345678901234567890","state":"displayed"}}`.
- The receipt reports the effective state at the time of the acknowledgement.

Idempotency keys:

- Use a fresh key for each logical acknowledgement and reuse it on retry.
- A key has 1 to 128 ASCII letters, digits, periods, underscores or hyphens.
- It is scoped to the owner and retained with its message.
- The same key, message and requested state return the original receipt.
- Reusing a key with a different message or state returns HTTP 409 when the requested message
  is visible to the owner.
- Each message accepts up to 64 distinct keys.
- Retries of accepted keys work at that limit.
- A missing, expired or foreign message returns HTTP 404.
- The request body limit is 1 KiB.

### Submit from an owned session

The producer's daemon sends `POST /api/coordination/prompter/v1/messages` with
its configured relay bearer and the following `application/json` body.

```json
{
  "source_session_id": "example-session",
  "source_incarnation": "example-incarnation",
  "body": "Which draft should we use?",
  "color": "#C2E5F2",
  "urgent": true
}
```

Authority:

- The edge takes the machine from the authenticated relay.
- It requires a current coordination-capable source session on that machine.
- It requires an exact ownership grant and a configured owner with access to the machine.
- Producer ingress requires multi-user ownership storage.
- An owner's coordinator session can use this same route with its own session identity.
- The source grant determines the only owner and target.
- Cross-owner messaging rules and service admissions grant no inbox authority.
- The request accepts only the fields shown above.

Body and result:

- The body must contain non-whitespace text and fit in 4,096 UTF-8 bytes.
- The optional `color` is a six-digit hexadecimal RGB string with a leading `#`.
- The optional `urgent` is a boolean.
- The JSON request limit is 32 KiB.
- Success is HTTP 201 with `{"ok":true,"data":{"id":"12345678901234567890"}}`.
- Each accepted submission creates a message.
- If the result is lost, check the inbox before resubmitting to avoid a second message.

## Reply

A reply is a single attempt to submit a provider prompt to the exact session incarnation
that originated an inbox message.

### Confirm and send a reply

Confirmation:

- Show the owner the message, target and exact reply text.
- Send the request only after the owner explicitly confirms that reply on the device in hand.
- Changes to the message, target or reply text require fresh confirmation and a fresh key.

Send `POST /api/prompter/v1/replies` with an `application/json` body.

```json
{
  "idempotency_key": "c7dd04e2-9ad2-4c23-b17f-a15d9f9625ab",
  "message_id": "12345678901234567890",
  "target": {
    "machine": "workstation",
    "session_id": "example-session",
    "incarnation": "example-incarnation"
  },
  "text": "Use the second draft.",
  "confirmation": "physical"
}
```

Request rules:

- Copy the decimal string message ID and the exact `target` object from the inbox message.
- Use an idempotency key of 1 to 128 ASCII letters, digits, periods, underscores or hyphens.
- The request accepts only the shown fields.
- Its JSON limit is 32 KiB.
- Supply non-whitespace text up to 4,096 UTF-8 bytes.
- Line feeds are allowed.
- Other ASCII control characters and DEL are rejected.
- Both reply routes require a live paired-device credential, as described in [Authentication](#authentication).
- `physical` is the device's declaration of an explicit confirmation action.
- The edge rejects `test` and other confirmation kinds before claiming a reply.

### Read and recover the receipt

A claimed reply returns HTTP 200.

```json
{
  "ok": true,
  "data": {
    "receipt_id": "938138ad-73d9-47f7-bdf9-731fe09b8d5c",
    "status": "sent"
  }
}
```

| Status | Meaning |
| --- | --- |
| `sent` | The daemon confirmed prompt submission for the claimed incarnation. |
| `busy` | The daemon confirmed the session was busy and refused before submission. |
| `refused` | The edge or daemon confirmed the reply could not be submitted. |
| `uncertain` | Submission is in progress or its result could not be confirmed. |

Lookup:

- Send `GET /api/prompter/v1/replies/status?receipt_id=<receipt_id>`.
- Or send `GET /api/prompter/v1/replies/status?idempotency_key=<key>`.
- Use exactly one selector.
- A receipt ID is an opaque UUID.
- Lookups return the same HTTP 200 shape.
- They require a live device credential for the same owner.

Claims:

- Save the key before submitting.
- The edge atomically claims keys within the owner's scope.
- It records the receipt before attempting delivery.
- If requests overlap, only the first claim can submit input.
- The same key, message, target, text and confirmation return the original receipt with its current status.
- Reusing a key with different content for a message visible to the owner returns a typed conflict.

Recovery:

- A status lookup can resolve `uncertain` with a matching daemon receipt.
- It never submits input.
- Use the status lookup after a timeout or an uncertain result.
- A missing daemon receipt leaves the result uncertain.
- A new key starts a new operation.
- Use one only for a newly confirmed reply.

Storage:

- Receipts stay available for the inbox message's retention period.
- Each message accepts up to 64 distinct reply keys.
- Existing keys stay usable at that limit.
- The edge stores receipt metadata and a request fingerprint in its state database.
- Reply text and credentials are omitted from receipt storage, logs and errors.

### Fence delivery to the originating session

Checks:

- The edge requires the inbox message to belong to the device's owner.
- The requested tuple must match the stored tuple.
- Before dispatch, it checks the live session, current device credential, machine access and
  exact ownership grant.
- The edge sends a keyed prompt with the expected incarnation to the daemon.
- The daemon checks the incarnation at input admission.
- The daemon admits the prompt only when idle.
- The edge returns `refused` for a replaced session and never tries the new incarnation.

Text:

- The edge prepends the fixed line `[Companion reply]` and a line feed to the owner's text.
- The provider conversation receives the resulting text as owner input with the origin visible.
- The edge dispatches directly and leaves busy replies for the owner to reconsider.

## Errors

Envelope:

- Responses use `Cache-Control: no-store`.
- Failures carry `{"ok":false,"error":{"code":"invalid-request","message":"Invalid request."}}`.
- Branch on the code.
- Error messages, logs and diagnostic events omit credentials, message bodies and reply text.

### Inbox errors

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid-request` | Invalid query, JSON, fields or field format. |
| 401 | `unauthorized` | Missing, invalid, expired or revoked credential. |
| 403 | `device-required` | List or ack was called with another credential kind. |
| 403 | `cross-origin` | A cookie-authenticated write failed the origin check. |
| 403 | `source-forbidden` | The producer has no eligible source grant. |
| 404 | `message-not-found` | The message is unavailable to this owner. |
| 405 | `method-not-allowed` | The HTTP method is unsupported. |
| 409 | `idempotency-key-conflict` | The acknowledgement key already describes another request. |
| 409 | `session-incarnation-conflict` | The producer session has been replaced. |
| 410 | `cursor-expired` | The cursor has no retained anchor in this owner's inbox. |
| 413 | `body-too-large` | The request or message exceeds its byte limit. |
| 429 | `inbox-full` | The owner's retained inbox is at capacity. |
| 429 | `ack-limit` | The message has reached its distinct acknowledgement key limit. |
| 500 | `inbox-error` | The edge could not complete the inbox operation. |
| 503 | `source-unavailable` | Producer ingress or the source snapshot is unavailable. |

### Reply errors

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid-request` | Invalid JSON, fields or lookup selector. |
| 401 | `unauthorized` | Missing, invalid, expired or revoked credential. |
| 403 | `device-required` | Another credential kind was used. |
| 403 | `cross-origin` | A cookie-authenticated write failed the origin check. |
| 403 | `confirmation-required` | The confirmation kind is ineligible, including test confirmation. |
| 404 | `message-not-found` | The message is missing, expired or owned by another principal. |
| 404 | `receipt-not-found` | The receipt is missing, expired or owned by another principal. |
| 405 | `method-not-allowed` | The HTTP method is unsupported. |
| 409 | `idempotency-key-conflict` | The key already describes another request. |
| 409 | `reply-target-mismatch` | The requested target differs from the originating message target. |
| 413 | `body-too-large` | The request or reply exceeds its byte limit. |
| 429 | `reply-limit` | The message has reached its distinct reply key limit. |
| 500 | `inbox-error` | The edge could not complete the inbox operation. |
