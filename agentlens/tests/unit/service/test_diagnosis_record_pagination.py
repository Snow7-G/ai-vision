"""Tests for SQL-pushed diagnosis record dedup, filtering, and pagination beyond 50k rows."""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from agentlens.domain.enums import ReviewStatus
from agentlens.infra.antcollector import InMemoryAntcollectorClient
from agentlens.infra.signoz.dialect import (
    FlatColumnDialect,
    SignozObDialect,
    period_to_unix_nano,
)
from agentlens.infra.signoz.ob_client import SignozObClient
from agentlens.service import diagnosis_record_store as store_module
from agentlens.service.diagnosis_record_store import DiagnosisRecordStore
from agentlens.web.deps import get_diagnoser_table, get_record_store
from agentlens.web.routes.diagnosis_record import router

_FLAT_COLUMNS = (
    "name",
    "period",
    "attributes.uuid",
    "attributes.task_uuid",
    "attributes.job_uuid",
    "attributes.diagnoser_uuid",
    "attributes.diagnoser_version",
    "attributes.target_type",
    "attributes.target_id",
    "attributes.owner_id",
    "attributes.exp_ver_id",
    "attributes.model",
    "attributes.verdict",
    "attributes.review_status",
    "attributes.summary",
    "attributes.reviewed_at",
    "attributes.diagnosed_at",
    "attributes.target_created_at",
    "attributes.attempt",
    "attributes.record.body",
)


class _RecordingSqliteReader:
    """Real SQLite executor over FlatColumnDialect tracking SQL and row counts."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn
        self.queries: list[tuple[str, dict[str, Any] | None, int]] = []

    def query(
        self,
        sql: str,
        *,
        log_sql: bool = True,
        parameters: dict[str, Any] | None = None,
        preserve_attribute_types: tuple[str, ...] = (),
    ) -> list[dict[str, Any]]:
        rows = [dict(row) for row in self._conn.execute(sql, parameters or {})]
        self.queries.append((sql, parameters, len(rows)))
        return rows


def _create_flat_sqlite_db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    col_defs = ", ".join(
        f"`{col}` INTEGER" if col == "attributes.attempt" else f"`{col}` TEXT"
        for col in _FLAT_COLUMNS
    )
    conn.execute(f"CREATE TABLE agentlens_trace ({col_defs})")
    conn.execute(
        "CREATE INDEX idx_trace_job_uuid ON agentlens_trace "
        "(`name`, `attributes.job_uuid`, `attributes.uuid`)"
    )
    return conn


def _register_mysql_json_udfs(dbapi_conn: Any, _connection_record: Any) -> None:
    """Register MySQL/OceanBase-compatible JSON_UNQUOTE and JSON_VALUE UDFs on SQLite."""

    def _json_unquote(value: Any) -> Any:
        if value is None:
            return None
        if isinstance(value, str):
            if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
                try:
                    decoded = json.loads(value)
                    if isinstance(decoded, str):
                        return decoded
                except ValueError:
                    pass
            return value
        return str(value)

    def _json_value(doc: Any, path: Any) -> Any:
        if doc is None or path is None:
            return None
        try:
            parsed = json.loads(doc) if isinstance(doc, (str, bytes)) else doc
        except ValueError:
            return None
        if not isinstance(parsed, dict):
            return None
        if isinstance(path, str) and path.startswith('$."') and path.endswith('"'):
            key = path[3:-1].replace('\\"', '"').replace("\\\\", "\\")
        elif isinstance(path, str) and path.startswith("$."):
            key = path[2:]
        else:
            return None
        val = parsed.get(key)
        if val is None:
            return None
        if isinstance(val, bool):
            return "true" if val else "false"
        if isinstance(val, (int, float)):
            return str(val)
        if isinstance(val, str):
            return val
        return None

    dbapi_conn.create_function("JSON_UNQUOTE", 1, _json_unquote)
    dbapi_conn.create_function("JSON_VALUE", 2, _json_value)


def _create_ob_sqlite_engine():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    event.listen(engine, "connect", _register_mysql_json_udfs)
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE signoz_traces (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    org_id TEXT NOT NULL,
                    space_id TEXT,
                    span_name TEXT NOT NULL,
                    `timestamp` INTEGER NOT NULL,
                    attributes TEXT NOT NULL
                )
                """
            )
        )
        conn.execute(
            text("CREATE INDEX idx_ob_org_span ON signoz_traces (org_id, span_name, `timestamp`)")
        )
    return engine


def _body_json(
    *,
    uuid: str,
    job_uuid: str,
    task_uuid: str = "t-1",
    diagnoser_uuid: str = "dg-1",
    diagnoser_version: str = "v1",
    target_id: str,
    space_uuid: str = "space-1",
    category: str | None = None,
) -> str:
    snapshot: dict[str, Any] = {}
    if category is not None:
        snapshot = {
            "schema_version": 3,
            "score_policy_version": "lightweight-v1",
            "diagnoser_definition": {
                "uuid": diagnoser_uuid,
                "key": f"{category}-check",
                "name": f"{category.title()} check",
                "category": category,
                "weight": 1,
                "score_role": "quality",
                "metrics": [{"name": "m1", "desc": "Metric 1"}],
                "version": diagnoser_version,
                "revision": "1.0.0",
                "digest": "a" * 64,
            },
        }
    return json.dumps(
        {
            "uuid": uuid,
            "task_uuid": task_uuid,
            "job_uuid": job_uuid,
            "diagnoser_uuid": diagnoser_uuid,
            "diagnoser_version": diagnoser_version,
            "target_type": "trace",
            "target_id": target_id,
            "space_uuid": space_uuid,
            "trace_snapshot": snapshot,
        }
    )


def test_generated_sql_pushes_dedup_review_filter_tiebreak_and_bounded_paging():
    class CaptureReader:
        def __init__(self) -> None:
            self.sql = ""
            self.parameters: dict[str, Any] | None = None

        def query(self, sql: str, *, parameters: dict[str, Any] | None = None):
            self.sql = sql
            self.parameters = parameters
            return []

    ob_reader = CaptureReader()
    ob_store = DiagnosisRecordStore(
        ob_reader,
        InMemoryAntcollectorClient(),
        table="signoz_traces",
        dialect=SignozObDialect(org_id="org-main"),
    )
    ob_store.query_record_list(
        job_uuid=["j-1", "j-2"],
        review_status="pending",
        keyword="timeout_50%",
        limit=50,
        offset=50_000,
        sort_by="diagnosed_at",
        sort_order="desc",
        task_uuid="t-1",
    )
    # Offset > 0 with empty rows triggers the fallback COUNT(*) query as the last call,
    # so capture a page query at offset=0 to inspect the full page SQL.
    ob_store.query_record_list(
        job_uuid=["j-1", "j-2"],
        review_status="pending",
        keyword="timeout_50%",
        limit=50,
        offset=0,
        sort_by="diagnosed_at",
        sort_order="desc",
        task_uuid="t-1",
    )
    sql = ob_reader.sql
    assert "LIMIT 50000" not in sql
    assert "ROW_NUMBER() OVER (" in sql
    assert "PARTITION BY JSON_UNQUOTE(JSON_EXTRACT(`attributes`, '$.\"uuid\"'))" in sql
    expected_attempt = (
        "COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(`attributes`, "
        "'$.\"attempt\"')) AS SIGNED), 0) DESC"
    )
    assert expected_attempt in sql
    assert "`timestamp` DESC" in sql
    assert "COUNT(*) OVER () AS `_total_count`" in sql
    assert "LIMIT 50 OFFSET 0" in sql
    assert "`org_id` = 'org-main'" in sql
    assert "JSON_VALUE(`attributes`, '$.\"diagnosed_at\"') AS `attributes.diagnosed_at`" in sql
    assert "JSON_VALUE(`attributes`, '$.\"reviewed_at\"') AS `attributes.reviewed_at`" in sql
    assert (
        "CASE WHEN `attributes.diagnosed_at` IS NULL OR `attributes.diagnosed_at` = '' "
        "THEN 1 ELSE 0 END ASC"
    ) in sql
    assert "`attributes.uuid` ASC, `attributes.job_uuid` ASC" in sql

    # Authoritative version selection (_deduped) MUST happen BEFORE review_status/keyword filters.
    dedup_boundary = sql.index(") AS `_deduped`")
    inner_sql = sql[:dedup_boundary]
    outer_sql = sql[dedup_boundary:]
    assert "`attributes.review_status` = 'pending'" not in inner_sql
    assert "`_rn` = 1" in outer_sql
    assert "`attributes.review_status` = 'pending'" in outer_sql
    assert "LIKE :keyword_pattern ESCAPE '!'" in outer_sql
    assert ob_reader.parameters == {"keyword_pattern": "%timeout!_50!%%"}


def test_complete_deduplicated_pagination_with_60000_logical_and_40000_reviews():
    """Issue #675 scale test: 60,000 logical records + 40,000 appended reviews (100,000 rows)."""
    logical_count = 60_000
    review_count = 40_000
    jobs = ("j-1", "j-2", "j-3")
    base_time = datetime(2026, 7, 1, 0, 0, 0)

    with closing(_create_flat_sqlite_db()) as conn:
        placeholders = ", ".join("?" for _ in _FLAT_COLUMNS)
        insert_sql = f"INSERT INTO agentlens_trace VALUES ({placeholders})"

        initial_rows = []
        for idx in range(logical_count):
            uuid = f"r-{idx:05d}"
            job_uuid = jobs[idx % len(jobs)]
            # Include ties (groups of 10 share diagnosed_at) and NULL timestamps (every 1000th).
            diagnosed_at = (
                "" if idx % 1000 == 0 else (base_time + timedelta(seconds=idx // 10)).isoformat()
            )
            target_created_at = (base_time + timedelta(seconds=idx)).isoformat(
                sep=" ", timespec="microseconds"
            )
            period = (base_time + timedelta(seconds=idx)).isoformat(
                sep=" ", timespec="microseconds"
            )
            initial_rows.append(
                (
                    "diagnosis_record",
                    period,
                    uuid,
                    "t-1",
                    job_uuid,
                    "dg-1",
                    "v1",
                    "trace",
                    f"trace-{idx:05d}",
                    "owner-1",
                    "|1001|",
                    "model-a",
                    "bad",
                    "pending",
                    f"summary-{idx:05d}",
                    "",
                    diagnosed_at,
                    target_created_at,
                    1,
                    "{}",
                )
            )

        review_rows = []
        for idx in range(review_count):
            uuid = f"r-{idx:05d}"
            job_uuid = jobs[idx % len(jobs)]
            diagnosed_at = (
                "" if idx % 1000 == 0 else (base_time + timedelta(seconds=idx // 10)).isoformat()
            )
            target_created_at = (base_time + timedelta(seconds=idx)).isoformat(
                sep=" ", timespec="microseconds"
            )
            review_period = (base_time + timedelta(days=1, seconds=idx)).isoformat(
                sep=" ", timespec="microseconds"
            )
            reviewed_at = (base_time + timedelta(days=1, seconds=idx)).isoformat()
            review_rows.append(
                (
                    "diagnosis_record",
                    review_period,
                    uuid,
                    "t-1",
                    job_uuid,
                    "dg-1",
                    "v1",
                    "trace",
                    f"trace-{idx:05d}",
                    "owner-1",
                    "|1001|",
                    "model-a",
                    "bad",
                    "confirmed",
                    f"summary-{idx:05d}",
                    reviewed_at,
                    diagnosed_at,
                    target_created_at,
                    1,
                    "{}",
                )
            )

        conn.executemany(insert_sql, initial_rows)
        conn.executemany(insert_sql, review_rows)
        conn.commit()

        physical_rows = conn.execute("SELECT COUNT(*) FROM agentlens_trace").fetchone()[0]
        assert physical_rows == 100_000

        reader = _RecordingSqliteReader(conn)
        store = DiagnosisRecordStore(
            reader,
            InMemoryAntcollectorClient(),
            table="agentlens_trace",
            dialect=FlatColumnDialect(),
        )

        # Traverse every single one of the 60,000 logical records across pages.
        page_size = 10_000
        seen_uuids: list[str] = []
        seen_status: dict[str, ReviewStatus] = {}
        offset = 0
        while True:
            items, total = store.query_record_list(
                job_uuid=list(jobs),
                task_uuid="t-1",
                limit=page_size,
                offset=offset,
                sort_by="diagnosed_at",
                sort_order="desc",
            )
            assert total == 60_000
            if not items:
                break
            expected_len = min(page_size, 60_000 - offset)
            assert len(items) == expected_len
            for item in items:
                seen_uuids.append(item.uuid)
                seen_status[item.uuid] = item.review_status
            offset += len(items)

        assert len(seen_uuids) == 60_000
        assert len(set(seen_uuids)) == 60_000
        # Every reviewed record shows confirmed; every unreviewed record shows pending.
        assert all(seen_status[f"r-{i:05d}"] == ReviewStatus.CONFIRMED for i in range(review_count))
        assert all(
            seen_status[f"r-{i:05d}"] == ReviewStatus.PENDING
            for i in range(review_count, logical_count)
        )
        # Verify bounded reads: Python NEVER received more than page_size rows per SQL query.
        assert all(row_count <= page_size for _, _, row_count in reader.queries)

        # Also verify HTTP-sized 200-row pages crossing the old 50,000 boundary and beyond end.
        for boundary_offset, expected_count in (
            (49_900, 200),
            (50_000, 200),
            (59_900, 100),
            (60_000, 0),
        ):
            page_items, page_total = store.query_record_list(
                job_uuid=list(jobs),
                task_uuid="t-1",
                limit=200,
                offset=boundary_offset,
                sort_by="diagnosed_at",
                sort_order="desc",
            )
            assert page_total == 60_000
            assert len(page_items) == expected_count
            assert [it.uuid for it in page_items] == seen_uuids[
                boundary_offset : boundary_offset + expected_count
            ]

        # Authoritative version selection before review_status filter across all 100,000 rows.
        pending_items, pending_total = store.query_record_list(
            job_uuid=list(jobs),
            task_uuid="t-1",
            verdict=["bad"],
            review_status="pending",
            limit=200,
            offset=0,
            sort_by="uuid",
            sort_order="asc",
        )
        assert pending_total == 20_000
        assert [it.uuid for it in pending_items[:5]] == [
            f"r-{i:05d}" for i in range(40_000, 40_005)
        ]
        assert all(it.review_status == ReviewStatus.PENDING for it in pending_items)

        confirmed_items, confirmed_total = store.query_record_list(
            job_uuid=list(jobs),
            task_uuid="t-1",
            review_status="confirmed",
            limit=200,
            offset=39_900,
            sort_by="uuid",
            sort_order="asc",
        )
        assert confirmed_total == 40_000
        assert len(confirmed_items) == 100
        assert confirmed_items[-1].uuid == "r-39999"

        # limit=0 returns exact total via lightweight COUNT(*) without fetching record.body.
        zero_items, zero_total = store.query_record_list(
            job_uuid=list(jobs),
            task_uuid="t-1",
            limit=0,
            offset=0,
        )
        assert zero_items == []
        assert zero_total == 60_000
        last_sql, _, _ = reader.queries[-1]
        assert "record.body" not in last_sql
        assert "COUNT(*) AS `_total_count`" in last_sql


def test_ob_dialect_review_transition_isolation_ties_and_null_timestamps():
    """Execute real SignozObDialect + SignozObClient SQL on JSON attributes schema."""
    engine = _create_ob_sqlite_engine()
    try:
        store = DiagnosisRecordStore(
            SignozObClient("", engine=engine),
            InMemoryAntcollectorClient(),
            table="signoz_traces",
            dialect=SignozObDialect(org_id="org-main"),
        )

        def insert_span(
            *,
            org_id: str = "org-main",
            space_id: str = "space-1",
            timestamp_text: str,
            attrs: dict[str, Any],
        ) -> None:
            with engine.begin() as conn:
                conn.execute(
                    text(
                        """
                        INSERT INTO signoz_traces
                            (org_id, space_id, span_name, `timestamp`, attributes)
                        VALUES (:org_id, :space_id, 'diagnosis_record', :ts, :attrs)
                        """
                    ),
                    {
                        "org_id": org_id,
                        "space_id": space_id,
                        "ts": period_to_unix_nano(timestamp_text),
                        "attrs": json.dumps(attrs),
                    },
                )

        def make_attrs(
            uuid: str,
            *,
            job_uuid: str = "j-auth-1",
            space_uuid: str = "space-1",
            attempt: int = 1,
            review_status: str = "pending",
            reviewed_at: str | None = "",
            diagnosed_at: str | None = "2026-07-19T10:00:00",
            target_created_at: str | None = "2026-07-19 09:00:00.000000",
            summary: str = "bad case",
            target_id: str | None = None,
            category: str | None = "outcome",
        ) -> dict[str, Any]:
            tid = target_id or f"trace-{uuid}"
            return {
                "space_id": space_uuid,
                "uuid": uuid,
                "task_uuid": "t-1",
                "job_uuid": job_uuid,
                "diagnoser_uuid": "dg-1",
                "diagnoser_version": "v1",
                "target_type": "trace",
                "target_id": tid,
                "owner_id": "owner-1",
                "exp_ver_id": "|1001|",
                "model": "model-a",
                "verdict": "bad",
                "review_status": review_status,
                "summary": summary,
                "attempt": attempt,
                "reviewed_at": reviewed_at,
                "diagnosed_at": diagnosed_at,
                "target_created_at": target_created_at,
                "record.body": _body_json(
                    uuid=uuid,
                    job_uuid=job_uuid,
                    target_id=tid,
                    space_uuid=space_uuid,
                    category=category,
                ),
            }

        # R001 starts pending, then moves to confirmed via appended review revision.
        insert_span(timestamp_text="2026-07-19 10:00:00", attrs=make_attrs("R001"))
        # R002 stays pending, with the SAME diagnosed_at as R001 across a different authorized Job.
        insert_span(
            timestamp_text="2026-07-19 10:00:00",
            attrs=make_attrs("R002", job_uuid="j-auth-2", reviewed_at=None),
        )
        # R003 has JSON null diagnosed_at and JSON null reviewed_at.
        insert_span(
            timestamp_text="2026-07-19 10:00:00",
            attrs=make_attrs("R003", job_uuid="j-auth-1", diagnosed_at=None, reviewed_at=None),
        )
        # R004 has empty-string diagnosed_at and reviewed_at (must tie identically with NULL).
        insert_span(
            timestamp_text="2026-07-19 10:00:00",
            attrs=make_attrs("R004", job_uuid="j-auth-2", diagnosed_at="", reviewed_at=""),
        )
        # R005 ties on period between unreviewed and reviewed rows; reviewed_at breaks the tie.
        insert_span(
            timestamp_text="2026-07-19 10:05:00",
            attrs=make_attrs("R005", review_status="pending", reviewed_at=""),
        )
        insert_span(
            timestamp_text="2026-07-19 10:05:00",
            attrs=make_attrs(
                "R005",
                review_status="confirmed",
                reviewed_at="2026-07-19T10:05:00",
            ),
        )
        # R006 has higher attempt=2 with an earlier period than attempt=1; higher attempt must win.
        insert_span(
            timestamp_text="2026-07-19 10:10:00",
            attrs=make_attrs("R006", attempt=1, summary="old attempt summary"),
        )
        insert_span(
            timestamp_text="2026-07-19 10:01:00",
            attrs=make_attrs("R006", attempt=2, summary="winning attempt summary"),
        )
        # Unauthorized Space/Job and foreign org records MUST be excluded from items AND total.
        insert_span(
            space_id="space-other",
            timestamp_text="2026-07-19 10:00:00",
            attrs=make_attrs("R-UNAUTH-JOB", job_uuid="j-unauth", space_uuid="space-other"),
        )
        insert_span(
            org_id="org-other",
            timestamp_text="2026-07-19 10:00:00",
            attrs=make_attrs("R-OTHER-ORG", job_uuid="j-auth-1"),
        )

        # Before R001 is reviewed: R001 appears in pending.
        pending_before, pending_total_before = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            review_status="pending",
            sort_by="uuid",
            sort_order="asc",
        )
        assert pending_total_before == 5
        assert [it.uuid for it in pending_before] == ["R001", "R002", "R003", "R004", "R006"]

        # Append R001 review transition: pending -> confirmed.
        insert_span(
            timestamp_text="2026-07-19 12:00:00",
            attrs=make_attrs(
                "R001",
                review_status="confirmed",
                reviewed_at="2026-07-19T12:00:00",
            ),
        )

        # R001's old pending version MUST NOT be returned under review_status=pending.
        pending_after, pending_total_after = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            review_status="pending",
            sort_by="uuid",
            sort_order="asc",
        )
        assert pending_total_after == 4
        assert [it.uuid for it in pending_after] == ["R002", "R003", "R004", "R006"]

        # R001 and R005 appear under review_status=confirmed; unauthorized records excluded.
        confirmed_after, confirmed_total_after = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            review_status="confirmed",
            sort_by="reviewed_at",
            sort_order="desc",
        )
        assert confirmed_total_after == 2
        assert [it.uuid for it in confirmed_after] == ["R001", "R005"]
        assert confirmed_after[0].space_uuid == "space-1"
        assert confirmed_after[0].diagnoser_definition is not None
        assert confirmed_after[0].diagnoser_definition["category"] == "outcome"

        # Deterministic total order across Jobs with ties and NULL/empty timestamps (asc & desc).
        for sort_by in ("diagnosed_at", "reviewed_at"):
            for sort_order in ("asc", "desc"):
                collected: list[str] = []
                for offset in range(0, 8, 2):
                    page, total = store.query_record_list(
                        job_uuid=["j-auth-1", "j-auth-2"],
                        task_uuid="t-1",
                        limit=2,
                        offset=offset,
                        sort_by=sort_by,
                        sort_order=sort_order,
                    )
                    assert total == 6
                    collected.extend(it.uuid for it in page)
                assert len(collected) == 6
                assert len(set(collected)) == 6
                if sort_by == "diagnosed_at":
                    # Non-null ties (R001, R002, R005, R006) precede NULL/empty (R003, R004),
                    # and ties break by uuid ASC in BOTH asc and desc.
                    assert collected == ["R001", "R002", "R005", "R006", "R003", "R004"]
                else:
                    # R001 (12:00) and R005 (10:05) precede NULL/empty (R002, R003, R004, R006).
                    expected_prefix = ["R005", "R001"] if sort_order == "asc" else ["R001", "R005"]
                    assert collected == expected_prefix + ["R002", "R003", "R004", "R006"]

        # Keyword search runs AFTER authoritative version selection and escapes LIKE wildcards.
        old_kw, old_kw_total = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            keyword="old attempt",
        )
        assert old_kw_total == 0
        assert old_kw == []

        win_kw, win_kw_total = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            keyword="WINNING ATTEMPT",
        )
        assert win_kw_total == 1
        assert [it.uuid for it in win_kw] == ["R006"]

        # Special LIKE characters (% and _) must be matched literally, not as wildcards.
        insert_span(
            timestamp_text="2026-07-19 13:00:00",
            attrs=make_attrs("R-SPECIAL", summary="rate 50%_drop!ok"),
        )
        special_items, special_total = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            keyword="50%_drop!ok",
        )
        assert special_total == 1
        assert [it.uuid for it in special_items] == ["R-SPECIAL"]

        # frozen_diagnoser_by_task without category pushes (task, diagnoser) pairs into SQL.
        frozen_items, frozen_total = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            frozen_diagnoser_by_task={"t-1": ["dg-1"]},
            sort_by="uuid",
            sort_order="asc",
        )
        assert frozen_total == 7
        assert len(frozen_items) == 7

        empty_frozen_items, empty_frozen_total = store.query_record_list(
            job_uuid=["j-auth-1", "j-auth-2"],
            task_uuid="t-1",
            frozen_diagnoser_by_task={"t-1": ["dg-missing"]},
        )
        assert empty_frozen_total == 0
        assert empty_frozen_items == []
    finally:
        engine.dispose()


def test_category_filter_scans_deduplicated_batches_without_50k_cap(monkeypatch):
    monkeypatch.setattr(store_module, "_CATEGORY_SCAN_BATCH_SIZE", 5)
    with closing(_create_flat_sqlite_db()) as conn:
        placeholders = ", ".join("?" for _ in _FLAT_COLUMNS)
        insert_sql = f"INSERT INTO agentlens_trace VALUES ({placeholders})"
        base_time = datetime(2026, 7, 1, 0, 0, 0)
        rows = []
        for idx in range(18):
            uuid = f"r-{idx:02d}"
            cat = "outcome" if idx % 3 == 0 else "process"
            body = _body_json(
                uuid=uuid,
                job_uuid="j-1",
                target_id=f"trace-{idx:02d}",
                category=cat,
            )
            rows.append(
                (
                    "diagnosis_record",
                    (base_time + timedelta(seconds=idx)).isoformat(
                        sep=" ", timespec="microseconds"
                    ),
                    uuid,
                    "t-1",
                    "j-1",
                    "dg-1",
                    "v1",
                    "trace",
                    f"trace-{idx:02d}",
                    "owner-1",
                    "",
                    "",
                    "bad",
                    "pending",
                    f"summary-{idx:02d}",
                    "",
                    (base_time + timedelta(seconds=idx)).isoformat(),
                    (base_time + timedelta(seconds=idx)).isoformat(
                        sep=" ", timespec="microseconds"
                    ),
                    1,
                    body,
                )
            )
        # Upgrade r-00 from outcome (attempt=1) to process (attempt=2): must leave outcome set!
        rows.append(
            (
                "diagnosis_record",
                (base_time + timedelta(days=1)).isoformat(sep=" ", timespec="microseconds"),
                "r-00",
                "t-1",
                "j-1",
                "dg-1",
                "v1",
                "trace",
                "trace-00",
                "owner-1",
                "",
                "",
                "bad",
                "confirmed",
                "summary-00",
                (base_time + timedelta(days=1)).isoformat(),
                base_time.isoformat(),
                base_time.isoformat(sep=" ", timespec="microseconds"),
                2,
                _body_json(
                    uuid="r-00",
                    job_uuid="j-1",
                    target_id="trace-00",
                    category="process",
                ),
            )
        )
        conn.executemany(insert_sql, rows)
        conn.commit()

        reader = _RecordingSqliteReader(conn)
        store = DiagnosisRecordStore(
            reader,
            InMemoryAntcollectorClient(),
            table="agentlens_trace",
            dialect=FlatColumnDialect(),
        )

        # Original outcome records: 0, 3, 6, 9, 12, 15; r-00 changed to process -> 5 remain.
        page, total = store.query_record_list(
            job_uuid="j-1",
            task_uuid="t-1",
            category="outcome",
            frozen_diagnoser_by_task={},
            legacy_diagnoser_uuids=[],
            limit=2,
            offset=2,
            sort_by="uuid",
            sort_order="asc",
        )
        assert total == 5
        assert [it.uuid for it in page] == ["r-09", "r-12"]
        # Verified multi-batch SQL scanning (18 deduped rows / batch size 5 = 4 batches).
        assert len(reader.queries) == 4
        assert all(row_count <= 5 for _, _, row_count in reader.queries)


def test_http_route_preserves_legacy_fields_and_pagination_over_sql_store():
    engine = _create_ob_sqlite_engine()
    try:
        store = DiagnosisRecordStore(
            SignozObClient("", engine=engine),
            InMemoryAntcollectorClient(),
            table="signoz_traces",
            dialect=SignozObDialect(org_id="org-main"),
        )
        now = datetime(2026, 7, 19, 10, 0, 0)
        for idx in range(3):
            uuid = f"r-{idx}"
            attrs = {
                "space_id": "space-1",
                "uuid": uuid,
                "task_uuid": "t-1",
                "job_uuid": "j-1",
                "diagnoser_uuid": "dg-1",
                "diagnoser_version": "v1",
                "target_type": "trace",
                "target_id": f"trace-{idx}",
                "owner_id": "owner-legacy",
                "exp_ver_id": "|1001|1002|",
                "model": "legacy-model",
                "verdict": "bad",
                "review_status": "pending",
                "summary": f"summary-{idx}",
                "attempt": 1,
                "reviewed_at": "",
                "diagnosed_at": (now + timedelta(minutes=idx)).isoformat(),
                "target_created_at": now.isoformat(sep=" ", timespec="microseconds"),
                "record.body": _body_json(
                    uuid=uuid,
                    job_uuid="j-1",
                    target_id=f"trace-{idx}",
                    space_uuid="space-1",
                    category="outcome",
                ),
            }
            with engine.begin() as conn:
                conn.execute(
                    text(
                        """
                        INSERT INTO signoz_traces
                            (org_id, space_id, span_name, `timestamp`, attributes)
                        VALUES ('org-main', 'space-1', 'diagnosis_record', :ts, :attrs)
                        """
                    ),
                    {
                        "ts": period_to_unix_nano(
                            (now + timedelta(minutes=idx)).strftime("%Y-%m-%d %H:%M:%S")
                        ),
                        "attrs": json.dumps(attrs),
                    },
                )

        app = FastAPI()
        app.include_router(router)
        app.dependency_overrides[get_record_store] = lambda: store
        app.dependency_overrides[get_diagnoser_table] = lambda: SimpleNamespace(list=lambda: [])
        client = TestClient(app)

        resp = client.get(
            "/api/v1/diagnosis-records",
            params={
                "job_uuid": "j-1",
                "task_uuid": "t-1",
                "limit": 2,
                "offset": 1,
                "sort_by": "diagnosed_at",
                "sort_order": "desc",
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["total"] == 3
        assert [it["uuid"] for it in body["items"]] == ["r-1", "r-0"]
        first = body["items"][0]
        assert first["owner_id"] == "owner-legacy"
        assert first["exp_ver_id"] == "|1001|1002|"
        assert first["model"] == "legacy-model"
        assert first["space_uuid"] == "space-1"
        assert first["diagnoser_definition"]["category"] == "outcome"
        assert set(first) == {
            "space_uuid",
            "diagnoser_definition",
            "uuid",
            "task_uuid",
            "job_uuid",
            "diagnoser_uuid",
            "diagnoser_version",
            "target_type",
            "target_id",
            "owner_id",
            "exp_ver_id",
            "model",
            "verdict",
            "review_status",
            "summary",
            "reviewed_at",
            "diagnosed_at",
            "target_created_at",
        }
    finally:
        engine.dispose()
