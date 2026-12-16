# Container development

This operator guide covers a single non-root container. It holds:

- the shared, edge and UI packages;
- agent-session and tmux;
- the official Codex and Claude Code CLIs.

The default provider choices are available in the **New session** dialog. Each CLI handles its
own authentication.

## Validation status

Passed:

- isolated application and container build;
- authenticated HTTP and emergency shell transport;
- browser login/reload and volume persistence;
- the Compose smoke check against the published image, in
  [the publish workflow](../.github/workflows/publish-image.yml).

Still requires scheduled acceptance:

- official provider login;
- a real provider session and prompt/reply;
- conversation reconnect.

These checks use the canonical core packages. The application does not implement its own
session lifecycle.

Test recipes live in [Container acceptance](testing/container-acceptance.md).

## Start and authenticate

To run a published image instead of building, follow
[Start from the published image](../README.md#start-from-the-published-image). It covers the
image start, the smoke check and the browser token. Then:

- Add `-f compose.image.yaml` to every `docker compose` command below.
- The smoke script takes the Compose file as its first positional argument, not `-f`.

To build from a clean checkout:

```bash
docker compose up --build -d
docker compose ps
bash scripts/smoke-compose.sh compose.yaml
```

- The smoke script defaults to `compose.image.yaml`, so pass `compose.yaml` for a source build.
- If you started with `docker compose -p example`, pass the same project name after the Compose
  file: `bash scripts/smoke-compose.sh compose.yaml example`.
- An exported `COMPOSE_PROJECT_NAME` also sets the project for both commands.
- If you supply both, the smoke script uses its project argument.

Open `http://127.0.0.1:3000`. The browser requires its own Salon login token. Read it locally:

```bash
docker compose exec workspace cat /home/node/.local/state/salon/browser-token
```

- Keep this browser credential private.
- The daemon token is distinct and remains server-side.
- The browser uses the core's authenticated cookie, write and WebSocket attachment paths.
- Raw daemon ports are never published.

## Codex command isolation

The Salon image disables Codex's own command sandbox by default. The supplied Compose files
isolate commands instead:

- a non-root user;
- a read-only root filesystem;
- writable work and state volumes and temporary mounts;
- all Linux capabilities dropped;
- no privilege escalation;
- the published port bound to loopback.

Codex commands can access files available inside the container and use its network.

The default lives in the image's system configuration. Host installs keep their own Codex
sandbox settings.

## Set up provider authentication

- Choose one mode per provider.
- Keep credentials in the provider's named volume.
- Supply API keys through stdin from a private file or secret manager.
- Keep keys out of Compose, environment files, command arguments, shell history and the
  workspace.
- Salon uses a separate browser token.

### Codex API key

Pipe a key from a private file outside the checkout. Replace the example path with your own,
or use a secret manager command that writes the key to stdout.

```bash
docker compose exec -T workspace codex login --with-api-key < /path/to/private/codex-api-key
docker compose exec workspace codex login status
```

- Codex saves the credential in `provider-state`.
- To sign out and clear the cached key, close active Codex sessions and run
  `docker compose exec workspace codex logout`.
- Remove any saved source copy when you retire the key.

### Codex subscription login

Enable device-code login in your ChatGPT account or workspace if required. Follow the link and
code printed by Codex in your browser.

```bash
docker compose exec workspace codex login --device-auth
docker compose exec workspace codex login status
```

- To sign out and remove the cached subscription credential from `provider-state`, close
  active Codex sessions and run `docker compose exec workspace codex logout`.
- See the [Codex authentication guide][codex-auth] for both modes.

### Claude API key

Store the key from stdin in the `claude-state` volume. Claude Code reads it through its
[`apiKeyHelper` setting][claude-helper]. Replace the example path with your private key file,
or pipe the output of your secret manager command.

```bash
docker compose exec -T workspace sh -c 'umask 077; cat > "$CLAUDE_CONFIG_DIR/api-key"' \
  < /path/to/private/claude-api-key
```

Set `apiKeyHelper` in the existing settings file:

- The command updates that entry.
- It preserves the activity hooks and other settings in `claude-state`.
- If you already use another helper, edit its entry in `settings.json` to switch.

```bash
docker compose exec -T workspace node /opt/salon/docker/claude-api-key-helper.ts add
```

To remove API-key access, close active Claude sessions, remove the helper setting, and delete
the key file from the container.

```bash
docker compose exec -T workspace node /opt/salon/docker/claude-api-key-helper.ts remove && \
  docker compose exec workspace rm -f /home/node/.claude/api-key
```

- Run `docker compose exec workspace claude auth logout` to clear any cached login too.
- Remove any saved source copy when you retire the key.

### Claude subscription login

1. Remove the API-key helper and its key first if you are switching modes.
2. Start [Claude Code's official sign-in flow][claude-auth] in the running container.
3. Follow the printed instructions in your browser and choose your Claude subscription account.

```bash
docker compose exec workspace claude auth login
docker compose exec workspace claude auth status
```

To sign out and remove the cached subscription credential from `claude-state`, close active
Claude sessions and run `docker compose exec workspace claude auth logout`.

[codex-auth]: https://developers.openai.com/codex/auth
[codex-config]: https://developers.openai.com/codex/config-reference/
[claude-helper]: https://code.claude.com/docs/en/settings-reference#apikeyhelper
[claude-auth]: https://code.claude.com/docs/en/authentication
[claude-trust]: https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust

## Set workspace trust

On startup, Salon adds [Codex trust][codex-config] for the default working directory:

- The directory is `$HOME/Project/workspace` inside the container.
- The entry lives in `$CODEX_HOME/config.toml` on the `provider-state` volume.
- Restarts keep any existing trust decision and other settings.

To trust an additional mounted directory for Codex, edit that same file:

- Use the absolute path as seen inside the container.
- If the file already has a project table for that path, set `trust_level` in the existing
  table.

```toml
[projects."/mnt/extra"]
trust_level = "trusted"
```

After signing in to Claude Code or setting up its API key, run this command in the container
workspace before creating a browser session.

```bash
docker compose exec -it workspace claude
```

1. Choose a text style and finish onboarding.
2. Review the folder and confirm [workspace trust][claude-trust].
3. Exit Claude and create the session in Salon.

Notes:

- The `claude-state` volume keeps these choices.
- Repeat setup for the same workspace only if you recreate that volume.
- For a newly mounted directory, add `--workdir` with its absolute container path before
  `workspace` in the command and confirm trust there.

### Claude activity hooks

At startup, Salon runs `agent-session activity setup --agent claude --apply`. The pinned CLI:

- adds hook handlers to `$CLAUDE_CONFIG_DIR/settings.json` in `claude-state`;
- preserves unrelated settings and hooks;
- skips rewriting a file that already has the managed handlers.

The hooks report activity as Claude Code runs. Provider sign-in and workspace trust still
require the steps above.

- The image supplies a digest-pinned policy for Claude activity only.
- Finish-line checks require a systemd user manager, cgroup v2 and user namespaces on the host.

If startup logs a hook setup warning, preview the problem from the running container:

- The setup command refuses unsafe settings files.
- It requires review before replacing legacy or drifted hook entries.

```bash
docker compose exec workspace agent-session activity setup --agent claude --dry-run
```

## Create and reconnect

1. In the browser, select the **New session** button.
2. Keep the dialog's **New** mode, choose Codex or Claude, and create a session.
3. Send a prompt and wait for the actual provider reply.
4. Reload and select the same session to verify conversation continuity.

Notes:

- The default working directory is the persisted workspace.
- The directory picker finds Git repositories under the container's `HOME/Project`.
- Initialize or clone a repository into the workspace volume to make it discoverable.
- A new browser login may require the same Salon token.

### Check restart persistence

On SIGTERM or SIGINT, the edge:

- stops accepting connections;
- closes WebSocket attachments;
- checkpoints its SQLite stores before exiting.

Shutdown limits:

- Shutdown is bounded to 10 seconds.
- A second signal or a timeout exits unsuccessfully.
- Set the container stop grace period to at least 10 seconds.
- The supplied Compose configuration uses 15 seconds.

```bash
docker compose stop
docker compose up -d
```

What survives:

- Named volumes preserve workspace files, provider login and history, and daemon records.
- The edge database at `$XDG_STATE_HOME/salon/access.sqlite` inside the container preserves
  Salon browser sessions and the Conversation shared reply outbox.
- That database lives in the `runtime-state` volume across restarts.
- Stopping the container ends live tmux processes.
- Durable session records and provider history survive.
- Resuming a stopped session remains owned by agent-session.

Reload versus restart:

- Browser reload while the container runs must reconnect to the same live session.
- Container restart is a separate persistence/resume check.
- `docker compose down` retains named volumes.
- Removing volumes destroys this local state.

## Installed runtime and licenses

- The pinned CLI runtime includes agent-session and agent-hook from nils-cli 1.42.6.
- The two nils-cli binaries come from the same digest-checked release archive.
- The image keeps the released nils-cli license/notices under `/opt/nils`.
- The runtime includes Codex 0.162.1.
- The image keeps the Codex license/notice under `/usr/local/share/licenses/codex`.
- The image keeps the official Claude Code 2.1.330 package's license and accompanying README
  under `/usr/local/share/licenses/claude`.
- The Claude Code binary is updated by rebuilding the image.
