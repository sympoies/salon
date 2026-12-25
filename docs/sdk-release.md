# SDK release

How the core SDK is prepared, published and verified.

- Audience: the release owner and the authorized publisher.
- Consumers install releases as described in [package consumption](package-consumption.md#install-a-published-release).
- Release notes for each version live in the [SDK changelog](sdk-changelog.md).

## Prepare a release

A release-prep PR sets the new version and records its changes. It updates:

- `version` in `package.json` and in each of `packages/shared`, `packages/edge` and `packages/ui`.
- `version` in `scripts/release-core-sdk.ts`.
- The version fixtures and expected tag patterns in `scripts/test/sdk-release.test.ts`.
- The package metadata hashes (`importedSha256`) in `docs/core-source-manifest.json`.
- A new `## SDK x.y.z` entry at the top of [the SDK changelog](sdk-changelog.md).
- A development log entry under `docs/devlog/`.

A release-prep PR does not publish anything.

## Preserve published releases

- Existing tags `v0.1.0` through `v0.1.68` and their assets stay immutable.
- Making the repository public did not republish them,
  change their source or digests, or reuse a tag.
- A new publication needs separately approved version metadata and an unused tag.
- Source preparation does not authorize publication.
- The publisher uploads only `shared.tgz`, `edge.tgz`, `ui.tgz` and `manifest.json`.
- The manifest is the checksum record. No other asset format is created.
- Release assets are public to read, but publishing still needs an authorized credential
  with release write access. Readable assets do not authorize a publication.

## Publish a release

### Requirements

- A clean managed checkout at the exact approved full source SHA.
- Node 24, pnpm 11.9.0 and frozen installed dependencies.
- `agent-run`, `forge-cli`, `gh` and `tar`.
- The exact source's gate, CI and designated review.
- Release notes outside the checkout. They name the full SHA, approved PR and CI,
  package versions and compiled SDK scope.
  Application, provider and container acceptance stay separate.

### Run the entrypoint

The entrypoint runs `node scripts/release-core-sdk.ts` directly with Node 24 type stripping.
There is no tooling build step.
The edge scripts run as `.ts` in the checkout and ship as compiled `.js` in the edge package.

Dry run through the repository environment:

```bash
systemd-run --user --scope -p MemoryMax=6G -p MemorySwapMax=0 \
  agent-run exec --cwd "$salon_checkout" -- ./.agents/scripts/release.sh \
  "$approved_source_sha" "$release_notes_file" --dry-run
```

The publisher runs the same command without `--dry-run`, only under its existing release authorization.

### What the script checks

- The repository identity is public and visible.
- The source is clean, exact and already merged into `main`. `main` may have moved on since.
- Versions are fixed. A new publication needs an unused tag.
- It runs `pack:core`.
- It verifies the manifest source, cleanliness and versions.
- It verifies archive sizes, hashes and compiled-only payloads.
- It repeats the public-scope check before calling the native publisher.
- A dry run does the same local checks and `forge-cli release create --dry-run`. It does not publish.
- Releases are GitHub prereleases with `latest=false`.

## Verify a publication

After publishing, the entrypoint:

- Checks tag resolution and prerelease state.
- Checks four distinct uploaded asset IDs and their provider sizes and digests.
- Downloads each asset by ID and compares its bytes, including the manifest.
- Prints those identities on stdout.

### Failures and reruns

- An error names the command and arguments, the exit status or signal,
  and the last 4 KiB of stderr.
- For a transient provider error, rerun with the same approved source and notes.
- An existing tag must resolve to that exact source.
- On a rerun, the script rebuilds and checks local artifacts, then says it is resuming verification.
  It repeats all digest and byte checks.
  It does not create a release, upload assets or replace anything.
- A dry run also verifies an existing release without publishing.
- The script checks provider drafts separately from tags.
  A draft left before its tag exists stops the run before packing.
  The error names the draft and tag. The release owner decides how to finish or abandon it.
- A different source, missing or different assets, or an incomplete release refuses the rerun.
- A failed readback does not roll back or replace a release. Hand that state to the release owner.

## Downstream delivery

- The designated steward reviews the export PR after source review and producer validation.
- Release creation and asset upload need their own authorized release flow.
- Downstream acquisition verifies public asset bytes, source commit and digests
  before pinning those exact artifacts.
- Its install, tests and container build need no acquisition credential.
- Removing downstream vendored core follows the approved exact-artifact switch.
- The original three packaging, workflow and evidence test files and two native desktop
  configuration cases moved to their downstream overlay owner in commit
  `46bab91a207f5849c1b778ea3c10d2dc03a4a9c4`, keeping all 50 distribution cases.
  The source manifest preserves that history.
- The three core title-bar rendering cases stay in this repository.
- Package checks do not establish provider integration, container startup,
  native packaging or reconnect acceptance.
