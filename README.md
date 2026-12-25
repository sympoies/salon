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
    alt="Salon in the Dark theme with eight sessions across three pages,
      two conversations and a terminal awaiting approval. The conversations
      show a retry chart, a system notice, a mailbox report and Bash calls.">
  <img src="docs/assets/readme/phone-paper-390.png" width="24.38%"
    alt="Salon in the Paper theme on a phone: the retry-backoff conversation
      with a plan, a diff and a test result, and a reply composer at the bottom">
</p>

*Desktop in Dark and phone in Paper show the same retry change.*

- A stand-in daemon supplies eight fictional sessions and fixed terminal output.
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

The [user guide](docs/user-guide.md) has the full reference for each feature.

### Sign in another device

- Open **More → Settings → System → Devices** to pair a browser or app with a one-time code.
- Each device gets its own 30-day credential that you can renew or revoke.
- Details: [user guide](docs/user-guide.md#sign-in-another-device).
  The [device sign-in guide](docs/device-sign-in-guide.md) has the full flow.

### Choose the agent for a new session

- The **New** session dialog lists Claude, Codex and, where the machine supports it, Antigravity.
- **Settings → Sessions → Default harness** picks the preselected agent. The default is **Claude**.
- Details: [user guide](docs/user-guide.md#choose-the-agent-for-a-new-session).

### Customize the Settings display

- **Session rows** sets which session items show and in what order.
- **Top bar usage** sets which harnesses the usage strip shows, in what order,
  and whether it includes the 5-hour window.
- Details: [user guide](docs/user-guide.md#customize-the-settings-display).

### Read session previews and restore drafts

- Session cards preview the latest message or your last prompt.
- Saved drafts can be restored to the reply composer without sending them.
- Details: [user guide](docs/user-guide.md#read-session-previews-and-restore-drafts).

### Listen to a reply

- **Read aloud** speaks an assistant reply from a speech service in short pieces, and **Stop** cancels it.
- The action appears only when a service offers speech synthesis.
- Details: [user guide](docs/user-guide.md#listen-to-a-reply).

### Quote a reply

- **Quote** appends an assistant answer to the reply draft as a blockquote, after anything already typed.
- A long answer keeps its head and tail with an omission count between them.
- The button appears on assistant answers only in a conversation with a reply composer.
- Details: [user guide](docs/user-guide.md#quote-a-reply).

### Inspect agent tools

- Conversations show compact tool rows and **Thinking** rows you can expand.
- Settings can hide tool calls and set how thinking rows start.
- Details: [user guide](docs/user-guide.md#inspect-agent-tools).

### Track outgoing replies and attachments

- **Sending…** stays on a pending reply until the session reports an outcome.
- For **Unknown**, use **Check and resend**. Salon sends the text again by itself only when the first
  attempt is proven undelivered. For **Not delivered**, use **Resend**.
- Delivered replies have no badge. The transcript replaces the bubble when the turn appears.
- Attachments show names, previews or file cards. External images are not loaded.
- Details: [user guide](docs/user-guide.md#track-outgoing-replies-and-attachments).

## Contribute

- [All documentation](docs/README.md): the docs index, grouped by audience.
- [User guide](docs/user-guide.md): full reference for using Salon.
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
