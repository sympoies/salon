# Salon

Salon is a self-hostable chat workspace for coding agents.
It runs in a single container and you use it from a browser.

- Start a session with an agent and talk to it.
- Reconnect to the same session later, from the same or another device.

## Status

- The shared, edge and UI core libraries build and pack locally.
- An isolated consumer tests the packed libraries without workspace links.
  See [package consumption](docs/package-consumption.md).
- The container builds, starts and passes its smoke check.
- Browser login, reload and volume persistence checks have passed.
- Signed-in provider use still needs a scheduled acceptance run on a clean Linux host.
  See [container development](docs/container-development.md#validation-status).

The first self-host milestone covers Codex and Claude.
Each works with an API key or a subscription login.

## Preview

<p>
  <img src="docs/assets/readme/desktop-dark-1280.png" width="73.62%"
    alt="Salon in the Dark theme on a desktop browser: three session tiles,
      with the retry-backoff conversation open on the left, showing a plan,
      a diff, a test result, a chart and a scheduled notice">
  <img src="docs/assets/readme/phone-paper-390.png" width="24.38%"
    alt="Salon in the Paper theme on a phone: the retry-backoff conversation
      with a plan, a diff and a test result, and a reply composer at the bottom">
</p>

*UI preview with synthetic data: desktop in the Dark theme, phone in the Paper theme*

- The previews use fictional sessions from a stand-in daemon, not a provider session.
- To regenerate them, see [UI previews](DEVELOPMENT.md#ui-previews).

## Get started

The intended flow:

1. Start the workspace and run the smoke check.
2. Sign in to Salon with the browser token.
3. Set up provider login or an API key.
4. Create a session and send a prompt.
5. Get a reply from the provider.
6. Refresh the browser or reconnect to the same session.

The smoke check and the provider sign-in prompts work without provider credentials.

### Start from the published image

Each release publishes a `linux/amd64` image to `ghcr.io/sympoies/salon`.

- The publish workflow runs the smoke check against the pushed image.
- It then adds the pinned image reference to the release notes, under **Container image**.

To run it:

1. Copy `compose.image.yaml` and `scripts/smoke-compose.sh` from the same release tag.
2. Set `SALON_IMAGE` to the reference from the release notes.
3. Start the container and run the smoke check:

```bash
export SALON_IMAGE=ghcr.io/sympoies/salon@sha256:<digest-from-release-notes>
docker compose -f compose.image.yaml up -d --wait
bash scripts/smoke-compose.sh compose.image.yaml
```

About `compose.image.yaml`:

- It matches `compose.yaml`, but pulls `SALON_IMAGE` instead of building the checkout.
- Both bind port 3000 to loopback only.
- Both use named volumes, a read-only root, a memory limit, an init process,
  a non-root user and a health check.
- Compose refuses to start while `SALON_IMAGE` is unset.
- `--wait` returns once the health check passes, so the smoke check does not race startup.

### Build from source

```bash
docker compose up --build -d
```

Then use `compose.yaml` wherever this guide says `compose.image.yaml`.
[Container development](docs/container-development.md) covers the full source flow.

### Run the smoke check

The smoke check needs only `docker` and `curl`, and no provider credentials.
It prints one `PASS` or `FAIL` line for each check:

- The container is running.
- The container is healthy.
- `/healthz` answers.
- The published port is bound only to `127.0.0.1:3000`.
- No process runs as root.

Exit codes:

- `0`: all checks passed.
- `1`: a check failed.
- `2`: a required tool or the Compose file is missing.

With a custom Compose project name, pass it as the second argument:

```bash
bash scripts/smoke-compose.sh compose.image.yaml example
```

- An exported `COMPOSE_PROJECT_NAME` also works for both commands.
- The script argument wins over the environment variable.

### Sign in to Salon

1. Open `http://127.0.0.1:3000`.
2. Read the browser token in a private terminal:

   ```bash
   docker compose -f compose.image.yaml exec workspace cat /home/node/.local/state/salon/browser-token
   ```

3. Enter the token in the browser.

### Set up a provider

Set up the provider you will select in **New**:

| Provider | API key | Subscription |
| --- | --- | --- |
| Codex | [Codex API key](docs/container-development.md#codex-api-key) | [Codex device login](docs/container-development.md#codex-subscription-login) |
| Claude | [Claude API key](docs/container-development.md#claude-api-key) | [Claude browser login](docs/container-development.md#claude-subscription-login) |

## Use Salon

### Sign in another device

- Open **More → Settings → System → Devices**.
- A main-token sign-in can create a one-time QR, link or manual code.
- Compare both screens and confirm the account before you finish.
- Each device gets its own 30-day credential.
- The device list offers **Renew** and **Revoke**.
- Native apps can add **Scan QR** and **Open in app**.
  OS link registration and camera support belong to the app.

See the [device sign-in guide](docs/device-sign-in-guide.md) for the full flow.

### Choose the agent for a new session

- The **New** session dialog lists Claude and Codex.
- It also lists Antigravity on a machine that reports it can launch it.
- **Settings → Sessions → Default harness** picks the agent listed first and preselected.
  The default is **Claude**.
- The other agents follow in alphabetical order.
- If the default is not available on the chosen machine, the first listed agent is preselected.
- The choice is saved on this device.

### Customize the Settings display

Settings opens on **Display** the first time.
After that, it opens on the last category you used on this device.

**Session rows** (**Settings → Display → Session rows**):

- Uncheck an item to hide it from the page rail and page menu.
- Drag the handles or use the arrow buttons to change the order.
- The title always stays visible, at the end.
- Only the rail shows the repo badge, and only when it fits.

**Top bar usage** (**Settings → Display → Top bar usage**):

- Drag the handles or use the arrow buttons to put harnesses in order.
- Uncheck a harness to hide it. Uncheck all of them to remove the strip.
- New harnesses appear at the end.
- The Usage page uses the same order for its harness filter and cards.
  Unchecked harnesses still appear there, after the checked ones.

Salon saves both choices on this device.

### Read session previews and restore drafts

Session cards show a preview line:

- **Latest message** (default): the latest user or agent message.
  Older servers fall back to the last user prompt.
- **My last prompt**: your last prompt.
- Choose it in **Settings → Sessions → Card preview**.
- The choice is saved on this device, including the mobile layout.

Saved drafts:

- When the session runtime saves a draft, the session shows the save time.
- Open the conversation to read saved drafts.
- Restore one to the reply composer.
- Replacing existing text asks for confirmation.
- Restoring does not send the draft.

### Listen to a reply

- Select **Read aloud** on an assistant reply to send its text to a speech service.
- Select **Stop** to cancel loading or playback.
- Starting another reply stops the first.
- Salon refuses replies over the service's text limit before sending them.

Which service is used:

- The action appears only when a service offers speech synthesis.
- Salon uses the first service with a speech engine selected on this device.
- Otherwise it uses the first available synthesis service.
- It uses the service's default voice.

### Inspect agent tools

Tool rows:

- Live and saved conversations show compact tool rows
  when the runtime supplies typed history parts.
- Select a tool name to expand its input summary and result.
- File-edit results with unified diffs highlight added and removed lines.
- The runtime bounds summaries. Truncated results are marked.
- Session owners and root see owner display text when the runtime supplies it.
  Credentials stay masked.
- Shared viewers see the masked summaries.
- **Settings → Sessions → Conversation → Show tool calls** is on by default.
  Turn it off to hide tool calls and results right away.
  Text and attachments stay visible.

Thinking rows:

- Reasoning appears as **Thinking** rows with a character count.
- **Settings → Sessions → Conversation → Thinking blocks** sets how a row starts.
  See the table below.
- A folded row shows a one-line preview of the start of the reasoning.
  The label and count stay visible.
- Each row still toggles on its own.

| Thinking blocks | How a row starts |
| --- | --- |
| **Expanded** | Every block is open. |
| **Collapse long** (default) | Blocks longer than 300 characters are folded. |
| **Collapsed** | Every block is folded. |

Both choices are saved on this device.

### Track outgoing replies and attachments

| Reply status | Meaning |
| --- | --- |
| **Uploading** | Saved on this device. |
| **Queued** | Accepted by the server. |
| **Sending** | An attempt is in progress. |
| **Sent** | Delivery is confirmed. |

A refused reply stays visible with its available recovery actions.

How the queue sends:

- The server sends queued replies in order while the session is running, even mid-turn.
- It holds them while the session waits at a permission prompt.
- A reply that waits more than 5 minutes is refused and waits for your **Retry**.
  A reply held at a permission prompt gets 15 minutes.

**Delivery unconfirmed** means a reply may already have arrived:

- Salon does not send that attempt again.
- Later replies wait up to 2 minutes. Then the server continues the queue
  without resending the attempt.
- When the transcript shows the reply, Salon marks it delivered and the notice disappears.
- The sender or session owner can press **Mark as sent** once after checking the session.
  This continues the queue and removes the attempt's saved text and pending share.
  Nothing is resent.
- Only the sender or the session owner can mark an attempt.
- A pending receipt must be at least 30 seconds old before the queue can continue.
- Salon keeps the request identity for receipt lookup.
- Delivered replies lose their saved text when they leave the bounded queue history.

Other actions:

- **Refresh conversation** reloads this session's history on this device.
  It clears local echoes the server or transcript confirmed.
- Right-click, long-press or use the keyboard menu key on an outgoing reply to copy its text.

Transfer from an older browser queue:

- Up to 2,500 pending or undecided replies and 2 MiB, per principal and session.
- Sent and discarded history does not count toward this share.
- The first transfer can exceed the normal 256-reply queue limit.
  Later transfers must fit that limit.
- A transfer request can hold about 8 MiB.
- If a transfer exceeds a limit, its replies stay on that device.
  Copy any text you need and dismiss replies to shrink the batch.
- A reply that was attempted before may already have arrived.

Server storage limits:

- Up to 10,000 active replies, visible history and retired attempts in total.
- Up to 2,500 retired attempts per sender, and 5,000 across the server.
- If a retirement limit is reached, the attempt keeps using the pending share.

Attachments:

- The outbox shows sanitized upload names.
- New raster images show a local preview while the reply is pending or refused.
- History shows the original name when the runtime supplies it.
  Otherwise it shows a neutral image or file-kind label.
- Other files appear as cards with the name or kind, the size when known, and a copy icon.
- Long file names wrap, so the extension stays visible.
- Select a file card to copy its file path.

External images:

- Salon does not load external images.
- A refused one shows "External image, not loaded" and its source origin when known.
- **Open in browser** appears when the full link is in the message text.

## Contribute

- [DEVELOPMENT.md](DEVELOPMENT.md): prerequisites, validation and delivery.
- [AGENTS.md](AGENTS.md): contributor instructions.
- [Development log](docs/devlog/README.md): durable implementation context.
- [Package consumption](docs/package-consumption.md): build and use the core packages.
- [SDK changelog](docs/sdk-changelog.md): changes in each SDK release.
- [SDK release](docs/sdk-release.md): release prep and the public release entrypoint.

## License

- [MIT](LICENSE), copyright Salon contributors.
- Bundled fonts keep their own
  [SIL Open Font License and notices](packages/ui/src/fonts/LICENSE.md).
