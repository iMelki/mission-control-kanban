#!/usr/bin/env python3
"""Unit and conditional POSIX integration tests for scripts/ci/install-playwright-deps.py."""

from __future__ import annotations

import importlib.util
import io
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stderr

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX hosts
    fcntl = None  # type: ignore[assignment]

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "scripts" / "ci" / "install-playwright-deps.py"
HAS_LINUX_SETSID_FCNTL = (
    sys.platform.startswith("linux")
    and os.name == "posix"
    and hasattr(os, "setsid")
    and fcntl is not None
)


def _load_module():
    spec = importlib.util.spec_from_file_location("install_playwright_deps", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


MOD = _load_module()
ProcessInfo = MOD.ProcessInfo
SIGTERM_SIGNAL = MOD.SIGTERM_SIGNAL
SIGKILL_SIGNAL = MOD.SIGKILL_SIGNAL


class ParsePsOutputTests(unittest.TestCase):
    def test_parse_ps_output_skips_blank_and_malformed_lines(self) -> None:
        raw = "\n   1     0     1     1\n  bad line here\n 202   201   202   202  \n  42   10   42\n"
        parsed = MOD.parse_ps_output(raw)
        self.assertEqual(
            parsed,
            [
                ProcessInfo(pid=1, ppid=0, pgid=1, sid=1),
                ProcessInfo(pid=202, ppid=201, pgid=202, sid=202),
            ],
        )


class DescendantClosureTests(unittest.TestCase):
    def test_transitive_closure_catches_s1_to_s2_and_s3_and_preserves_siblings(self) -> None:
        procs = [
            ProcessInfo(pid=1, ppid=0, pgid=1, sid=1),
            ProcessInfo(pid=50, ppid=1, pgid=50, sid=50),      # ancestor shell
            ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),   # supervisor (self)
            ProcessInfo(pid=101, ppid=50, pgid=101, sid=50),   # unrelated sibling
            ProcessInfo(pid=102, ppid=50, pgid=100, sid=50),   # sibling sharing self_pgid/self_sid
            ProcessInfo(pid=200, ppid=100, pgid=200, sid=200), # npx root in S1
            ProcessInfo(pid=201, ppid=200, pgid=200, sid=200), # sudo in S1
            ProcessInfo(pid=202, ppid=201, pgid=202, sid=202), # apt-get in sudo S2
            ProcessInfo(pid=203, ppid=202, pgid=202, sid=202), # dpkg in S2
            ProcessInfo(pid=204, ppid=203, pgid=204, sid=202), # postinst in S2 new pgid
            ProcessInfo(pid=205, ppid=1, pgid=202, sid=202),   # orphaned S2 member
            ProcessInfo(pid=206, ppid=203, pgid=206, sid=206), # nested S3 child
        ]
        targets, sids, pgids = MOD.compute_descendant_closure(
            procs, root_pid=200, self_pid=100, self_pgid=100, self_sid=50
        )
        self.assertEqual(targets, {200, 201, 202, 203, 204, 205, 206})
        self.assertEqual(sids, {200, 202, 206})
        self.assertEqual(pgids, {200, 202, 204, 206})
        self.assertTrue(targets.isdisjoint({1, 50, 100, 101, 102}))

    def test_strict_exclusion_of_protected_pids_and_ancestors(self) -> None:
        procs = [
            ProcessInfo(pid=1, ppid=0, pgid=1, sid=1),
            ProcessInfo(pid=40, ppid=1, pgid=40, sid=40),       # grandparent
            ProcessInfo(pid=50, ppid=40, pgid=50, sid=50),      # parent / self_sid
            ProcessInfo(pid=99, ppid=50, pgid=99, sid=50),      # self_pgid leader
            ProcessInfo(pid=100, ppid=99, pgid=99, sid=50),     # supervisor
            ProcessInfo(pid=105, ppid=50, pgid=99, sid=50),     # sibling sharing pgid & sid
            ProcessInfo(pid=200, ppid=100, pgid=200, sid=200),  # root_pid
            ProcessInfo(pid=201, ppid=200, pgid=99, sid=50),    # child somehow keeping self_sid/pgid
        ]
        targets, sids, pgids = MOD.compute_descendant_closure(
            procs, root_pid=200, self_pid=100, self_pgid=99, self_sid=50
        )
        self.assertEqual(targets, {200, 201})
        self.assertEqual(sids, {200})
        self.assertEqual(pgids, {200})
        self.assertTrue(targets.isdisjoint({1, 40, 50, 99, 100, 105}))

        for protected_root in (1, 40, 50, 99, 100):
            empty_t, empty_s, empty_g = MOD.compute_descendant_closure(
                procs, root_pid=protected_root, self_pid=100, self_pgid=99, self_sid=50
            )
            self.assertEqual((empty_t, empty_s, empty_g), (set(), set(), set()))


class TeardownAndLockTests(unittest.TestCase):
    def test_teardown_skips_sigkill_when_tree_exits_during_grace_poll(self) -> None:
        snapshots = iter(
            [
                [
                    ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                    ProcessInfo(pid=200, ppid=100, pgid=200, sid=200),
                    ProcessInfo(pid=202, ppid=200, pgid=202, sid=202),
                ],
                [ProcessInfo(pid=100, ppid=50, pgid=100, sid=50)],
            ]
        )
        signals_sent: list[tuple[int, int]] = []

        class FakeProc:
            pid = 200

            def poll(self) -> int:
                return 0

            def wait(self, timeout: float | None = None) -> int:
                return 0

        clock = [0.0]

        def fake_sleep(dt: float) -> None:
            clock[0] += dt

        survivors = MOD.terminate_process_tree(
            FakeProc(),
            200,
            kill_after=15.0,
            poll_interval=0.25,
            snapshot_fn=lambda: next(snapshots),
            signal_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            monotonic_fn=lambda: clock[0],
            sleep_fn=fake_sleep,
            self_ids=(100, 100, 50),
        )
        self.assertEqual(survivors, set())
        self.assertEqual(
            signals_sent,
            [(202, SIGTERM_SIGNAL), (200, SIGTERM_SIGNAL)],
        )

    def test_teardown_rescans_and_sigkills_survivors_including_new_s2_child(self) -> None:
        snapshots = [
            # Initial pre-kill snapshot
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=200, ppid=100, pgid=200, sid=200),
                ProcessInfo(pid=201, ppid=200, pgid=200, sid=200),
                ProcessInfo(pid=202, ppid=201, pgid=202, sid=202),
            ],
            # First grace rescan: 200/201 exited, 202 orphaned and spawned 207 in S2
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=202, ppid=1, pgid=202, sid=202),
                ProcessInfo(pid=207, ppid=202, pgid=202, sid=202),
            ],
            # Second grace rescan: still alive past deadline
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=202, ppid=1, pgid=202, sid=202),
                ProcessInfo(pid=207, ppid=202, pgid=202, sid=202),
            ],
            # Final post-SIGKILL scan
            [ProcessInfo(pid=100, ppid=50, pgid=100, sid=50)],
        ]
        idx = [0]
        signals_sent: list[tuple[int, int]] = []

        def fake_snapshot():
            snap = snapshots[min(idx[0], len(snapshots) - 1)]
            idx[0] += 1
            return snap

        class FakeProc:
            pid = 200

            def poll(self) -> int:
                return 0

            def wait(self, timeout: float | None = None) -> int:
                return 0

        clock = [0.0]

        def fake_sleep(dt: float) -> None:
            clock[0] += dt

        survivors = MOD.terminate_process_tree(
            FakeProc(),
            200,
            kill_after=0.2,
            poll_interval=0.2,
            snapshot_fn=fake_snapshot,
            signal_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            monotonic_fn=lambda: clock[0],
            sleep_fn=fake_sleep,
            self_ids=(100, 100, 50),
        )
        self.assertEqual(survivors, set())
        self.assertIn((207, SIGTERM_SIGNAL), signals_sent)
        self.assertIn((207, SIGKILL_SIGNAL), signals_sent)
        self.assertIn((202, SIGKILL_SIGNAL), signals_sent)

    def test_send_signal_eperm_falls_back_to_sudo_kill(self) -> None:
        calls: list[list[str]] = []

        def deny_kill(pid: int, sig: int) -> None:
            raise PermissionError("operation not permitted")

        def fake_run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess[str]:
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "", "")

        MOD.send_signal(202, SIGTERM_SIGNAL, kill_fn=deny_kill, run_fn=fake_run)
        MOD.send_signal(202, SIGKILL_SIGNAL, kill_fn=deny_kill, run_fn=fake_run)
        self.assertEqual(
            calls,
            [
                ["sudo", "-n", "kill", "-TERM", "202"],
                ["sudo", "-n", "kill", "-KILL", "202"],
            ],
        )

    def test_lock_wait_fails_closed_with_diagnostics_and_aborts_retry(self) -> None:
        clock = [0.0]
        launch_count = [0]

        def fake_sleep(dt: float) -> None:
            clock[0] += dt

        def always_held(path: str) -> tuple[bool, str]:
            return False, "held by pid 999"

        ok, blocked = MOD.wait_for_locks(
            ["/tmp/fake-dpkg.lock"],
            lock_wait=1.0,
            poll_interval=0.4,
            check_fn=always_held,
            monotonic_fn=lambda: clock[0],
            sleep_fn=fake_sleep,
        )
        self.assertFalse(ok)
        self.assertEqual(blocked, [("/tmp/fake-dpkg.lock", "held by pid 999")])

        def fail_if_launched(*args, **kwargs):
            launch_count[0] += 1
            raise AssertionError("Popen must not run when lock-wait fails closed")

        err = io.StringIO()
        with redirect_stderr(err):
            rc = MOD.run_with_retries(
                ["npx", "playwright", "install-deps", "chromium"],
                attempts=3,
                lock_wait=0.5,
                poll_interval=0.25,
                lock_paths=["/tmp/fake-dpkg.lock"],
                popen_fn=fail_if_launched,
                lock_wait_fn=lambda paths, **kw: (False, [("/tmp/fake-dpkg.lock", "held")]),
            )
        self.assertEqual(rc, 1)
        self.assertEqual(launch_count[0], 0)
        self.assertIn("fail-closed", err.getvalue())
        self.assertIn("/tmp/fake-dpkg.lock", err.getvalue())

    def test_mocked_unix_negative_proof_escaped_s2_lock_holder(self) -> None:
        """Reproduce Bugbot S1-only failure and verify fixed supervisor releases lock & retries."""
        state = {
            "s1_alive": True,
            "sudo_alive": True,
            "s2_alive": True,
            "sibling_alive": True,
            "lock_held": True,
            "attempts": 0,
        }

        def current_table() -> list[ProcessInfo]:
            rows = [
                ProcessInfo(pid=1, ppid=0, pgid=1, sid=1),
                ProcessInfo(pid=50, ppid=1, pgid=50, sid=50),
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
            ]
            if state["sibling_alive"]:
                rows.append(ProcessInfo(pid=101, ppid=50, pgid=101, sid=50))
            if state["s1_alive"]:
                rows.append(ProcessInfo(pid=200, ppid=100, pgid=200, sid=200))
            if state["sudo_alive"]:
                rows.append(ProcessInfo(pid=201, ppid=200, pgid=200, sid=200))
            if state["s2_alive"]:
                rows.append(ProcessInfo(pid=202, ppid=201, pgid=202, sid=202))
            return rows

        # Negative proof: old workflow logic only swept sid == S1 (200), missing S2 (202).
        naive_s1_only = {p.pid for p in current_table() if p.sid == 200}
        self.assertEqual(naive_s1_only, {200, 201})
        self.assertNotIn(202, naive_s1_only)
        self.assertTrue(state["lock_held"])

        # Fixed supervisor: catches 202 across S1 -> S2, SIGKILLs survivor, frees lock, keeps 101.
        def fake_signal(pid: int, sig: int) -> None:
            if pid == 101:
                state["sibling_alive"] = False
            elif pid == 200:
                state["s1_alive"] = False
            elif pid == 201:
                state["sudo_alive"] = False
            elif pid == 202 and sig == SIGKILL_SIGNAL:
                state["s2_alive"] = False
                state["lock_held"] = False

        class FakeAttemptProc:
            def __init__(self, attempt_num: int) -> None:
                self.attempt_num = attempt_num
                self.pid = 200

            def poll(self) -> int | None:
                return 0 if not state["s1_alive"] else None

            def wait(self, timeout: float | None = None) -> int:
                if self.attempt_num == 1 and state["s1_alive"]:
                    raise subprocess.TimeoutExpired("npx", timeout or 0)
                return 0

        def fake_popen(cmd, start_new_session: bool = False):
            self.assertTrue(start_new_session)
            state["attempts"] += 1
            if state["attempts"] == 1:
                state["lock_held"] = True
            return FakeAttemptProc(state["attempts"])

        clock = [0.0]

        def fake_sleep(dt: float) -> None:
            clock[0] += dt

        def fake_teardown(proc, root_pid, **kwargs):
            return MOD.terminate_process_tree(
                proc,
                root_pid,
                kill_after=0.2,
                poll_interval=0.1,
                snapshot_fn=current_table,
                signal_fn=fake_signal,
                monotonic_fn=lambda: clock[0],
                sleep_fn=fake_sleep,
                self_ids=(100, 100, 50),
            )

        def fake_lock_wait(paths, **kwargs):
            if state["lock_held"]:
                return False, [(paths[0], "held by 202")]
            return True, []

        # Attempt 1 starts with lock free until attempt 1 spawns holder.
        state["lock_held"] = False
        rc = MOD.run_with_retries(
            ["npx", "playwright", "install-deps", "chromium"],
            attempts=2,
            attempt_timeout=1.0,
            kill_after=0.2,
            lock_wait=1.0,
            retry_backoff=0.0,
            lock_paths=["/tmp/sim-dpkg.lock"],
            popen_fn=fake_popen,
            teardown_fn=fake_teardown,
            lock_wait_fn=fake_lock_wait,
            sleep_fn=fake_sleep,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(state["attempts"], 2)
        self.assertFalse(state["s2_alive"])
        self.assertFalse(state["lock_held"])
        self.assertTrue(state["sibling_alive"])

    def test_teardown_retains_discovered_pid_when_child_moves_session_and_root_exits(self) -> None:
        snapshots = [
            # Initial snapshot: child 201 is in S1 under root 200
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=200, ppid=100, pgid=200, sid=200),
                ProcessInfo(pid=201, ppid=200, pgid=200, sid=200),
            ],
            # Rescan 1: root 200 exited, 201 moved to sid=201, pgid=201, ppid=1
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=201, ppid=1, pgid=201, sid=201),
            ],
            # Rescan 2: 201 spawned 208 in its new session 201 and remains alive past grace deadline
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=201, ppid=1, pgid=201, sid=201),
                ProcessInfo(pid=208, ppid=201, pgid=201, sid=201),
            ],
            # Final post-SIGKILL scan: all cleared
            [ProcessInfo(pid=100, ppid=50, pgid=100, sid=50)],
        ]
        idx = [0]
        signals_sent: list[tuple[int, int]] = []

        def fake_snapshot():
            snap = snapshots[min(idx[0], len(snapshots) - 1)]
            idx[0] += 1
            return snap

        class FakeProc:
            pid = 200

            def poll(self) -> int:
                return 0

            def wait(self, timeout: float | None = None) -> int:
                return 0

        clock = [0.0]
        survivors = MOD.terminate_process_tree(
            FakeProc(),
            200,
            kill_after=0.2,
            poll_interval=0.2,
            snapshot_fn=fake_snapshot,
            signal_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            monotonic_fn=lambda: clock[0],
            sleep_fn=lambda dt: clock.__setitem__(0, clock[0] + dt),
            self_ids=(100, 100, 50),
        )
        self.assertEqual(survivors, set())
        self.assertIn((201, SIGKILL_SIGNAL), signals_sent)
        self.assertIn((208, SIGKILL_SIGNAL), signals_sent)

    def test_teardown_kills_newly_discovered_survivors_during_final_rescan(self) -> None:
        snapshots = [
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=200, ppid=100, pgid=200, sid=200),
                ProcessInfo(pid=201, ppid=200, pgid=200, sid=200),
            ],
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=201, ppid=1, pgid=201, sid=201),
            ],
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=201, ppid=1, pgid=201, sid=201),
            ],
            # First post-SIGKILL rescan finds newly spawned child 209
            [
                ProcessInfo(pid=100, ppid=50, pgid=100, sid=50),
                ProcessInfo(pid=209, ppid=1, pgid=201, sid=201),
            ],
            # Follow-up scan after killing 209 confirms zero survivors
            [ProcessInfo(pid=100, ppid=50, pgid=100, sid=50)],
        ]
        idx = [0]
        signals_sent: list[tuple[int, int]] = []

        def fake_snapshot():
            snap = snapshots[min(idx[0], len(snapshots) - 1)]
            idx[0] += 1
            return snap

        class FakeProc:
            pid = 200

            def poll(self) -> int:
                return 0

            def wait(self, timeout: float | None = None) -> int:
                return 0

        clock = [0.0]
        survivors = MOD.terminate_process_tree(
            FakeProc(),
            200,
            kill_after=0.2,
            poll_interval=0.2,
            snapshot_fn=fake_snapshot,
            signal_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            monotonic_fn=lambda: clock[0],
            sleep_fn=lambda dt: clock.__setitem__(0, clock[0] + dt),
            self_ids=(100, 100, 50),
        )
        self.assertEqual(survivors, set())
        self.assertIn((201, SIGKILL_SIGNAL), signals_sent)
        self.assertIn((209, SIGKILL_SIGNAL), signals_sent)

    def test_negative_returncode_invokes_teardown_before_lock_check_and_retry(self) -> None:
        events: list[str] = []
        attempts = [0]

        class FakeProc:
            def __init__(self, attempt: int) -> None:
                self.attempt = attempt
                self.pid = 200 + attempt

            def wait(self, timeout: float | None = None) -> int:
                return -SIGTERM_SIGNAL if self.attempt == 1 else 0

        def fake_popen(cmd, start_new_session: bool = False):
            attempts[0] += 1
            events.append(f"popen:{attempts[0]}")
            return FakeProc(attempts[0])

        def fake_teardown(proc, root_pid: int, **kwargs) -> set[int]:
            events.append(f"teardown:{root_pid}")
            return set()

        def fake_lock_wait(paths, **kwargs):
            events.append("lock_wait")
            return True, []

        rc = MOD.run_with_retries(
            ["npx", "playwright", "install-deps", "chromium"],
            attempts=2,
            attempt_timeout=1.0,
            retry_backoff=0.0,
            lock_paths=["/tmp/sim-dpkg.lock"],
            popen_fn=fake_popen,
            teardown_fn=fake_teardown,
            lock_wait_fn=fake_lock_wait,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(
            events,
            ["lock_wait", "popen:1", "teardown:201", "lock_wait", "popen:2"],
        )

    def test_persistent_survivors_fail_closed_without_retry(self) -> None:
        attempts = [0]
        lock_checks = [0]
        sleeps: list[float] = []

        class FakeProc:
            pid = 200

            def wait(self, timeout: float | None = None) -> int:
                raise subprocess.TimeoutExpired("npx", timeout or 0)

        def fake_popen(cmd, start_new_session: bool = False):
            attempts[0] += 1
            return FakeProc()

        def fake_lock_wait(paths, **kwargs):
            lock_checks[0] += 1
            return True, []

        err = io.StringIO()
        with redirect_stderr(err):
            rc = MOD.run_with_retries(
                ["npx", "playwright", "install-deps", "chromium"],
                attempts=3,
                attempt_timeout=1.0,
                retry_backoff=5.0,
                lock_paths=["/tmp/sim-dpkg.lock"],
                popen_fn=fake_popen,
                teardown_fn=lambda proc, root_pid, **kw: {202},
                lock_wait_fn=fake_lock_wait,
                sleep_fn=lambda dt: sleeps.append(dt),
            )
        self.assertEqual(rc, 1)
        self.assertEqual(attempts[0], 1)
        self.assertEqual(lock_checks[0], 1)
        self.assertEqual(sleeps, [])
        self.assertIn("fail-closed", err.getvalue())
        self.assertIn("202", err.getvalue())

    def test_check_lock_via_sudo_handles_free_and_fail_closed(self) -> None:
        free_res = MOD._check_lock_via_sudo(
            "/var/lib/dpkg/lock",
            lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, "", ""),
        )
        self.assertEqual(free_res, (True, "free (sudo)"))

        held_res = MOD._check_lock_via_sudo(
            "/var/lib/dpkg/lock",
            lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, "", "sudo: a password is required"),
        )
        self.assertFalse(held_res[0])
        self.assertIn("sudo: a password is required", held_res[1])

    def test_main_parses_cli_flags_and_runs_command(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            absent_lock = str(Path(tmpdir) / "nonexistent.lock")
            rc = MOD.main(
                [
                    "--attempts",
                    "1",
                    "--attempt-timeout",
                    "10",
                    "--lock-path",
                    absent_lock,
                    "--",
                    sys.executable,
                    "-c",
                    "import sys; sys.exit(0)",
                ]
            )
            self.assertEqual(rc, 0)


def _is_pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    stat_res = subprocess.run(
        ["ps", "-o", "stat=", "-p", str(pid)],
        capture_output=True,
        text=True,
        check=False,
    )
    stat = stat_res.stdout.strip()
    return bool(stat) and not stat.startswith("Z")


def _wait_pid_dead(pid: int, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _is_pid_alive(pid):
            return True
        time.sleep(0.02)
    return not _is_pid_alive(pid)


def _is_posix_lock_free(lock_path: Path) -> bool:
    probe = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import fcntl, os, sys\n"
                "fd = os.open(sys.argv[1], os.O_RDWR)\n"
                "try:\n"
                "    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "    fcntl.lockf(fd, fcntl.LOCK_UN)\n"
                "except OSError:\n"
                "    sys.exit(1)\n"
                "finally:\n"
                "    os.close(fd)\n"
            ),
            str(lock_path),
        ],
        check=False,
    )
    return probe.returncode == 0


@unittest.skipUnless(
    HAS_LINUX_SETSID_FCNTL,
    "Linux setsid/fcntl live integration test (ps sid column required)",
)
class PosixIntegrationTests(unittest.TestCase):
    def test_negative_proof_and_supervisor_release_with_sibling_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            lock_path = tmp / "dpkg.lock"
            lock_path.write_text("", encoding="utf-8")
            holder_pid_file = tmp / "holder.pid"
            marker_file = tmp / "attempt1.done"

            child_script = tmp / "sim_installer.py"
            child_script.write_text(
                "import fcntl, os, pathlib, signal, subprocess, sys, time\n"
                "mode = sys.argv[1]\n"
                "lock_file, pid_file, marker = map(pathlib.Path, sys.argv[2:5])\n"
                "if mode == 'holder':\n"
                "    os.setsid()\n"
                "    signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                "    fd = os.open(str(lock_file), os.O_RDWR)\n"
                "    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "    pid_file.write_text(str(os.getpid()), encoding='utf-8')\n"
                "    time.sleep(60)\n"
                "if marker.exists():\n"
                "    sys.exit(0)\n"
                "marker.write_text('started', encoding='utf-8')\n"
                "subprocess.Popen([sys.executable, __file__, 'holder', str(lock_file), str(pid_file), str(marker)])\n"
                "deadline = time.monotonic() + 5.0\n"
                "while not pid_file.exists() and time.monotonic() < deadline:\n"
                "    time.sleep(0.02)\n"
                "time.sleep(60)\n",
                encoding="utf-8",
            )

            sibling = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            try:
                # 1. Negative proof: S1-only cleanup misses escaped setsid holder and leaves lock held.
                neg_proc = subprocess.Popen(
                    [sys.executable, str(child_script), "attempt", str(lock_path), str(holder_pid_file), str(marker_file)],
                    start_new_session=True,
                )
                deadline = time.monotonic() + 5.0
                while not holder_pid_file.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(holder_pid_file.exists(), "escaped setsid holder did not start")
                escaped_pid = int(holder_pid_file.read_text(encoding="utf-8").strip())
                os.killpg(neg_proc.pid, signal.SIGKILL)
                neg_proc.wait(timeout=5)
                self.assertTrue(_is_pid_alive(escaped_pid), "S1-only kill should miss S2 holder")
                self.assertFalse(_is_posix_lock_free(lock_path), "escaped S2 holder should keep lock")
                os.kill(escaped_pid, signal.SIGKILL)
                self.assertTrue(_wait_pid_dead(escaped_pid), "escaped S2 holder cleanup failed")

                # Reset state for fixed supervisor run.
                holder_pid_file.unlink(missing_ok=True)
                marker_file.unlink(missing_ok=True)
                self.assertTrue(_is_posix_lock_free(lock_path))

                # 2. Fixed supervisor run: attempt 1 times out, kills S2 holder, frees lock, attempt 2 passes.
                result = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "--attempts",
                        "2",
                        "--attempt-timeout",
                        "1.2",
                        "--kill-after",
                        "0.4",
                        "--lock-wait",
                        "3.0",
                        "--retry-backoff",
                        "0",
                        "--poll-interval",
                        "0.05",
                        "--lock-path",
                        str(lock_path),
                        "--",
                        sys.executable,
                        str(child_script),
                        "attempt",
                        str(lock_path),
                        str(holder_pid_file),
                        str(marker_file),
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, msg=result.stderr)
                fixed_pid = int(holder_pid_file.read_text(encoding="utf-8").strip())
                self.assertTrue(_wait_pid_dead(fixed_pid), "fixed supervisor must terminate S2 holder")
                self.assertTrue(_is_posix_lock_free(lock_path), "lock must be released after cleanup")
                self.assertIsNone(sibling.poll(), "unrelated sibling must remain alive")
            finally:
                if holder_pid_file.exists():
                    try:
                        os.kill(int(holder_pid_file.read_text(encoding="utf-8").strip()), signal.SIGKILL)
                    except (ValueError, OSError):
                        pass
                sibling.terminate()
                sibling.wait(timeout=5)

    def test_posix_lock_wait_fails_closed_when_external_holder_holds_lock(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            lock_path = tmp / "held.lock"
            lock_path.write_text("", encoding="utf-8")
            ready_file = tmp / "ready"
            holder = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    (
                        "import fcntl, os, pathlib, sys, time\n"
                        "fd = os.open(sys.argv[1], os.O_RDWR)\n"
                        "fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                        "pathlib.Path(sys.argv[2]).write_text('ok', encoding='utf-8')\n"
                        "time.sleep(30)\n"
                    ),
                    str(lock_path),
                    str(ready_file),
                ]
            )
            try:
                deadline = time.monotonic() + 5.0
                while not ready_file.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                self.assertTrue(ready_file.exists())

                result = subprocess.run(
                    [
                        sys.executable,
                        str(SCRIPT_PATH),
                        "--attempts",
                        "2",
                        "--attempt-timeout",
                        "2",
                        "--lock-wait",
                        "0.3",
                        "--retry-backoff",
                        "0",
                        "--poll-interval",
                        "0.05",
                        "--lock-path",
                        str(lock_path),
                        "--",
                        sys.executable,
                        "-c",
                        "import sys; sys.exit(0)",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("fail-closed", result.stderr)
                self.assertIn(str(lock_path), result.stderr)
                self.assertIsNone(holder.poll())
            finally:
                holder.terminate()
                holder.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
