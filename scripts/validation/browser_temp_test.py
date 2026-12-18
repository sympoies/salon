"""Browser test runs must contain their Chrome temp files and reap them.

The runner hands every test run one temp root under the system temp
directory. Browser profiles and the browsers' own temp files land under
that root, the root is removed when the run ends (including on failure,
SIGINT and SIGTERM), and a root left by a run whose owner is dead is
swept before the next run starts.
"""

import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


REPO = Path(__file__).resolve().parents[2]

FAKE_NODE = '''#!/usr/bin/env python3
import json, os, subprocess, sys, time
with open(os.environ["CALLS_FILE"], "a") as output:
    output.write(json.dumps(sys.argv[1:]) + "\\n")
with open(os.environ["TMPDIRS_FILE"], "a") as output:
    output.write(os.environ.get("TMPDIR", "") + "\\n")
# Stand in for a browser test file: start a long-lived fake browser whose
# command line carries the run temp root, then exit without reaping it,
# the way a crashed test file would.
profile = os.path.join(os.environ.get("TMPDIR", "/tmp"), "fake-browser-profile")
browser = subprocess.Popen(
    [sys.executable, os.environ["FAKE_BROWSER"], "--user-data-dir=" + profile],
    start_new_session=True, stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
with open(os.environ["PIDS_FILE"], "a") as output:
    output.write(str(browser.pid) + "\\n")
time.sleep(float(os.environ.get("NODE_HOLD_SECONDS", "0")))
'''

FAKE_BROWSER = '''#!/usr/bin/env python3
import os, sys, time
for argument in sys.argv[1:]:
    if argument.startswith("--user-data-dir="):
        profile = argument.split("=", 1)[1]
        os.makedirs(profile, exist_ok=True)
        with open(os.path.join(profile, "DevToolsActivePort"), "w") as output:
            output.write("0\\n/devtools/browser/fake\\n")
time.sleep(300)
'''


class BrowserTempTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="salon-browser-temp-", dir="/tmp")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / "scripts").mkdir()
        shutil.copyfile(REPO / "scripts/test-ui.sh", root / "scripts/test-ui.sh")
        test_dir = root / "packages/ui/test"
        test_dir.mkdir(parents=True)
        (test_dir / "domAssertSafety.test.ts").touch()
        (test_dir / "layout.browser.test.ts").touch()
        bin_dir = root / "bin"
        bin_dir.mkdir()
        node = bin_dir / "node"
        node.write_text(FAKE_NODE)
        node.chmod(0o755)
        fake_browser = bin_dir / "fake-browser.py"
        fake_browser.write_text(FAKE_BROWSER)
        fake_browser.chmod(0o755)
        self.root = root
        self.run_base = root / "run-base"
        self.run_base.mkdir()
        self.calls = root / "calls"
        self.pids = root / "pids"
        self.tmpdirs = root / "tmpdirs"
        for path in (self.calls, self.pids, self.tmpdirs):
            path.write_text("")
        self.addCleanup(self._reap_recorded_browsers)

    def _reap_recorded_browsers(self):
        for line in self.pids.read_text().splitlines():
            try:
                os.kill(int(line), signal.SIGKILL)
            except (ProcessLookupError, ValueError):
                pass
        shutil.rmtree(self.run_base, ignore_errors=True)

    def _environment(self, **extra):
        env = dict(os.environ,
                   PATH=f"{self.root / 'bin'}:{os.environ['PATH']}",
                   CALLS_FILE=str(self.calls), PIDS_FILE=str(self.pids),
                   TMPDIRS_FILE=str(self.tmpdirs), TMPDIR=str(self.run_base),
                   FAKE_BROWSER=str(self.root / "bin/fake-browser.py"))
        env.pop("UI_TEST_SHARD", None)
        env.pop("NODE_TEST_CONTEXT", None)
        return env | extra

    def _run(self, **extra):
        return subprocess.run(["bash", str(self.root / "scripts/test-ui.sh"), "browser"],
                              env=self._environment(**extra), capture_output=True, text=True, timeout=60)

    def _recorded_pids(self):
        return [int(line) for line in self.pids.read_text().splitlines()]

    def _recorded_tmpdirs(self):
        return [line for line in self.tmpdirs.read_text().splitlines() if line]

    def _run_roots(self):
        return sorted(path.name for path in self.run_base.iterdir() if path.name.startswith("salon-ui-tests-"))

    @staticmethod
    def _wait_until(check, seconds=10.0):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if check():
                return True
            time.sleep(0.05)
        return check()

    @staticmethod
    def _alive(pid):
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def _spawn_orphan(self, profile):
        """Start a browser the run must reap; a direct child needs an explicit reap."""
        orphan = subprocess.Popen(
            [sys.executable, str(self.root / "bin/fake-browser.py"), f"--user-data-dir={profile}"],
            start_new_session=True, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def reap():
            if orphan.poll() is None:
                orphan.kill()
            orphan.wait()

        self.addCleanup(reap)
        return orphan

    def _dead_pid(self):
        process = subprocess.Popen([sys.executable, "-c", ""])
        process.wait()
        return process.pid

    def test_a_completed_run_contains_browsers_under_one_root_and_removes_it(self):
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        pids = self._recorded_pids()
        self.assertTrue(pids, "the stand-in browser test started a browser")
        for pid in pids:
            self.assertTrue(self._wait_until(lambda pid=pid: not self._alive(pid)),
                            f"browser {pid} is reaped when the run ends")
        recorded = self._recorded_tmpdirs()
        self.assertTrue(recorded)
        for entry in recorded:
            self.assertEqual(Path(entry).parent, self.run_base)
            self.assertTrue(Path(entry).name.startswith("salon-ui-tests-"),
                            "the test process sees the per-run temp root as TMPDIR")
        self.assertEqual(self._run_roots(), [], "the run temp root is removed")
        self.assertEqual(list(self.run_base.iterdir()), [],
                         "no browser temp entry is left in the system temp directory")

    def test_an_interrupted_run_reaps_its_browsers_and_leaves_at_most_one_root(self):
        run = subprocess.Popen(["bash", str(self.root / "scripts/test-ui.sh"), "browser"],
                               env=self._environment(NODE_HOLD_SECONDS="30"),
                               start_new_session=True, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(lambda: run.kill() if run.poll() is None else None)
        self.assertTrue(self._wait_until(lambda: bool(self._recorded_pids())),
                        "the stand-in browser test started a browser")
        os.killpg(run.pid, signal.SIGTERM)
        run.wait(timeout=30)
        self.assertNotEqual(run.returncode, 0, "an interrupted run does not report success")
        for pid in self._recorded_pids():
            self.assertTrue(self._wait_until(lambda pid=pid: not self._alive(pid)),
                            f"interrupted run reaps browser {pid}")
        self.assertLessEqual(len(self._run_roots()), 1,
                             "an interrupted run leaves at most one per-run root")
        cleanup = self._run()
        self.assertEqual(cleanup.returncode, 0, cleanup.stderr)
        self.assertEqual(self._run_roots(), [], "the next run removes the leftover root")

    def test_a_root_from_a_dead_run_is_swept_before_the_next_run(self):
        stale = self.run_base / f"salon-ui-tests-{self._dead_pid()}-STALE01"
        stale.mkdir()
        orphan = self._spawn_orphan(stale / "profile")
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self._wait_until(lambda: orphan.poll() is not None),
                        "the next run reaps browsers left by the dead run")
        self.assertFalse(stale.exists(), "the next run removes the stale root")
        self.assertEqual(self._run_roots(), [])

    def test_a_root_of_a_live_run_is_never_swept(self):
        live = self.run_base / f"salon-ui-tests-{os.getpid()}-LIVE0001"
        live.mkdir()
        orphan = self._spawn_orphan(live / "profile")
        self.addCleanup(lambda: shutil.rmtree(live, ignore_errors=True))
        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(live.exists(), "a concurrent run's root is kept")
        self.assertIsNone(orphan.poll(), "a concurrent run's browsers are kept")

    def test_a_runs_cleanup_spares_concurrent_and_foreign_browsers(self):
        # Hosts are shared: another run may be executing right now, and a real
        # Chrome may be running. This run's cleanup must match only its own
        # browsers, never a concurrent run's or a generic chrome/chromium one.
        concurrent_root = self.run_base / f"salon-ui-tests-{os.getpid()}-OTHER001"
        concurrent_root.mkdir()
        concurrent_browser = self._spawn_orphan(concurrent_root / "profile")
        # A browser whose profile sits outside every salon run root. A generic
        # chrome/chromium/headless pattern would catch it; the per-run root path
        # this runner kills by must not.
        foreign_browser = self._spawn_orphan(self.run_base / "chrome-foreign-profile")
        self.assertTrue(self._wait_until(
            lambda: concurrent_browser.poll() is None and foreign_browser.poll() is None),
            "the stand-in browsers are running before this run starts")

        result = self._run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._run_roots(), [concurrent_root.name],
                         "this run removed its own root and left the concurrent root alone")
        self.assertIsNone(concurrent_browser.poll(),
                          "this run's cleanup does not kill a concurrent run's browser")
        self.assertIsNone(foreign_browser.poll(),
                          "this run's cleanup does not kill a browser outside the run root")


if __name__ == "__main__":
    unittest.main()