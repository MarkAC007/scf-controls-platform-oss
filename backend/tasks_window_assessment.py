# SPDX-License-Identifier: AGPL-3.0-only
"""Celery tasks for windowed evidence assessment.

Runs portfolio-level assessment of evidence in time windows derived from
EvidenceTracking.frequency. Single-evidence trigger + nightly refresh of
windows whose latest files are newer than the latest assessment.

Follows conventions from tasks_assessment.py (sync psycopg2 session per task).
"""
from __future__ import annotations

import logging
import os
from typing import Any, Dict, Optional
from uuid import UUID

from celery import shared_task
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from services.ai_switches import ai_evidence_assessment_enabled
from services.window_assessment_service import assess_window

from db_url import get_sync_database_url

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Sync DB session (same pattern as tasks_assessment._get_sync_session)
# ---------------------------------------------------------------------------

_SYNC_DATABASE_URL = (
    get_sync_database_url("postgresql+asyncpg://cg:cg@localhost:5432/cg_scf")
)

_sync_engine = None
SyncSession = None


def _get_sync_session():
    global _sync_engine, SyncSession
    if SyncSession is None:
        _sync_engine = create_engine(
            _SYNC_DATABASE_URL,
            pool_pre_ping=True,
            pool_size=2,
            max_overflow=3,
        )
        SyncSession = sessionmaker(bind=_sync_engine, expire_on_commit=False)
    return SyncSession()


# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

# Cap on how many evidence IDs the nightly refresh will enqueue in one run.
# Guards against cost spikes if a large backlog accumulates.
NIGHTLY_REFRESH_CAP = int(os.getenv("WINDOW_ASSESSMENT_NIGHTLY_CAP", "100"))


# ---------------------------------------------------------------------------
# Single-evidence window assessment
# ---------------------------------------------------------------------------

@shared_task(
    bind=True,
    name="tasks_window_assessment.assess_window_task",
    # A window longer than one call is several calls (four at a time) plus a
    # combining call. Must stay below the broker's visibility_timeout (11400s).
    time_limit=3600,
    soft_time_limit=3300,
    autoretry_for=(Exception,),
    retry_backoff=True,
    retry_kwargs={"max_retries": 2},
)
def assess_window_task(
    self,
    organization_id: str,
    evidence_id: str,
    requested_by_user_id: Optional[str] = None,
    assessment_source: str = "on_demand",
) -> Dict[str, Any]:
    """Run a windowed assessment for one evidence ID in one org."""
    task_id = self.request.id
    # Master switch, checked in the worker too: a job queued before the
    # switch was turned off must not reach the model.
    if not ai_evidence_assessment_enabled():
        logger.info(
            "assess_window_task[%s] skipped org=%s evidence=%s: AI evidence assessment is switched off",
            task_id, organization_id, evidence_id,
        )
        return {"status": "disabled", "evidence_id": evidence_id}
    logger.info(
        "assess_window_task[%s] starting org=%s evidence=%s",
        task_id, organization_id, evidence_id,
    )
    session = _get_sync_session()
    try:
        assessment = assess_window(
            session,
            organization_id=UUID(organization_id),
            evidence_id=evidence_id,
            assessment_source=assessment_source,
            requested_by_user_id=UUID(requested_by_user_id) if requested_by_user_id else None,
        )
        return {
            "assessment_id": str(assessment.id),
            "status": assessment.status,
            "relevance_score": float(assessment.relevance_score) if assessment.relevance_score is not None else None,
            "file_count": len(assessment.file_ids or []),
            "processing_time_ms": assessment.processing_time_ms,
            "cost_cents": float(assessment.cost_cents) if assessment.cost_cents is not None else None,
        }
    except Exception as exc:
        logger.error("assess_window_task[%s] failed: %s", task_id, exc, exc_info=True)
        raise
    finally:
        session.close()


# ---------------------------------------------------------------------------
# Nightly refresh — queue window assessments for stale evidence
# ---------------------------------------------------------------------------

def _scope_changed_windows(session, already_queued, limit: int) -> list[dict]:
    """Evidence whose latest window was assessed against a different control set.

    The control context hash on a window covers the controls, objectives and
    catalogue version it was assessed against. When the organisation's scope
    changes (a control brought in or taken out, or set to deferred or not
    applicable), the hash the context builder produces today no longer
    matches the stored one, and the window is re-assessed on this run rather
    than waiting for new evidence. A window with no stored hash is left alone,
    so this never re-runs history it cannot compare.
    """
    from services.assessment_prompts import assemble_control_context_sync

    latest = session.execute(
        text(
            """
            SELECT DISTINCT ON (ewa.organization_id, ewa.evidence_id)
                   ewa.organization_id::text AS org_id,
                   ewa.evidence_id,
                   ewa.control_context_hash
              FROM evidence_window_assessments ewa
              JOIN evidence_tracking et
                ON et.organization_id = ewa.organization_id
               AND et.evidence_id = ewa.evidence_id
             WHERE ewa.status <> 'processing'
             ORDER BY ewa.organization_id, ewa.evidence_id,
                      ewa.assessed_at DESC NULLS LAST
            """
        )
    ).mappings().all()

    out: list[dict] = []
    for row in latest:
        if len(out) >= limit:
            break
        key = (row["org_id"], row["evidence_id"])
        if key in already_queued or not row["control_context_hash"]:
            continue
        try:
            context = assemble_control_context_sync(
                session, row["evidence_id"], organization_id=row["org_id"],
            )
        except Exception as exc:  # noqa: BLE001 — one bad row must not stop the sweep
            logger.warning(
                "Scope check failed for org=%s evidence=%s: %s",
                row["org_id"], row["evidence_id"], exc,
            )
            continue
        if context is not None and context.context_hash != row["control_context_hash"]:
            out.append({"org_id": row["org_id"], "evidence_id": row["evidence_id"]})
    if out:
        logger.info("nightly_window_refresh: %d window(s) queued for a scope change", len(out))
    return out


@shared_task(
    bind=True,
    name="tasks_window_assessment.nightly_window_refresh_task",
    time_limit=1800,
    soft_time_limit=1500,
)
def nightly_window_refresh_task(self) -> Dict[str, Any]:
    """Find evidence where new files have landed since the last window
    assessment, or whose assessed controls no longer match the organisation's
    scope, and queue fresh window assessments for each.

    Cap is NIGHTLY_REFRESH_CAP to avoid cost spikes from big backlogs.
    """
    task_id = self.request.id
    if not ai_evidence_assessment_enabled():
        logger.info(
            "nightly_window_refresh_task[%s] skipped: AI evidence assessment is switched off",
            task_id,
        )
        return {"status": "disabled", "queued": 0}
    logger.info("nightly_window_refresh_task[%s] starting, cap=%d", task_id, NIGHTLY_REFRESH_CAP)
    session = _get_sync_session()
    try:
        rows = session.execute(
            text(
                """
                WITH per_evidence_latest AS (
                    SELECT ef.organization_id,
                           ef.evidence_id,
                           MAX(ef.uploaded_at) FILTER (WHERE ef.is_deleted = false) AS latest_file_at
                      FROM evidence_files ef
                     GROUP BY ef.organization_id, ef.evidence_id
                ),
                per_window_latest AS (
                    SELECT ewa.organization_id,
                           ewa.evidence_id,
                           MAX(ewa.assessed_at) AS latest_assessed_at
                      FROM evidence_window_assessments ewa
                     GROUP BY ewa.organization_id, ewa.evidence_id
                ),
                -- A window is also stale when its latest verdict was formed from a
                -- file that has since been soft-deleted: a delete adds no newer
                -- upload, so without this the withdrawn file's influence stands.
                latest_window_has_deleted AS (
                    SELECT DISTINCT w.organization_id, w.evidence_id
                      FROM evidence_window_assessments w
                      JOIN per_window_latest pw
                        ON pw.organization_id = w.organization_id
                       AND pw.evidence_id = w.evidence_id
                       AND pw.latest_assessed_at = w.assessed_at
                     CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(w.file_ids, '[]'::jsonb)) AS fid(id)
                      JOIN evidence_files d
                        ON d.id::text = fid.id
                       AND d.is_deleted = true
                )
                SELECT pe.organization_id::text AS org_id,
                       pe.evidence_id,
                       pe.latest_file_at,
                       pw.latest_assessed_at
                  FROM per_evidence_latest pe
             LEFT JOIN per_window_latest pw
                    ON pw.organization_id = pe.organization_id
                   AND pw.evidence_id = pe.evidence_id
             LEFT JOIN latest_window_has_deleted x
                    ON x.organization_id = pe.organization_id
                   AND x.evidence_id = pe.evidence_id
                 WHERE (pe.latest_file_at IS NOT NULL
                        AND (pw.latest_assessed_at IS NULL
                             OR pe.latest_file_at > pw.latest_assessed_at))
                    OR x.evidence_id IS NOT NULL
                 ORDER BY pe.latest_file_at ASC NULLS FIRST
                 LIMIT :cap
                """
            ),
            {"cap": NIGHTLY_REFRESH_CAP},
        ).mappings().all()

        rows = list(rows)
        seen = {(r["org_id"], r["evidence_id"]) for r in rows}
        room = max(0, NIGHTLY_REFRESH_CAP - len(rows))
        if room:
            rows.extend(_scope_changed_windows(session, seen, room))

        queued = 0
        for row in rows:
            try:
                assess_window_task.delay(
                    organization_id=row["org_id"],
                    evidence_id=row["evidence_id"],
                    requested_by_user_id=None,
                    assessment_source="auto",
                )
                queued += 1
            except Exception as exc:
                logger.error(
                    "Failed to enqueue window assessment for org=%s evidence=%s: %s",
                    row["org_id"], row["evidence_id"], exc,
                )

        logger.info(
            "nightly_window_refresh_task[%s] queued=%d candidates=%d",
            task_id, queued, len(rows),
        )
        return {"queued": queued, "candidates": len(rows), "cap": NIGHTLY_REFRESH_CAP}
    finally:
        session.close()
