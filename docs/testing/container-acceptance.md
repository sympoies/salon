# Container acceptance

These recipes check the container described in the
[container development guide](../container-development.md). Its
[Validation status](../container-development.md#validation-status) summarizes current results.

## Validation and acceptance

Run the [project gate](../../DEVELOPMENT.md#validation):

- It includes the actual workspace typecheck/build and `node --test docker/start.test.ts`.
- The startup tests use isolated process fixtures.
- They cover readiness, token separation, durable browser credentials and sessions.
- They also cover Codex workspace trust, Claude hook setup, failure and shutdown.

On Linux:

- Use the documented memory scope for build/test commands.
- Give an isolated BuildKit builder the same six-GiB memory and zero-swap budget.
- The client scope alone does not constrain a Docker daemon's build workers.

Check:

- non-root execution;
- authenticated assets/session writes/attach;
- refusal without browser authentication;
- token separation;
- state persistence.

## Recorded isolated checks

- The isolated smoke exercised real tmux input/output and socket reconnect.
- It used the core's authenticated emergency-shell route without starting a provider.
- Container recreation preserved the original state volumes and browser login token.
- The expired browser cookie required login again.
- The stopped shell was not silently recreated.
- Headless Chrome rendered login and the Codex session dialog.
- It retained authenticated access after reload at desktop and mobile sizes.

## Check Codex startup and tool execution

Run these tests in a fresh, locally built Compose workspace before authenticating Codex.

```bash
docker compose exec -T workspace node --test /opt/salon/docker/default-create.test.ts
docker compose exec -T -e SALON_CODEX_SMOKE=container workspace \
  node --test /opt/salon/docker/codex-runtime.test.ts
```

- The first test checks that managed Codex can inspect its processes and reach the sign-in
  prompt.
- The second checks that the Codex app-server starts with zero warnings and runs a local tool
  command.
- The release workflow runs the second test against the published image.

On a host with Codex installed, check the default sandbox with an isolated test config.

```bash
node --test docker/codex-runtime.test.ts
```

## Check Codex API-key prompt delivery offline

Start a fresh disposable container from a locally built image:

- Replace `salon:local` with its tag.
- Keep the same private runtime directory as Compose so managed Codex can open its socket.

```bash
docker run --name salon-offline-test --rm --detach --init --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges --memory 6g --memory-swap 6g \
  --user 1000:1000 --tmpfs /tmp:mode=1777 --tmpfs /run/salon:uid=1000,gid=1000,mode=0700 \
  --mount type=volume,destination=/home/node/Project/workspace \
  --mount type=volume,destination=/home/node/.codex \
  --mount type=volume,destination=/home/node/.claude \
  --mount type=volume,destination=/home/node/.local/state \
  --workdir /home/node/Project/workspace salon:local
```

Wait for the health check to return HTTP 200, then run the test. Stop the container when it
finishes.

```bash
docker exec salon-offline-test curl -fsS http://127.0.0.1:3000/healthz
docker exec salon-offline-test node --test /opt/salon/docker/codex-api-key.test.ts
docker stop salon-offline-test
```

- The test uses synthetic auth and a loopback provider that returns HTTP 503.
- It checks the initial prompt and durable Conversation receipt through the real edge and
  daemon.
- It confirms Codex reached the loopback endpoint.
- Real provider replies are covered by scheduled acceptance.

## Check Claude hooks and shared replies

Run this check in a fresh, disposable Compose workspace.

```bash
docker compose exec -T workspace node --test /opt/salon/docker/container-smoke.test.ts
```

- The check runs `agent-hook`.
- It verifies that startup configured the Claude hooks.
- It sends a shared outbox request to the real edge for a synthetic session.
- It requires no provider credentials.
- The release workflow runs it against the published image digest alongside the Compose smoke.

## Complete scheduled provider acceptance

- A fixture response, headless UI run or successful daemon inventory request cannot establish
  real-provider acceptance.
- The scheduled tester must complete official login, session creation, one real prompt/reply
  and browser reload.
- Record the exact source head, commands and remaining limits before handoff.
- No image, source archive or release is published by this developer flow.
