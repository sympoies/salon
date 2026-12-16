# Development

Salon has three reusable core libraries and local package validation. The first
self-host milestone covers Codex and Claude with API-key and subscription
authentication. See [README.md](README.md) for the intended user flow and
acceptance status.

## Prerequisites

Use Git, Bash 4 or newer, Python 3.11 or newer, ShellCheck and the `devlog` CLI from
[nils-cli](https://github.com/sympoies/nils-cli). Select Node 24 from
`.node-version` and pnpm 11.9.0 from `packageManager`.

The UI regression suite uses isolated headless Chrome fixtures. Install `google-chrome` or
set the existing `CHROME_BIN` override. Browser fixture temporary files use `/tmp`.
The notice layout fixtures pin Liberation Sans and wait for it to load before measuring;
install `fonts-liberation` on Linux, or install Liberation Sans on other platforms.
A missing font fails with an installation message. Other fixtures retain the UI's system font stack.

Install with `pnpm install --frozen-lockfile`.

`pnpm build:packages` compiles the three libraries; `pnpm pack:core` creates local
tarballs with provenance and digests. [Package consumption](docs/package-consumption.md)
describes the outside-workspace consumer. [SDK release](docs/sdk-release.md) covers release
prep and the separately authorized public release entrypoint.

Application/container acceptance remains a separate milestone.
[Coordination resume](docs/coordination-resume.md) defines the authenticated
edge relay contract and its separate deployment acceptance.

## Before editing

Read [AGENTS.md](AGENTS.md) and inspect the files relevant to the requested change. Keep
user-facing status and the intended user flow in README; keep contributor commands and
delivery rules here. Add durable supporting detail under `docs/` when a root entrypoint
would otherwise become too long.

Use English, generic roles and neutral examples throughout repository files, commit
messages and pull requests. Keep secrets and private environment details out of repository
history. Supply operator-specific values through local configuration. Do not add
speculative frameworks, unused configuration or placeholder tests.

## Validation

Run the same gate used by the pre-PR dispatcher:

```bash
bash scripts/validate-project-dev.sh
```

On Linux, run validation within the standard memory-limited scope:

```bash
systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0 bash .agents/scripts/pre-pr.sh
```

### What the gate checks

With Node 24, npm and pnpm on PATH, the gate checks Markdown readability and links, its validation contract,
shell lint, devlog structure and Git whitespace across both the committed change and
working tree.

It runs frozen install, core compilation, typechecking (including `pnpm typecheck:scripts`
for native Node tooling), package tests, boundary/privacy checks and isolated
packed-package consumption. The browser checks are headless fixtures; native/device and
real provider acceptance remain separate.

It removes any stale success marker before checking. A successful full run on
Linux writes `.cache/agent-validation/project-dev.ok`. On macOS the full local
run reports partial validation and does not write that marker; hosted Linux CI
remains the full gate. The macOS run does not skip validation tests.

### Check documentation readability

The gate installs the shared lint from agent-runtime-kit commit
`1a72ec42076f78bd79976c176911ac0fb2f3bbc1` using its upstream npm lockfile.
The [consumer instructions][docs-lint-consumer] describe this mechanism.
The pinned checkout and dependencies stay under ignored `node_modules/`; tests and lint do not fetch.
The hosted cheap job uses the same gate, including for documentation-only PRs.

To install and run the scoped check separately:

```bash
bash scripts/install-docs-lint.sh
bash scripts/docs-lint.sh
```

`scripts/validation/docs-lint-files.txt` lists every maintained doc the check covers.
To expand coverage, clean a maintained document, add its repository-relative file path on a new line,
and run the scoped check. Keep development logs, PR assets, licenses and generated files out of the list.
Do not add whole directories: historical and generated content must remain excluded.

[docs-lint-consumer]: https://github.com/sympoies/agent-runtime-kit/blob/1a72ec42076f78bd79976c176911ac0fb2f3bbc1/tools/docs-readability/README.md#use-in-another-repository

### Handle a stalled validation step

A validation step that prints nothing for `VALIDATION_STALL_SECONDS` seconds (default 900,
`0` disables) is stopped, named on stderr and fails the gate with status 124; steps that
keep printing are never stopped. A failed or killed step is named too.

`UI_TEST_CONCURRENCY` (default 3) sets how many UI test files run at once. Set it to `2` in a
tight memory scope. Do not use `1` or a value above `3` for a run that includes the UI unit
tests: [the test command contract](packages/ui/test/uiTestScript.test.ts) requires
overlapping workers, at most three, and fails otherwise.

[VALIDATION.toml](VALIDATION.toml) declares the finish-line command and marker;
[the pre-PR dispatcher](.agents/scripts/pre-pr.sh) invokes that command.

### How CI selects checks

[CI](.github/workflows/ci.yml) invokes the same dispatcher for main-branch
pushes and pull requests, including forks, on GitHub-hosted Ubuntu 24.04 runners.

PRs use the merge-base path selector in `scripts/validation/ci_scope.py`: documentation
changes run the cheap checks; edge and UI changes run their affected tests. Shared
packages, root configuration, scripts, lockfiles, CI and unrecognized paths require the
full suite. A rename checks both its old and new paths.

Builds, typechecks, boundary/privacy and package consumption remain in every package run.

### Measure conversation update latency

The edge wakes a watched conversation from the daemon history change stream when the
daemon offers it, and otherwise polls every three seconds. A daemon answer of 422 keeps
polling; 429 or a lost stream falls back to polling with a backoff of at least the poll
interval, and a healthy stream keeps a 30 second reconcile read. A change reads
immediately after idle, then at most once per second per conversation while changes continue.
A fixture with a fake
producer compares both paths with synthetic transcripts:

```bash
cd packages/edge
NODE_OPTIONS=--conditions=source node test/historyChangeLatency.fixture.ts
```

It prints p50 and p95 latency from transcript append to the edge resource event and the
daemon message reads, including a mix of eight conversations with two active turns where the
push total must not exceed the poll total. It needs no daemon or provider session.

### Select a local validation scope

Local validation defaults to full coverage; use the following command to explicitly select
a committed change's scope:

```bash
bash .agents/scripts/pre-pr.sh --base origin/main
```

Scoped runs remove the stale marker but never write the full validation marker.

### Interpret CI results

Main pushes run the full suite unless the identical tree already passed a full PR run,
including the exact tested-tree witness in its successful required job. API errors or
missing evidence fall back to full validation. Release validation continues to use the
full default gate.

Results appear in job logs and the workflow summary. The required check remains `Core
package validation` and fails if planning or any selected job fails, is cancelled, or is
unexpectedly skipped.

### Run test shards

Core checks, edge tests, UI unit tests and UI browser fixtures run in parallel when
runners are available. UI browser tests use four file shards and UI unit tests use three,
giving nine parallel validation jobs for full coverage. Core packed consumption and each
UI browser shard probe or install Chrome.

Every UI shard retains the assertion safety preflight and three-file worker limit. All
selected shards must succeed, including for identical-tree reuse.

The full local gate continues to run all tests sequentially and unsharded.

Run one UI shard locally with `UI_TEST_SHARD=1/4 bash scripts/test-ui.sh browser` or
`UI_TEST_SHARD=1/3 bash scripts/test-ui.sh unit`. The shard must be `i/n` with positive
integers and `i <= n`; an empty shard succeeds, while an empty partition fails.

### Verify the CI devlog binary

CI reuses an image-installed devlog only when its binary SHA-256 matches the pinned
release artifact. Otherwise it downloads and verifies the existing pinned archive before
extraction; download limits and validation stay the same.

### Explain documentation and scaffolding checks

For documentation and build scaffolding without a practical failing behavior test, explain
the test-first waiver in the PR's `Test changes` section and list the substitute checks
actually run. Add behavior tests when executable product behavior exists; do not create
no-op or implementation-mirroring tests.

## UI previews

The README previews are generated, not hand-edited.

`pnpm capture:readme` builds the workspace UI, starts a stand-in daemon that serves only
the fictional "fernlight" scenario in `scripts/readme-previews/fixture.ts`, runs the real
edge against it and drives headless Chrome (`CHROME_BIN`, default `google-chrome`) to
write `docs/assets/readme/desktop-dark-1280.png` and `phone-paper-390.png`.

The clock, time zone and language are fixed, so a rerun on the same Chrome and fonts
reproduces the same bytes. Each image stays under 300 KB.

On Linux run it in the memory-limited scope used for validation. Keep the scenario
synthetic: no real hosts, accounts, people, session ids or paths.

## Delivery

Use a focused branch and a reviewed pull request with a semantic commit message. Include
`Test changes`, exact validation commands and remaining limitations in the PR description.

A package gate pass does not establish application or provider acceptance. Release
publication, deployment and repository visibility changes require a separate maintainer
decision.
