#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root/packages/ui"
kind="${1:?Expected unit, browser or all}"
case "$kind" in unit|browser|all) ;; *) exit 2 ;; esac
shard_args=()
if [[ -n "${UI_TEST_SHARD:-}" ]]; then
  if [[ ! "$UI_TEST_SHARD" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]] ||
     ! python3 -c 'import sys; i, n = map(int, sys.argv[1].split("/")); sys.exit(i > n)' "$UI_TEST_SHARD"; then
    printf 'Invalid UI_TEST_SHARD: expected i/n with 1 <= i <= n.\n' >&2
    exit 2
  fi
  shard_args+=("--test-shard=$UI_TEST_SHARD")
fi
# Test files can use 1-2 GB each; lower this in a tight memory scope.
concurrency="${UI_TEST_CONCURRENCY:-3}"
if [[ ! "$concurrency" =~ ^[1-9][0-9]*$ ]]; then
  printf 'Invalid UI_TEST_CONCURRENCY: expected a positive integer.\n' >&2
  exit 2
fi
# Browser fixtures allocate profiles and their own temp files through TMPDIR.
# One root per run contains all of them, so the run can remove everything it
# left behind when it ends.
temp_base="${TMPDIR:-/tmp}"

# Shut the run's browsers down before their files are removed: Chrome's
# subprocesses can still write profile files after the main process exits.
stop_browser_tree() {
  local root="$1"
  command -v pkill >/dev/null 2>&1 || return 0
  pkill -TERM -f "$root" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    pgrep -f "$root" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
  pkill -KILL -f "$root" 2>/dev/null || true
  for _ in 1 2 3; do
    pgrep -f "$root" >/dev/null 2>&1 || return 0
    sleep 0.2
  done
}

# A run killed before its cleanup leaves its root behind. The root name
# carries the owner's process id; a live owner keeps its root, so a
# concurrent run is never swept.
sweep_stale_roots() {
  local base="$1" stale_root stale_pid
  for stale_root in "$base"/salon-ui-tests-*; do
    [[ -d "$stale_root" ]] || continue
    stale_pid="${stale_root##*salon-ui-tests-}"
    stale_pid="${stale_pid%%-*}"
    [[ "$stale_pid" =~ ^[0-9]+$ ]] || continue
    if kill -0 "$stale_pid" 2>/dev/null; then continue; fi
    stop_browser_tree "$stale_root"
    rm -rf -- "$stale_root" 2>/dev/null || true
  done
}

sweep_stale_roots "$temp_base"
run_root="$(mktemp -d "$temp_base/salon-ui-tests-$$-XXXXXXXX")"
export TMPDIR="$run_root"

tests_finished=false
cleanup_run_root() {
  local status=$?
  trap - EXIT INT TERM
  # Bash 3.2 reports status 0 here when an unset variable stops the script.
  if [[ "$status" -eq 0 && "$tests_finished" != true ]]; then status=1; fi
  stop_browser_tree "$run_root"
  rm -rf -- "$run_root" 2>/dev/null ||
    printf 'warning: could not remove the browser temp root %s; a later run will sweep it\n' "$run_root" >&2
  exit "$status"
}
trap cleanup_run_root EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Node derives its default heap limit from the memory it can see, so a tight
# memory scope lowers it. Set it here; packages/ui's test script uses the same value.
export NODE_OPTIONS="${NODE_OPTIONS:-} --conditions=source --max-old-space-size=4096"
# Keep the assertion safety guard ahead of either test partition.
node --test test/domAssertSafety.test.ts
files=()
for file in test/*.test.ts; do
  browser=false
  case "$file" in
    *.browser.test.ts|test/headerCountAvailability.test.ts) browser=true ;;
  esac
  if [[ "$kind" == all || ( "$kind" == browser && "$browser" == true ) || ( "$kind" == unit && "$browser" == false ) ]]; then
    files+=("$file")
  fi
done
[[ ${#files[@]} -gt 0 ]] || { printf 'Empty UI test partition: %s\n' "$kind" >&2; exit 1; }
node --test --test-reporter=tap --test-concurrency="$concurrency" ${shard_args[@]+"${shard_args[@]}"} "${files[@]}"
tests_finished=true
