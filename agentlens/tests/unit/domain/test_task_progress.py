from datetime import datetime, timedelta

import pytest

from agentlens.domain.enums import TaskStatus
from agentlens.domain.task_progress import (
    PROGRESS_SCHEMA_VERSION,
    TaskProgressTracker,
    normalize_task_progress,
)


class _FakeClock:
    def __init__(self, start_mono: float = 100.0, start_wall: datetime | None = None) -> None:
        self.mono = start_mono
        self.wall = start_wall or datetime(2026, 9, 1, 10, 0, 0)

    def advance(self, seconds: float) -> None:
        self.mono += seconds
        self.wall += timedelta(seconds=seconds)


def test_samples_vs_checks_and_parallel_cumulative_vs_wall_time():
    clock = _FakeClock()
    tracker = TaskProgressTracker(
        attempt=2,
        min_persist_interval_sec=1.0,
        throughput_window_sec=30.0,
        mono_clock=lambda: clock.mono,
        wall_clock=lambda: clock.wall,
    )
    tracker.register_evaluators(
        [
            {"diagnoser_uuid": "dg-rule", "name": "Tool Success", "mode": "rule"},
            {
                "diagnoser_uuid": "dg-llm-fast",
                "name": "Fast Judge",
                "mode": "llm",
                "model_name": "gpt-4o-mini",
            },
            {
                "diagnoser_uuid": "dg-llm-slow",
                "name": "Slow Judge",
                "mode": "llm",
                "model_name": "reasoning-xl",
            },
        ]
    )
    tracker.set_phase("selecting_traces")
    retrieval_t0 = tracker.start_stage("trace_retrieval")
    clock.advance(0.05)
    tracker.finish_stage("trace_retrieval", retrieval_t0, count=1)
    tracker.set_sample_total(10)

    # Simulate 1 trace evaluated by 3 concurrent evaluators in 200 ms wall time
    # while cumulative evaluator work is 10 + 190 + 200 = 400 ms.
    tracker.set_phase("evaluating")
    tracker.set_samples_in_progress(1)
    eval_t0 = tracker.start_stage("evaluator_execution")
    tok_rule = tracker.start_evaluator_check("dg-rule")
    tok_fast = tracker.start_evaluator_check("dg-llm-fast")
    tok_slow = tracker.start_evaluator_check("dg-llm-slow")

    clock.advance(0.20)
    work_ms = 0.0
    work_ms += tracker.finish_evaluator_check(
        "dg-rule", tok_rule, duration_ms=10.0, outcome="evaluated"
    )
    work_ms += tracker.finish_evaluator_check(
        "dg-llm-fast", tok_fast, duration_ms=190.0, outcome="skipped"
    )
    work_ms += tracker.finish_evaluator_check(
        "dg-llm-slow", tok_slow, duration_ms=200.0, outcome="failed"
    )
    tracker.finish_stage("evaluator_execution", eval_t0, count=3, cumulative_ms=work_ms)
    tracker.record_sample_completed(failed=False)

    snap = tracker.snapshot_if_due(force=True)
    assert snap is not None
    assert snap["attempt"] == 2
    assert snap["sequence"] == 1
    assert snap["samples"] == {"total": 10, "completed": 1, "in_progress": 0, "failed": 0}
    assert snap["checks"] == {
        "total": 30,
        "completed": 3,
        "evaluated": 1,
        "skipped": 1,
        "failed": 1,
        "in_progress": 0,
    }
    # Wall elapsed is 250 ms (50 ms retrieval + 200 ms eval), while cumulative work is 450 ms.
    assert snap["timing"]["wall_elapsed_ms"] == 250
    assert snap["timing"]["cumulative_work_ms"] == 450
    assert snap["timing"]["parallelism_ratio"] == 1.8

    stages = {stage["stage"]: stage for stage in snap["stages"]}
    assert stages["trace_retrieval"]["wall_ms"] == 50
    assert stages["trace_retrieval"]["cumulative_ms"] == 50
    assert stages["evaluator_execution"]["wall_ms"] == 200
    assert stages["evaluator_execution"]["cumulative_ms"] == 400
    assert stages["evaluator_execution"]["share_pct"] == 80.0

    assert snap["bottleneck"] == {
        "kind": "evaluator",
        "stage": "evaluator_execution",
        "diagnoser_uuid": "dg-llm-slow",
        "label": "Slow Judge",
        "mode": "llm",
        "model_name": "reasoning-xl",
        "elapsed_ms": 200,
        "share_pct": 50.0,
        "stage_share_pct": 80.0,
    }


def test_sliding_window_throughput_tracks_recent_rate_not_lifetime_average():
    clock = _FakeClock()
    tracker = TaskProgressTracker(
        attempt=1,
        min_persist_interval_sec=1.0,
        throughput_window_sec=10.0,
        mono_clock=lambda: clock.mono,
        wall_clock=lambda: clock.wall,
    )
    tracker.register_evaluators([{"diagnoser_uuid": "dg-1", "name": "Rule", "mode": "rule"}])
    tracker.set_sample_total(100)

    # Burst: 20 samples completed in the first 2 seconds (10 samples/sec).
    clock.advance(2.0)
    for _ in range(20):
        tracker.record_immediate_check("dg-1", outcome="evaluated")
        tracker.record_sample_completed()
    fast_snap = tracker.snapshot_if_due(force=True)
    assert fast_snap is not None
    assert fast_snap["throughput"]["samples_per_sec"] == 10.0
    assert fast_snap["throughput"]["checks_per_sec"] == 10.0

    # Slowdown: over the next 20 seconds, only 2 samples complete (1 every 10s).
    clock.advance(10.0)
    tracker.record_immediate_check("dg-1", outcome="evaluated")
    tracker.record_sample_completed()
    clock.advance(10.0)
    tracker.record_immediate_check("dg-1", outcome="evaluated")
    tracker.record_sample_completed()

    slow_snap = tracker.snapshot_if_due(force=True)
    assert slow_snap is not None
    # Recent window (t=12..22) completed 1 sample over 10s -> 0.1 samples/sec.
    assert slow_snap["throughput"]["samples_per_sec"] == pytest.approx(0.1, abs=0.02)
    assert slow_snap["throughput"]["checks_per_sec"] == pytest.approx(0.1, abs=0.02)


def test_rate_limited_snapshot_bounds_persistence_frequency():
    clock = _FakeClock()
    tracker = TaskProgressTracker(
        attempt=1,
        min_persist_interval_sec=2.0,
        mono_clock=lambda: clock.mono,
        wall_clock=lambda: clock.wall,
    )
    first = tracker.snapshot_if_due(force=False)
    assert first is not None
    assert first["sequence"] == 1

    # 100 rapid checks within 1.5s produce zero extra snapshots.
    emitted = []
    for _ in range(100):
        clock.advance(0.015)
        snap = tracker.snapshot_if_due(force=False)
        if snap is not None:
            emitted.append(snap)
    assert emitted == []

    # Crossing the 2.0s threshold emits sequence 2.
    clock.advance(0.6)
    second = tracker.snapshot_if_due(force=False)
    assert second is not None
    assert second["sequence"] == 2

    terminal = tracker.finish(status="completed")
    assert terminal["sequence"] == 3
    assert terminal["phase"] == "completed"


def test_normalize_task_progress_enforces_stale_flag_and_attempt_fencing():
    clock = _FakeClock()
    tracker = TaskProgressTracker(
        attempt=2,
        min_persist_interval_sec=1.0,
        mono_clock=lambda: clock.mono,
        wall_clock=lambda: clock.wall,
    )
    raw = tracker.snapshot_if_due(force=True)
    assert raw is not None
    assert raw["schema_version"] == PROGRESS_SCHEMA_VERSION

    # Fresh update while running is not stale.
    fresh = normalize_task_progress(
        raw,
        task_status=TaskStatus.RUNNING,
        task_attempt=2,
        stale_after_sec=30.0,
        now=clock.wall + timedelta(seconds=10),
    )
    assert fresh is not None
    assert fresh["stale"] is False
    assert fresh["attempt"] == 2

    # Update older than threshold while running is flagged stale.
    stale = normalize_task_progress(
        raw,
        task_status=TaskStatus.RUNNING,
        task_attempt=2,
        stale_after_sec=30.0,
        now=clock.wall + timedelta(seconds=45),
    )
    assert stale is not None
    assert stale["stale"] is True

    # Terminal tasks are never flagged stale even if updated long ago.
    completed = normalize_task_progress(
        raw,
        task_status=TaskStatus.SUCCEEDED,
        task_attempt=2,
        stale_after_sec=30.0,
        now=clock.wall + timedelta(hours=2),
    )
    assert completed is not None
    assert completed["stale"] is False

    # Stale attempt progress (attempt 2 < task attempt 3) is rejected.
    assert (
        normalize_task_progress(
            raw,
            task_status=TaskStatus.RUNNING,
            task_attempt=3,
            stale_after_sec=30.0,
            now=clock.wall,
        )
        is None
    )

    # Corrupted / unsupported schema versions are rejected safely.
    assert (
        normalize_task_progress(
            {**raw, "schema_version": 99},
            task_status=TaskStatus.RUNNING,
            task_attempt=2,
        )
        is None
    )
