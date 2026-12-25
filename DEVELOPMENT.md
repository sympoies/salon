# Development

- Salon has three reusable core libraries and local package validation.
- The first self-host milestone covers Codex and Claude.
- It supports API-key and subscription authentication.
- See [README.md](README.md) for the intended user flow and acceptance status.

## Prerequisites

- Git.
- Bash 4 or newer.
- Python 3.11 or newer. `scripts/validation/check-scaffold.py` imports `tomllib`.
- ShellCheck.
- The `devlog` CLI from [nils-cli](https://github.com/sympoies/nils-cli).
- Node 24, selected from `.node-version`.
- pnpm 11.9.0, selected from `packageManager`.

The UI regression suite uses isolated headless Chrome fixtures:

- Install `google-chrome` or set the existing `CHROME_BIN` override.
- Every UI test run contains browser temp files in one per-run root under
  `TMPDIR` (default `/tmp`) and removes it when the run ends; a run killed
  before cleanup leaves its root behind, and the next run reaps it.
- The notice layout fixtures pin Liberation Sans and wait for it to load before measuring.
- Install `fonts-liberation` on Linux, or Liberation Sans on other platforms.
- A missing font fails with an installation message.
- Other fixtures retain the UI's system font stack.

## Install and build

- Install with `pnpm install --frozen-lockfile`.
- `pnpm build:packages` compiles the three libraries.
- `pnpm pack:core` creates local tarballs with provenance and digests.
- [Package consumption](docs/package-consumption.md) describes the outside-workspace consumer.
- [SDK release](docs/sdk-release.md) covers release prep and the separately authorized public
  release entrypoint.

Acceptance outside the package gate:

- Container build, browser login, reload and persistence checks have passed.
- The published image passes the Compose smoke check in
  [the publish workflow](.github/workflows/publish-image.yml).
- Signed-in provider acceptance still requires a scheduled run.
- See [Validation status](docs/container-development.md#validation-status).
- [Coordination resume](docs/coordination-resume.md) defines the authenticated edge relay
  contract and its separate deployment acceptance.

## Before editing

- Read [AGENTS.md](AGENTS.md). It owns the language, example and privacy rules.
- Inspect the files relevant to the requested change.
- Keep user-facing status and the intended user flow in README.
- Keep contributor commands and delivery rules here.
- Add durable supporting detail under `docs/` when a root entrypoint would become too long.
- Supply operator-specific values through local configuration.
- Do not add speculative frameworks, unused configuration or placeholder tests.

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

[The gate script](scripts/validate-project-dev.sh) runs these steps in order:

1. Requires Bash 4 and `git`, `python3`, `shellcheck` and `devlog` on PATH.
2. Installs and runs the scoped documentation lint (Markdown readability).
3. Runs `scripts/validation/check-scaffold.py`: Markdown file links and the validation contract.
4. Runs the validation unit tests: `python3 -m unittest discover -s scripts/validation -p '*_test.py'`.
5. Runs `bash -n` and ShellCheck on every `.sh` file under `scripts` and `.agents/scripts`.
6. Runs `devlog check` for devlog structure.
7. Runs `scripts/validation/check-whitespace.py`: Git whitespace in the committed change and
   the working tree.
8. Runs [core package validation](scripts/validate-core-packages.sh) (needs Node 24, npm and pnpm on PATH):
   - frozen install and core compilation (`pnpm run build:packages`);
   - typechecking, including `pnpm typecheck:scripts` for native Node tooling;
   - package tests;
   - boundary, privacy and [source manifest](docs/package-boundary.md#import-rules) checks (`pnpm run check:core`);
   - isolated packed-package consumption (`node --test scripts/package-consumption.test.ts`).
9. Runs the container startup tests: `node --test docker/start.test.ts`.
10. Builds the workspace: `pnpm --filter @salon/workspace run build`.

A documentation-only scope stops after step 7.

The browser checks are headless fixtures. Native/device and real provider acceptance remain
separate.

Success marker:

- The gate removes any stale success marker before checking.
- A successful full run on Linux writes `.cache/agent-validation/project-dev.ok`.
- On macOS the full local run reports partial validation and does not write that marker.
- Hosted Linux CI remains the full gate.
- The macOS run does not skip validation tests.

### Check documentation readability

- The gate installs the shared lint from agent-runtime-kit commit
  `1a72ec42076f78bd79976c176911ac0fb2f3bbc1` using its upstream npm lockfile.
- The [consumer instructions][docs-lint-consumer] describe this mechanism.
- The pinned checkout and dependencies stay under ignored `node_modules/`.
- Tests and lint do not fetch.
- The hosted cheap job uses the same gate, including for documentation-only PRs.

To install and run the scoped check separately:

```bash
bash scripts/install-docs-lint.sh
bash scripts/docs-lint.sh
```

`scripts/validation/docs-lint-files.txt` lists every maintained doc the check covers. To expand
coverage:

1. Clean a maintained document.
2. Add its repository-relative file path on a new line.
3. Run the scoped check.

Keep development logs, PR assets, licenses and generated files out of the list. Do not add
whole directories: historical and generated content must remain excluded.

[docs-lint-consumer]: https://github.com/sympoies/agent-runtime-kit/blob/1a72ec42076f78bd79976c176911ac0fb2f3bbc1/tools/docs-readability/README.md#use-in-another-repository

### Handle a stalled validation step

- A step that prints nothing for `VALIDATION_STALL_SECONDS` seconds is stopped.
- The default is 900; `0` disables the limit.
- A stopped step is named on stderr and fails the gate with status 124.
- Steps that keep printing are never stopped.
- A failed or killed step is named too.

UI test concurrency:

- `UI_TEST_CONCURRENCY` (default 3) sets how many UI test files run at once.
- Set it to `2` in a tight memory scope.
- Do not use `1` or a value above `3` for a run that includes the UI unit tests.
- [The test command contract](packages/ui/test/uiTestScript.test.ts) requires overlapping
  workers, at most three, and fails otherwise.

[VALIDATION.toml](VALIDATION.toml) declares the finish-line command and marker.
[The pre-PR dispatcher](.agents/scripts/pre-pr.sh) invokes that command.

### How CI selects checks

- [CI](.github/workflows/ci.yml) invokes the same dispatcher for main-branch pushes and pull
  requests, including forks.
- It runs on GitHub-hosted Ubuntu 24.04 runners.
- PRs use the merge-base path selector in `scripts/validation/ci_scope.py`.
- Documentation changes run the cheap checks.
- Edge and UI changes run their affected tests.
- Shared packages, root configuration, scripts, lockfiles, CI and unrecognized paths require
  the full suite.
- A rename checks both its old and new paths.
- Builds, typechecks, boundary/privacy and package consumption remain in every package run.

### Select a local validation scope

Local validation defaults to full coverage. To select a committed change's scope explicitly:

```bash
bash .agents/scripts/pre-pr.sh --base origin/main
```

Scoped runs remove the stale marker but never write the full validation marker.

### Interpret CI results

- Main pushes run the full suite unless the identical tree already passed a full PR run.
- That reuse needs the exact tested-tree witness in the PR run's successful required job.
- API errors or missing evidence fall back to full validation.
- Release validation continues to use the full default gate.
- Results appear in job logs and the workflow summary.
- The required check remains `Core package validation`.
- It fails if planning or any selected job fails, is cancelled, or is unexpectedly skipped.

### Run test shards

In CI:

- Core checks, edge tests, UI unit tests and UI browser fixtures run in parallel when runners
  are available.
- UI browser tests use four file shards and UI unit tests use three.
- That gives nine parallel validation jobs for full coverage.
- Core packed consumption and each UI browser shard probe or install Chrome.
- Every UI shard retains the assertion safety preflight and three-file worker limit.
- All selected shards must succeed, including for identical-tree reuse.

The full local gate runs unsharded:

- Packages test one after another: shared, then edge, then UI.
- Within the UI package, test files run 3 at a time by default (`UI_TEST_CONCURRENCY`).

Run one UI shard locally with `UI_TEST_SHARD=1/4 bash scripts/test-ui.sh browser` or
`UI_TEST_SHARD=1/3 bash scripts/test-ui.sh unit`:

- The shard must be `i/n` with positive integers and `i <= n`.
- An empty shard succeeds.
- An empty partition fails.

### Verify the CI devlog binary

- CI reuses an image-installed devlog only when its binary SHA-256 matches the pinned release
  artifact.
- Otherwise it downloads and verifies the existing pinned archive before extraction.
- Download limits and validation stay the same.

### Explain documentation and scaffolding checks

- Some documentation and build scaffolding has no practical failing behavior test.
- For those, explain the test-first waiver in the PR's `Test changes` section.
- List the substitute checks actually run.
- Add behavior tests when executable product behavior exists.
- Do not create no-op or implementation-mirroring tests.

### Testing guides

- [Testing docs](docs/testing/README.md) index the acceptance recipes and fixtures.
- [Conversation update latency](docs/testing/conversation-latency.md) measures push versus poll
  history updates.

## UI previews

The README previews are generated, not hand-edited. `pnpm capture:readme`:

- builds the workspace UI;
- starts a stand-in daemon that serves only the fictional "fernlight" scenario in
  `scripts/readme-previews/fixture.ts`;
- runs the real edge against it;
- drives headless Chrome (`CHROME_BIN`, default `google-chrome`);
- writes `docs/assets/readme/desktop-dark-1280.png` and `phone-paper-390.png`.

Rules:

- The clock, time zone and language are fixed.
- A rerun on the same Chrome and fonts reproduces the same bytes.
- Each image stays under 300 KB.
- On Linux run it in the memory-limited scope used for validation.
- Keep the scenario synthetic: no real hosts, accounts, people, session ids or paths.

## Delivery

- Use a focused branch and a reviewed pull request with a semantic commit message.
- Include `Test changes`, exact validation commands and remaining limitations in the PR
  description.
- A package gate pass does not establish application or provider acceptance.
- Release publication, deployment and repository visibility changes require a separate
  maintainer decision.
