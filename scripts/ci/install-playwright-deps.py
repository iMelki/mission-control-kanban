#!/usr/bin/env python3
"""Supervise Playwright system-dependency installation with full tree cleanup.

Spawns each attempt in a fresh session (S1) and enforces timeouts in Python so
the root child remains alive long enough to capture a transitive process-table
snapshot across ppid, sid, and pgid (catching processes that sudo moves into
a secondary session S2). Performs SIGTERM -> grace poll -> SIGKILL teardown,
and polls apt/dpkg fcntl locks fail-closed before retrying.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
import signal
import subprocess
import sys
import time
from typing import Callable, Sequence

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX hosts
    fcntl = None  # type: ignore[assignment]

DEFAULT_COMMAND: tuple[str, ...] = ("npx", "playwright", "install-deps", "chromium")
SIGTERM_SIGNAL: int = int(signal.SIGTERM)
SIGKILL_SIGNAL: int = int(getattr(signal, "SIGKILL", 9))
DEFAULT_LOCK_PATHS: tuple[str, ...] = (
    "/var/lib/dpkg/lock",
    "/var/lib/dpkg/lock-frontend",
    "/var/lib/apt/lists/lock",
    "/var/cache/apt/archives/lock",
)


@dataclass(frozen=True)
class ProcessInfo:
    """Single process entry parsed from `ps -eo pid=,ppid=,pgid=,sid=`."""

    pid: int
    ppid: int
    pgid: int
    sid: int


def parse_ps_output(output: str) -> list[ProcessInfo]:
    """Parse `ps -eo pid=,ppid=,pgid=,sid=` lines into ProcessInfo entries."""
    entries: list[ProcessInfo] = []
    for raw_line in output.splitlines():
        parts = raw_line.split()
        if len(parts) < 4:
            continue
        try:
            pid, ppid, pgid, sid = (int(parts[0]), int(parts[1]), int(parts[2]), int(parts[3]))
        except ValueError:
            continue
        entries.append(ProcessInfo(pid=pid, ppid=ppid, pgid=pgid, sid=sid))
    return entries


def snapshot_processes() -> list[ProcessInfo]:
    """Capture the current process table via `ps -eo pid=,ppid=,pgid=,sid=`."""
    result = subprocess.run(
        ["ps", "-eo", "pid=,ppid=,pgid=,sid="],
        capture_output=True,
        text=True,
        check=True,
    )
    return parse_ps_output(result.stdout)


def collect_ancestors(proc_map: dict[int, ProcessInfo], start_pid: int) -> set[int]:
    """Walk parent PIDs upward from start_pid, stopping at PID <= 1 or cycles."""
    ancestors: set[int] = set()
    current = start_pid
    while current in proc_map:
        parent = proc_map[current].ppid
        if parent <= 1 or parent == current or parent in ancestors:
            break
        ancestors.add(parent)
        current = parent
    return ancestors


def build_protected_pids(
    proc_map: dict[int, ProcessInfo],
    self_pid: int,
    self_pgid: int,
    self_sid: int,
) -> set[int]:
    """Return PIDs that must never be signaled or traversed (self, group, session, ancestors)."""
    protected = collect_ancestors(proc_map, self_pid)
    for pid in (self_pid, self_pgid, self_sid):
        if pid > 1:
            protected.add(pid)
    return protected


def _seed_closure_sets(
    proc_map: dict[int, ProcessInfo],
    root_pid: int,
    protected: set[int],
    protected_sids: set[int],
    protected_pgids: set[int],
    seed_pids: set[int] | None,
    seed_sids: set[int] | None,
    seed_pgids: set[int] | None,
) -> tuple[set[int], set[int], set[int]]:
    target_pids: set[int] = set()
    target_sids = {s for s in (seed_sids or set()) if s > 1 and s not in protected_sids}
    target_pgids = {g for g in (seed_pgids or set()) if g > 1 and g not in protected_pgids}

    for pid in seed_pids or set():
        if pid <= 1 or pid in protected:
            continue
        if pid in proc_map:
            target_pids.add(pid)
        else:
            if pid not in protected_sids:
                target_sids.add(pid)
            if pid not in protected_pgids:
                target_pgids.add(pid)

    if root_pid in proc_map:
        root_proc = proc_map[root_pid]
        target_pids.add(root_pid)
        if root_proc.sid > 1 and root_proc.sid not in protected_sids:
            target_sids.add(root_proc.sid)
        if root_proc.pgid > 1 and root_proc.pgid not in protected_pgids:
            target_pgids.add(root_proc.pgid)
    else:
        if root_pid not in protected_sids:
            target_sids.add(root_pid)
        if root_pid not in protected_pgids:
            target_pgids.add(root_pid)
    return target_pids, target_sids, target_pgids


def compute_descendant_closure(
    processes: Sequence[ProcessInfo],
    root_pid: int,
    self_pid: int,
    self_pgid: int,
    self_sid: int,
    seed_pids: set[int] | None = None,
    seed_sids: set[int] | None = None,
    seed_pgids: set[int] | None = None,
) -> tuple[set[int], set[int], set[int]]:
    """Compute fixed-point closure across ppid, sid, and pgid for root_pid.

    Strictly excludes pid <= 1, self_pid, self_pgid, self_sid, and supervisor
    ancestors from both target PIDs and session/group expansion seeds.
    """
    proc_map = {proc.pid: proc for proc in processes}
    protected = build_protected_pids(proc_map, self_pid, self_pgid, self_sid)
    protected_sids = {val for val in (0, 1, self_sid) if val >= 0}
    protected_pgids = {val for val in (0, 1, self_pgid) if val >= 0}

    if root_pid <= 1 or root_pid in protected:
        return set(), set(), set()

    target_pids, target_sids, target_pgids = _seed_closure_sets(
        proc_map,
        root_pid,
        protected,
        protected_sids,
        protected_pgids,
        seed_pids,
        seed_sids,
        seed_pgids,
    )

    changed = True
    while changed:
        changed = False
        for proc in processes:
            if proc.pid <= 1 or proc.pid in protected:
                continue
            if not (
                proc.pid in target_pids
                or proc.ppid in target_pids
                or proc.sid in target_sids
                or proc.pgid in target_pgids
            ):
                continue
            if proc.pid not in target_pids:
                target_pids.add(proc.pid)
                changed = True
            if proc.sid > 1 and proc.sid not in protected_sids and proc.sid not in target_sids:
                target_sids.add(proc.sid)
                changed = True
            if proc.pgid > 1 and proc.pgid not in protected_pgids and proc.pgid not in target_pgids:
                target_pgids.add(proc.pgid)
                changed = True

    return target_pids, target_sids, target_pgids


def send_signal(
    pid: int,
    sig: signal.Signals | int,
    kill_fn: Callable[[int, int], None] = os.kill,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> None:
    """Send signal to pid via os.kill, falling back to `sudo -n kill` on EPERM."""
    if pid <= 1:
        return
    try:
        kill_fn(pid, int(sig))
    except ProcessLookupError:
        return
    except PermissionError:
        sig_flag = "-TERM" if int(sig) == SIGTERM_SIGNAL else "-KILL"
        result = run_fn(
            ["sudo", "-n", "kill", sig_flag, str(pid)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0 and "No such process" not in (result.stderr or ""):
            print(
                f"[install-playwright-deps] warning: sudo -n kill {sig_flag} {pid} "
                f"exited {result.returncode}: {(result.stderr or '').strip()}",
                file=sys.stderr,
            )


def _get_self_ids() -> tuple[int, int, int]:
    self_pid = os.getpid()
    self_pgid = os.getpgid(0) if hasattr(os, "getpgid") else self_pid
    self_sid = os.getsid(0) if hasattr(os, "getsid") else self_pid
    return self_pid, self_pgid, self_sid


def _rescan_survivors(
    proc: object,
    root_pid: int,
    self_ids: tuple[int, int, int],
    known_pids: set[int],
    known_sids: set[int],
    known_pgids: set[int],
    snapshot_fn: Callable[[], list[ProcessInfo]],
) -> tuple[set[int], set[int], set[int], set[int]]:
    reaped = hasattr(proc, "poll") and proc.poll() is not None
    survivors, new_sids, new_pgids = compute_descendant_closure(
        snapshot_fn(),
        root_pid,
        *self_ids,
        seed_pids=known_pids,
        seed_sids=known_sids,
        seed_pgids=known_pgids,
    )
    if reaped:
        survivors.discard(root_pid)
    return (
        survivors,
        known_pids | survivors,
        known_sids | new_sids,
        known_pgids | new_pgids,
    )


def _poll_grace_period(
    proc: object,
    root_pid: int,
    self_ids: tuple[int, int, int],
    initial_targets: set[int],
    known_pids: set[int],
    known_sids: set[int],
    known_pgids: set[int],
    *,
    kill_after: float,
    poll_interval: float,
    snapshot_fn: Callable[[], list[ProcessInfo]],
    signal_fn: Callable[[int, int], None],
    monotonic_fn: Callable[[], float],
    sleep_fn: Callable[[float], None],
) -> tuple[set[int], set[int], set[int], set[int]]:
    sigtermed = set(initial_targets)
    deadline = monotonic_fn() + max(0.0, kill_after)
    survivors = set(initial_targets)
    while survivors:
        survivors, known_pids, known_sids, known_pgids = _rescan_survivors(
            proc, root_pid, self_ids, known_pids, known_sids, known_pgids, snapshot_fn
        )
        if not survivors:
            return set(), known_pids, known_sids, known_pgids
        for pid in sorted(survivors - sigtermed, reverse=True):
            signal_fn(pid, SIGTERM_SIGNAL)
            sigtermed.add(pid)
        remaining = deadline - monotonic_fn()
        if remaining <= 0:
            break
        sleep_fn(min(poll_interval, remaining))
    return survivors, known_pids, known_sids, known_pgids


def _finalize_sigkill(
    proc: object,
    root_pid: int,
    self_ids: tuple[int, int, int],
    survivors: set[int],
    known_pids: set[int],
    known_sids: set[int],
    known_pgids: set[int],
    *,
    poll_interval: float,
    snapshot_fn: Callable[[], list[ProcessInfo]],
    signal_fn: Callable[[int, int], None],
    monotonic_fn: Callable[[], float],
    sleep_fn: Callable[[float], None],
) -> set[int]:
    print(
        f"[install-playwright-deps] grace period elapsed; sending SIGKILL to {sorted(survivors)}",
        file=sys.stderr,
    )
    sigkilled: set[int] = set()
    for pid in sorted(survivors, reverse=True):
        signal_fn(pid, SIGKILL_SIGNAL)
        sigkilled.add(pid)

    if hasattr(proc, "wait"):
        try:
            proc.wait(timeout=2)
        except (subprocess.TimeoutExpired, OSError):
            pass

    final_survivors, known_pids, known_sids, known_pgids = _rescan_survivors(
        proc, root_pid, self_ids, known_pids, known_sids, known_pgids, snapshot_fn
    )
    kill_deadline = monotonic_fn() + 2.0
    sigkill_rounds = 0
    while final_survivors:
        newly_discovered = final_survivors - sigkilled
        if newly_discovered and sigkill_rounds < 16:
            sigkill_rounds += 1
            print(
                f"[install-playwright-deps] newly discovered survivor(s) after SIGKILL; "
                f"sending SIGKILL to {sorted(newly_discovered)}",
                file=sys.stderr,
            )
            for pid in sorted(newly_discovered, reverse=True):
                signal_fn(pid, SIGKILL_SIGNAL)
                sigkilled.add(pid)
            final_survivors, known_pids, known_sids, known_pgids = _rescan_survivors(
                proc, root_pid, self_ids, known_pids, known_sids, known_pgids, snapshot_fn
            )
            continue

        now = monotonic_fn()
        remaining = kill_deadline - now
        if remaining <= 0:
            break
        sleep_fn(min(poll_interval, remaining))
        if monotonic_fn() <= now:
            break
        final_survivors, known_pids, known_sids, known_pgids = _rescan_survivors(
            proc, root_pid, self_ids, known_pids, known_sids, known_pgids, snapshot_fn
        )
    return final_survivors


def terminate_process_tree(
    proc: subprocess.Popen[bytes] | subprocess.Popen[str] | object,
    root_pid: int,
    *,
    kill_after: float = 15.0,
    poll_interval: float = 0.25,
    snapshot_fn: Callable[[], list[ProcessInfo]] = snapshot_processes,
    signal_fn: Callable[[int, int], None] = send_signal,
    monotonic_fn: Callable[[], float] = time.monotonic,
    sleep_fn: Callable[[float], None] = time.sleep,
    self_ids: tuple[int, int, int] | None = None,
) -> set[int]:
    """Perform SIGTERM -> grace poll with rescanning -> SIGKILL teardown."""
    resolved_self_ids = self_ids or _get_self_ids()
    targets, known_sids, known_pgids = compute_descendant_closure(
        snapshot_fn(), root_pid, *resolved_self_ids
    )
    if not targets:
        return set()
    known_pids = set(targets)
    print(
        f"[install-playwright-deps] cleanup: targeting {len(targets)} pid(s) "
        f"{sorted(targets)} (sessions={sorted(known_sids)}, groups={sorted(known_pgids)})",
        file=sys.stderr,
    )
    for pid in sorted(targets, reverse=True):
        signal_fn(pid, SIGTERM_SIGNAL)

    survivors, known_pids, known_sids, known_pgids = _poll_grace_period(
        proc,
        root_pid,
        resolved_self_ids,
        targets,
        known_pids,
        known_sids,
        known_pgids,
        kill_after=kill_after,
        poll_interval=poll_interval,
        snapshot_fn=snapshot_fn,
        signal_fn=signal_fn,
        monotonic_fn=monotonic_fn,
        sleep_fn=sleep_fn,
    )
    if not survivors:
        return set()

    return _finalize_sigkill(
        proc,
        root_pid,
        resolved_self_ids,
        survivors,
        known_pids,
        known_sids,
        known_pgids,
        poll_interval=poll_interval,
        snapshot_fn=snapshot_fn,
        signal_fn=signal_fn,
        monotonic_fn=monotonic_fn,
        sleep_fn=sleep_fn,
    )


def _check_lock_via_sudo(
    path: str,
    run_fn: Callable[..., subprocess.CompletedProcess[str]],
) -> tuple[bool, str]:
    probe_code = (
        "import fcntl, os, sys\n"
        "p = sys.argv[1]\n"
        "if not os.path.exists(p):\n"
        "    sys.exit(0)\n"
        "fd = os.open(p, os.O_RDWR)\n"
        "try:\n"
        "    fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
        "    fcntl.lockf(fd, fcntl.LOCK_UN)\n"
        "except OSError as exc:\n"
        "    sys.stderr.write(str(exc))\n"
        "    sys.exit(1)\n"
        "finally:\n"
        "    os.close(fd)\n"
    )
    result = run_fn(
        ["sudo", "-n", sys.executable, "-c", probe_code, path],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode == 0:
        return True, "free (sudo)"
    detail = (result.stderr or result.stdout or "").strip() or f"rc={result.returncode}"
    return False, f"held or inaccessible via sudo ({detail})"


def check_lock_free(
    path: str,
    *,
    run_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> tuple[bool, str]:
    """Return (True, reason) if path is absent or unlocked via fcntl.lockf(LOCK_EX|LOCK_NB)."""
    if not os.path.exists(path):
        return True, "absent"
    if fcntl is None:
        return False, "fcntl unavailable on this platform"
    try:
        fd = os.open(path, os.O_RDWR)
    except PermissionError:
        return _check_lock_via_sudo(path, run_fn)
    except OSError as exc:
        return False, f"open failed ({exc})"

    try:
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.lockf(fd, fcntl.LOCK_UN)
        return True, "free"
    except OSError as exc:
        return False, f"held ({exc})"
    finally:
        os.close(fd)


def wait_for_locks(
    lock_paths: Sequence[str],
    *,
    lock_wait: float = 30.0,
    poll_interval: float = 0.5,
    check_fn: Callable[[str], tuple[bool, str]] = check_lock_free,
    monotonic_fn: Callable[[], float] = time.monotonic,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> tuple[bool, list[tuple[str, str]]]:
    """Poll lock_paths until all clear or lock_wait expires; returns (all_free, blocked)."""
    deadline = monotonic_fn() + max(0.0, lock_wait)
    while True:
        blocked: list[tuple[str, str]] = []
        for path in lock_paths:
            free, reason = check_fn(path)
            if not free:
                blocked.append((path, reason))
        if not blocked:
            return True, []
        remaining = deadline - monotonic_fn()
        if remaining <= 0:
            return False, blocked
        sleep_fn(min(poll_interval, remaining))


def _format_lock_diagnostics(phase: str, blocked: Sequence[tuple[str, str]]) -> str:
    details = "; ".join(f"{path}: {reason}" for path, reason in blocked)
    return f"[install-playwright-deps] fail-closed ({phase}): package lock(s) still held: {details}"


def _run_single_attempt(
    command: Sequence[str],
    attempt: int,
    attempts: int,
    *,
    attempt_timeout: float,
    kill_after: float,
    poll_interval: float,
    popen_fn: Callable[..., subprocess.Popen[bytes]],
    teardown_fn: Callable[..., set[int]],
) -> tuple[bool, set[int]]:
    print(
        f"[install-playwright-deps] attempt {attempt}/{attempts}: {' '.join(command)}",
        file=sys.stderr,
    )
    proc = popen_fn(list(command), start_new_session=True)
    try:
        returncode = proc.wait(timeout=attempt_timeout)
    except subprocess.TimeoutExpired:
        print(
            f"[install-playwright-deps] attempt {attempt} timed out after {attempt_timeout}s",
            file=sys.stderr,
        )
        survivors = teardown_fn(
            proc,
            proc.pid,
            kill_after=kill_after,
            poll_interval=poll_interval,
        )
        return False, survivors

    if returncode == 0:
        return True, set()

    reason = f"exited on signal {-returncode}" if returncode < 0 else f"exited with code {returncode}"
    print(
        f"[install-playwright-deps] attempt {attempt} {reason}; sweeping descendants",
        file=sys.stderr,
    )
    survivors = teardown_fn(
        proc,
        proc.pid,
        kill_after=kill_after,
        poll_interval=poll_interval,
    )
    return False, survivors


def run_with_retries(
    command: Sequence[str],
    *,
    attempts: int = 3,
    attempt_timeout: float = 120.0,
    kill_after: float = 15.0,
    lock_wait: float = 30.0,
    retry_backoff: float = 10.0,
    poll_interval: float = 0.25,
    lock_paths: Sequence[str] = DEFAULT_LOCK_PATHS,
    popen_fn: Callable[..., subprocess.Popen[bytes]] = subprocess.Popen,
    teardown_fn: Callable[..., set[int]] = terminate_process_tree,
    lock_wait_fn: Callable[..., tuple[bool, list[tuple[str, str]]]] = wait_for_locks,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> int:
    """Run command up to attempts times with session-aware cleanup and lock gating."""
    if attempts < 1:
        raise ValueError("attempts must be >= 1")

    if lock_paths:
        ok, blocked = lock_wait_fn(lock_paths, lock_wait=lock_wait, poll_interval=poll_interval)
        if not ok:
            print(_format_lock_diagnostics("pre-attempt", blocked), file=sys.stderr)
            return 1

    for attempt in range(1, attempts + 1):
        succeeded, survivors = _run_single_attempt(
            command,
            attempt,
            attempts,
            attempt_timeout=attempt_timeout,
            kill_after=kill_after,
            poll_interval=poll_interval,
            popen_fn=popen_fn,
            teardown_fn=teardown_fn,
        )
        if succeeded:
            return 0
        if survivors:
            print(
                f"[install-playwright-deps] fail-closed (after attempt {attempt}): "
                f"live survivor pid(s) remain after SIGKILL: {sorted(survivors)}",
                file=sys.stderr,
            )
            return 1

        if lock_paths:
            ok, blocked = lock_wait_fn(lock_paths, lock_wait=lock_wait, poll_interval=poll_interval)
            if not ok:
                print(
                    _format_lock_diagnostics(f"after attempt {attempt}", blocked),
                    file=sys.stderr,
                )
                return 1

        if attempt < attempts and retry_backoff > 0:
            sleep_fn(attempt * retry_backoff)

    return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Supervise Playwright system dependency installation with full tree cleanup.",
    )
    parser.add_argument("--attempts", type=int, default=3, help="Maximum attempts (default: 3).")
    parser.add_argument(
        "--attempt-timeout",
        type=float,
        default=120.0,
        help="Per-attempt timeout in seconds (default: 120).",
    )
    parser.add_argument(
        "--kill-after",
        type=float,
        default=15.0,
        help="SIGTERM-to-SIGKILL grace period in seconds (default: 15).",
    )
    parser.add_argument(
        "--lock-wait",
        type=float,
        default=30.0,
        help="Maximum seconds to wait for apt/dpkg locks to clear (default: 30).",
    )
    parser.add_argument(
        "--retry-backoff",
        type=float,
        default=10.0,
        help="Base retry backoff in seconds, multiplied by attempt index (default: 10).",
    )
    parser.add_argument(
        "--poll-interval",
        type=float,
        default=0.25,
        help="Polling interval in seconds for grace and lock waits (default: 0.25).",
    )
    parser.add_argument(
        "--lock-path",
        action="append",
        dest="lock_paths",
        default=None,
        help="Override lock paths to poll (repeatable; defaults to apt/dpkg lock paths).",
    )
    parser.add_argument(
        "command",
        nargs=argparse.REMAINDER,
        help="Command to execute (defaults to: npx playwright install-deps chromium).",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    cmd = list(args.command)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        cmd = list(DEFAULT_COMMAND)
    lock_paths = tuple(args.lock_paths) if args.lock_paths is not None else DEFAULT_LOCK_PATHS
    return run_with_retries(
        cmd,
        attempts=args.attempts,
        attempt_timeout=args.attempt_timeout,
        kill_after=args.kill_after,
        lock_wait=args.lock_wait,
        retry_backoff=args.retry_backoff,
        poll_interval=args.poll_interval,
        lock_paths=lock_paths,
    )


if __name__ == "__main__":
    sys.exit(main())
