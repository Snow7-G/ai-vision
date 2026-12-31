"""Live evaluation progress tracking, throughput windowing, and stage/evaluator timings."""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

from agentlens.domain.enums import TaskStatus

PROGRESS_SCHEMA_VERSION = 1
DEFAULT_PROGRESS_UPDATE_INTERVAL_SEC = 2.0
DEFAULT_PROGRESS_STALE_AFTER_SEC = 60.0
DEFAULT_THROUGHPUT_WINDOW_SEC = 30.0

ProgressPhase = Literal[
    "initializing",
    "selecting_traces",
    "pre_evaluating",
    "hydrating_traces",
    "evaluating",
    "finalizing",
    "completed",
    "failed",
]

StageName = Literal[
    "trace_retrieval",
    "pre_evaluation",
    "trace_projection",
    "evaluator_execution",
    "record_persistence",
]

STAGE_ORDER: tuple[StageName, ...] = (
    "trace_retrieval",
    "pre_evaluation",
    "trace_projection",
    "evaluator_execution",
    "record_persistence",
)

_VALID_PHASES = frozenset(
    {
        "initializing",
        "selecting_traces",
        "pre_evaluating",
        "hydrating_traces",
        "evaluating",
        "finalizing",
        "completed",
        "failed",
    }
)


@dataclass
class _StageAcc:
    wall_ms: float = 0.0
    cumulative_ms: float = 0.0
    count: int = 0
    max_ms: float = 0.0
    active_started_mono: float | None = None


@dataclass
class _EvaluatorAcc:
    diagnoser_uuid: str
    name: str
    mode: Literal["rule", "llm"]
    model_name: str | None = None
    completed: int = 0
    skipped: int = 0
    failed: int = 0
    timed_count: int = 0
    cumulative_ms: float = 0.0
    max_ms: float = 0.0
    active_starts: dict[int, float] = field(default_factory=dict)


def _local_now() -> datetime:
    return datetime.now().astimezone()


class TaskProgressTracker:
    """In-memory live progress and timing accumulator for a single Task attempt."""

    def __init__(
        self,
        *,
        attempt: int,
        min_persist_interval_sec: float = DEFAULT_PROGRESS_UPDATE_INTERVAL_SEC,
        throughput_window_sec: float = DEFAULT_THROUGHPUT_WINDOW_SEC,
        mono_clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], datetime] = _local_now,
    ) -> None:
        if attempt < 1:
            raise ValueError("task progress attempt must be >= 1")
        if min_persist_interval_sec <= 0:
            raise ValueError("min_persist_interval_sec must be > 0")
        if throughput_window_sec <= 0:
            raise ValueError("throughput_window_sec must be > 0")
        self.attempt = attempt
        self._min_persist_interval_sec = min_persist_interval_sec
        self._throughput_window_sec = throughput_window_sec
        self._mono = mono_clock
        self._wall = wall_clock

        self._started_mono = self._mono()
        self._started_at = self._wall()
        self._last_persisted_mono: float | None = None
        self._sequence = 0
        self._phase: ProgressPhase = "initializing"

        self._samples_total: int | None = None
        self._samples_completed = 0
        self._samples_in_progress = 0
        self._samples_failed = 0

        self._diagnoser_count = 0
        self._checks_evaluated = 0
        self._checks_skipped = 0
        self._checks_failed = 0
        self._checks_in_progress = 0

        self._stages: dict[StageName, _StageAcc] = {name: _StageAcc() for name in STAGE_ORDER}
        self._evaluators: dict[str, _EvaluatorAcc] = {}
        self._evaluator_order: list[str] = []
        self._next_token = 0
        self._throughput_samples: deque[tuple[float, int, int]] = deque(
            [(self._started_mono, 0, 0)]
        )

    @property
    def sequence(self) -> int:
        return self._sequence

    def register_evaluators(self, entries: list[dict[str, Any]]) -> None:
        self._evaluators.clear()
        self._evaluator_order.clear()
        for entry in entries:
            uuid = str(entry["diagnoser_uuid"])
            if uuid in self._evaluators:
                continue
            mode: Literal["rule", "llm"] = "llm" if entry.get("mode") == "llm" else "rule"
            raw_model = entry.get("model_name")
            model_name = (
                str(raw_model).strip() if isinstance(raw_model, str) and raw_model.strip() else None
            )
            self._evaluators[uuid] = _EvaluatorAcc(
                diagnoser_uuid=uuid,
                name=str(entry.get("name") or uuid),
                mode=mode,
                model_name=model_name,
            )
            self._evaluator_order.append(uuid)
        self._diagnoser_count = len(self._evaluator_order)

    def set_phase(self, phase: ProgressPhase) -> None:
        self._phase = phase

    def set_sample_total(self, total: int) -> None:
        self._samples_total = max(0, int(total))

    def set_samples_in_progress(self, count: int) -> None:
        self._samples_in_progress = max(0, int(count))

    def record_sample_completed(self, *, failed: bool = False) -> None:
        self._samples_completed += 1
        if failed:
            self._samples_failed += 1
        if self._samples_in_progress > 0:
            self._samples_in_progress -= 1
        self._record_throughput_point()

    def start_stage(self, stage: StageName) -> float:
        now = self._mono()
        self._stages[stage].active_started_mono = now
        return now

    def finish_stage(
        self,
        stage: StageName,
        started_mono: float,
        *,
        count: int = 1,
        cumulative_ms: float | None = None,
    ) -> float:
        now = self._mono()
        elapsed_ms = max(0.0, (now - started_mono) * 1000.0)
        acc = self._stages[stage]
        acc.active_started_mono = None
        acc.wall_ms += elapsed_ms
        work_ms = elapsed_ms if cumulative_ms is None else max(0.0, cumulative_ms)
        acc.cumulative_ms += work_ms
        acc.count += max(0, int(count))
        if elapsed_ms > acc.max_ms:
            acc.max_ms = elapsed_ms
        return elapsed_ms

    def start_evaluator_check(self, diagnoser_uuid: str) -> int:
        self._next_token += 1
        token = self._next_token
        self._checks_in_progress += 1
        evaluator = self._evaluators.get(diagnoser_uuid)
        if evaluator is not None:
            evaluator.active_starts[token] = self._mono()
        return token

    def finish_evaluator_check(
        self,
        diagnoser_uuid: str,
        token: int,
        *,
        duration_ms: float | None = None,
        outcome: Literal["evaluated", "skipped", "failed"],
    ) -> float:
        now = self._mono()
        if self._checks_in_progress > 0:
            self._checks_in_progress -= 1
        evaluator = self._evaluators.get(diagnoser_uuid)
        started = evaluator.active_starts.pop(token, None) if evaluator is not None else None
        measured_ms = (
            max(0.0, float(duration_ms))
            if duration_ms is not None
            else (max(0.0, (now - started) * 1000.0) if started is not None else 0.0)
        )
        if outcome == "evaluated":
            self._checks_evaluated += 1
        elif outcome == "skipped":
            self._checks_skipped += 1
            if evaluator is not None:
                evaluator.skipped += 1
        else:
            self._checks_failed += 1
            if evaluator is not None:
                evaluator.failed += 1
        if evaluator is not None:
            evaluator.completed += 1
            evaluator.timed_count += 1
            evaluator.cumulative_ms += measured_ms
            if measured_ms > evaluator.max_ms:
                evaluator.max_ms = measured_ms
        self._record_throughput_point(now)
        return measured_ms

    def record_immediate_check(
        self,
        diagnoser_uuid: str,
        *,
        outcome: Literal["evaluated", "skipped", "failed"],
    ) -> None:
        """Record a check decided without running the evaluator thread pool (e.g. pre-eval)."""
        evaluator = self._evaluators.get(diagnoser_uuid)
        if outcome == "evaluated":
            self._checks_evaluated += 1
        elif outcome == "skipped":
            self._checks_skipped += 1
            if evaluator is not None:
                evaluator.skipped += 1
        else:
            self._checks_failed += 1
            if evaluator is not None:
                evaluator.failed += 1
        if evaluator is not None:
            evaluator.completed += 1
        self._record_throughput_point()

    def _completed_checks(self) -> int:
        return self._checks_evaluated + self._checks_skipped + self._checks_failed

    def _record_throughput_point(self, now_mono: float | None = None) -> None:
        now = self._mono() if now_mono is None else now_mono
        self._throughput_samples.append((now, self._samples_completed, self._completed_checks()))
        self._prune_throughput(now)

    def _prune_throughput(self, now_mono: float) -> None:
        cutoff = now_mono - self._throughput_window_sec
        while len(self._throughput_samples) > 1 and self._throughput_samples[1][0] <= cutoff:
            self._throughput_samples.popleft()

    def _compute_throughput(self, now_mono: float) -> dict[str, float]:
        self._prune_throughput(now_mono)
        base_ts, base_samples, base_checks = self._throughput_samples[0]
        effective_base_ts = max(base_ts, now_mono - self._throughput_window_sec)
        elapsed = now_mono - effective_base_ts
        completed_checks = self._completed_checks()
        if elapsed <= 0:
            return {
                "window_sec": round(self._throughput_window_sec, 1),
                "samples_per_sec": 0.0,
                "checks_per_sec": 0.0,
            }
        sample_delta = max(0, self._samples_completed - base_samples)
        check_delta = max(0, completed_checks - base_checks)
        return {
            "window_sec": round(self._throughput_window_sec, 1),
            "samples_per_sec": round(sample_delta / elapsed, 2),
            "checks_per_sec": round(check_delta / elapsed, 2),
        }

    def snapshot_if_due(self, *, force: bool = False) -> dict[str, Any] | None:
        now_mono = self._mono()
        if (
            not force
            and self._last_persisted_mono is not None
            and (now_mono - self._last_persisted_mono) < self._min_persist_interval_sec
        ):
            return None
        self._last_persisted_mono = now_mono
        self._sequence += 1
        return self._build_snapshot(now_mono, self._wall())

    def finish(self, *, status: Literal["completed", "failed"]) -> dict[str, Any]:
        self._phase = status
        self._samples_in_progress = 0
        self._checks_in_progress = 0
        now_mono = self._mono()
        flushed_eval_ms = 0.0
        for evaluator in self._evaluators.values():
            if not evaluator.active_starts:
                continue
            for started in evaluator.active_starts.values():
                elapsed_ms = max(0.0, (now_mono - started) * 1000.0)
                evaluator.cumulative_ms += elapsed_ms
                evaluator.timed_count += 1
                flushed_eval_ms += elapsed_ms
                if elapsed_ms > evaluator.max_ms:
                    evaluator.max_ms = elapsed_ms
            evaluator.active_starts.clear()
        for stage_name, acc in self._stages.items():
            if acc.active_started_mono is None:
                continue
            elapsed_ms = max(0.0, (now_mono - acc.active_started_mono) * 1000.0)
            acc.active_started_mono = None
            acc.wall_ms += elapsed_ms
            work_ms = flushed_eval_ms if stage_name == "evaluator_execution" else elapsed_ms
            acc.cumulative_ms += work_ms
            acc.count += 1
            if elapsed_ms > acc.max_ms:
                acc.max_ms = elapsed_ms
        self._last_persisted_mono = now_mono
        self._sequence += 1
        return self._build_snapshot(now_mono, self._wall())

    def _build_snapshot(self, now_mono: float, now_wall: datetime) -> dict[str, Any]:
        wall_elapsed_ms = max(0, round((now_mono - self._started_mono) * 1000.0))

        evaluators_raw: list[dict[str, Any]] = []
        for uuid in self._evaluator_order:
            ev = self._evaluators[uuid]
            active_ms = sum(
                max(0.0, (now_mono - started) * 1000.0) for started in ev.active_starts.values()
            )
            total_ms = ev.cumulative_ms + active_ms
            max_active = max(
                (max(0.0, (now_mono - started) * 1000.0) for started in ev.active_starts.values()),
                default=0.0,
            )
            evaluators_raw.append(
                {
                    "diagnoser_uuid": ev.diagnoser_uuid,
                    "name": ev.name,
                    "mode": ev.mode,
                    "model_name": ev.model_name,
                    "completed": ev.completed,
                    "skipped": ev.skipped,
                    "failed": ev.failed,
                    "in_progress": len(ev.active_starts),
                    "cumulative_ms": round(total_ms),
                    "avg_ms": round(ev.cumulative_ms / ev.timed_count, 1)
                    if ev.timed_count > 0
                    else 0.0,
                    "max_ms": round(max(ev.max_ms, max_active)),
                    "_raw_ms": total_ms,
                }
            )

        total_eval_raw_ms = sum(item["_raw_ms"] for item in evaluators_raw)
        evaluators_out: list[dict[str, Any]] = []
        for item in evaluators_raw:
            raw_ms = item.pop("_raw_ms")
            share_pct = (
                round((raw_ms / total_eval_raw_ms) * 100.0, 1) if total_eval_raw_ms > 0 else 0.0
            )
            evaluators_out.append({**item, "share_pct": share_pct})

        stages_raw: list[dict[str, Any]] = []
        for stage_name in STAGE_ORDER:
            acc = self._stages[stage_name]
            active = acc.active_started_mono is not None
            in_flight_wall_ms = (
                max(0.0, (now_mono - acc.active_started_mono) * 1000.0)
                if acc.active_started_mono is not None
                else 0.0
            )
            stage_wall_ms = acc.wall_ms + in_flight_wall_ms
            if stage_name == "evaluator_execution":
                stage_cumulative_ms = total_eval_raw_ms
            else:
                stage_cumulative_ms = acc.cumulative_ms + in_flight_wall_ms
            stages_raw.append(
                {
                    "stage": stage_name,
                    "wall_ms": round(stage_wall_ms),
                    "cumulative_ms": round(stage_cumulative_ms),
                    "count": acc.count,
                    "avg_ms": round(acc.cumulative_ms / acc.count, 1) if acc.count > 0 else 0.0,
                    "max_ms": round(max(acc.max_ms, in_flight_wall_ms)),
                    "active": active,
                    "_raw_wall_ms": stage_wall_ms,
                    "_raw_cumulative_ms": stage_cumulative_ms,
                }
            )

        total_stage_wall_ms = sum(item["_raw_wall_ms"] for item in stages_raw)
        total_cumulative_work_ms = round(sum(item["_raw_cumulative_ms"] for item in stages_raw))
        stages_out: list[dict[str, Any]] = []
        for item in stages_raw:
            raw_wall = item.pop("_raw_wall_ms")
            item.pop("_raw_cumulative_ms")
            share_pct = (
                round((raw_wall / total_stage_wall_ms) * 100.0, 1)
                if total_stage_wall_ms > 0
                else 0.0
            )
            stages_out.append({**item, "share_pct": share_pct})

        bottleneck = _identify_bottleneck(stages_out, evaluators_out)
        checks_total = (
            self._samples_total * self._diagnoser_count if self._samples_total is not None else None
        )
        parallelism_ratio = (
            round(total_cumulative_work_ms / wall_elapsed_ms, 2) if wall_elapsed_ms > 0 else 0.0
        )

        return {
            "schema_version": PROGRESS_SCHEMA_VERSION,
            "attempt": self.attempt,
            "sequence": self._sequence,
            "phase": self._phase,
            "started_at": self._started_at.isoformat(),
            "updated_at": now_wall.isoformat(),
            "samples": {
                "total": self._samples_total,
                "completed": self._samples_completed,
                "in_progress": self._samples_in_progress,
                "failed": self._samples_failed,
            },
            "checks": {
                "total": checks_total,
                "completed": self._completed_checks(),
                "evaluated": self._checks_evaluated,
                "skipped": self._checks_skipped,
                "failed": self._checks_failed,
                "in_progress": self._checks_in_progress,
            },
            "timing": {
                "wall_elapsed_ms": wall_elapsed_ms,
                "cumulative_work_ms": total_cumulative_work_ms,
                "parallelism_ratio": parallelism_ratio,
            },
            "throughput": self._compute_throughput(now_mono),
            "stages": stages_out,
            "evaluators": evaluators_out,
            "bottleneck": bottleneck,
        }


def _identify_bottleneck(
    stages: list[dict[str, Any]],
    evaluators: list[dict[str, Any]],
) -> dict[str, Any] | None:
    timed_stages = [s for s in stages if s["wall_ms"] > 0]
    if not timed_stages:
        return None
    dominant_stage = max(timed_stages, key=lambda s: (s["wall_ms"], s["cumulative_ms"]))
    if dominant_stage["stage"] == "evaluator_execution":
        timed_evaluators = [e for e in evaluators if e["cumulative_ms"] > 0]
        if timed_evaluators:
            dominant_eval = max(
                timed_evaluators,
                key=lambda e: (e["cumulative_ms"], e["max_ms"]),
            )
            return {
                "kind": "evaluator",
                "stage": "evaluator_execution",
                "diagnoser_uuid": dominant_eval["diagnoser_uuid"],
                "label": dominant_eval["name"],
                "mode": dominant_eval["mode"],
                "model_name": dominant_eval["model_name"],
                "elapsed_ms": dominant_eval["cumulative_ms"],
                "share_pct": dominant_eval["share_pct"],
                "stage_share_pct": dominant_stage["share_pct"],
            }
    return {
        "kind": "stage",
        "stage": dominant_stage["stage"],
        "diagnoser_uuid": None,
        "label": dominant_stage["stage"],
        "mode": None,
        "model_name": None,
        "elapsed_ms": dominant_stage["wall_ms"],
        "share_pct": dominant_stage["share_pct"],
        "stage_share_pct": dominant_stage["share_pct"],
    }


def _parse_local_datetime(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str) and value.strip():
        text = value.strip()
        if text.endswith("Z"):
            text = f"{text[:-1]}+00:00"
        try:
            dt = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone().replace(tzinfo=None)
    return dt


def normalize_task_progress(
    raw: Any,
    *,
    task_status: TaskStatus,
    task_attempt: int,
    stale_after_sec: float = DEFAULT_PROGRESS_STALE_AFTER_SEC,
    now: datetime | None = None,
) -> dict[str, Any] | None:
    """Validate stored Task.progress, reject stale attempts, and derive staleness."""
    if task_status in (TaskStatus.PENDING, TaskStatus.DISPATCHED):
        return None
    if not isinstance(raw, dict):
        return None
    if raw.get("schema_version") != PROGRESS_SCHEMA_VERSION:
        return None
    attempt = raw.get("attempt")
    sequence = raw.get("sequence")
    phase = raw.get("phase")
    if (
        isinstance(attempt, bool)
        or not isinstance(attempt, int)
        or attempt < 1
        or attempt < task_attempt
    ):
        return None
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence < 1:
        return None
    if not isinstance(phase, str) or phase not in _VALID_PHASES:
        return None
    started_at = _parse_local_datetime(raw.get("started_at"))
    updated_at = _parse_local_datetime(raw.get("updated_at"))
    if started_at is None or updated_at is None:
        return None
    if not all(
        isinstance(raw.get(key), dict) for key in ("samples", "checks", "timing", "throughput")
    ):
        return None
    if not isinstance(raw.get("stages"), list) or not isinstance(raw.get("evaluators"), list):
        return None

    current_now = now or datetime.now()
    if current_now.tzinfo is not None:
        current_now = current_now.astimezone().replace(tzinfo=None)
    stale = (
        task_status == TaskStatus.RUNNING
        and (current_now - updated_at).total_seconds() > stale_after_sec
    )
    return {
        "attempt": attempt,
        "sequence": sequence,
        "phase": phase,
        "started_at": started_at,
        "updated_at": updated_at,
        "stale": stale,
        "stale_after_sec": round(float(stale_after_sec), 1),
        "samples": dict(raw["samples"]),
        "checks": dict(raw["checks"]),
        "timing": dict(raw["timing"]),
        "throughput": dict(raw["throughput"]),
        "stages": list(raw["stages"]),
        "evaluators": list(raw["evaluators"]),
        "bottleneck": dict(raw["bottleneck"]) if isinstance(raw.get("bottleneck"), dict) else None,
    }
