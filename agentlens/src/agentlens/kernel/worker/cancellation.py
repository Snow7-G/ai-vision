"""Cooperative task cancellation signal and durable status monitor."""

from __future__ import annotations

import threading
from collections.abc import Callable

from agentlens.domain.errors import TaskCancelledError

_LOCK = threading.Lock()
_ACTIVE_EVENTS: dict[str, set[threading.Event]] = {}


def signal_local_cancel(task_uuid: str) -> None:
    """Wake any in-process Runner currently executing task_uuid."""
    with _LOCK:
        events = list(_ACTIVE_EVENTS.get(task_uuid, ()))
    for event in events:
        event.set()


class TaskCancellationMonitor:
    """Tracks cooperative cancellation via local wakeup event plus durable DB check."""

    def __init__(
        self,
        task_uuid: str,
        poll_remote: Callable[[], bool] | None = None,
        *,
        on_acknowledged: Callable[[], None] | None = None,
    ) -> None:
        self.task_uuid = task_uuid
        self._poll_remote = poll_remote
        self._on_acknowledged = on_acknowledged
        self._event = threading.Event()
        self._ack_lock = threading.Lock()
        self._acknowledged = False

    def __enter__(self) -> TaskCancellationMonitor:
        with _LOCK:
            _ACTIVE_EVENTS.setdefault(self.task_uuid, set()).add(self._event)
        return self

    def __exit__(self, *args) -> None:
        with _LOCK:
            bucket = _ACTIVE_EVENTS.get(self.task_uuid)
            if bucket is not None:
                bucket.discard(self._event)
                if not bucket:
                    _ACTIVE_EVENTS.pop(self.task_uuid, None)

    def _acknowledge(self) -> None:
        callback = None
        with self._ack_lock:
            if not self._acknowledged:
                self._acknowledged = True
                callback = self._on_acknowledged
        if callback is not None:
            callback()

    def is_cancelled(self) -> bool:
        if self._event.is_set():
            self._acknowledge()
            return True
        if self._poll_remote is not None and self._poll_remote():
            self._event.set()
            self._acknowledge()
            return True
        return False

    def raise_if_cancelled(self, stage: str = "") -> None:
        if self.is_cancelled():
            detail = f" ({stage})" if stage else ""
            raise TaskCancelledError(f"task {self.task_uuid} canceled{detail}")

    def sleep(self, seconds: float, *, poll_slice_sec: float = 0.05) -> None:
        """Sleep interruptibly, raising TaskCancelledError as soon as cancel is observed."""
        remaining = float(seconds)
        while remaining > 0:
            self.raise_if_cancelled("backoff")
            step = min(remaining, poll_slice_sec)
            if self._event.wait(step):
                self._acknowledge()
                raise TaskCancelledError(f"task {self.task_uuid} canceled (backoff)")
            remaining -= step
        self.raise_if_cancelled("backoff")
