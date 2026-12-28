# SPDX-License-Identifier: AGPL-3.0-only
"""Export a register to a spreadsheet, and import one with a preview.

Three routes for each register in ``services.registers``. Export needs the role
that reads the register, import the role its own create and edit routes need.

The file is read first, in a worker thread, and until that is done the request
holds neither a database connection nor the lock that takes an organisation's
imports one at a time.

An import is two calls. The preview reads the file and writes nothing. It
returns what each row would do and a fingerprint: a digest of the file, and a
digest of the plan. The confirm sends the same file and that fingerprint. The
server plans again inside the transaction that writes, with the records locked,
and writes only if both digests still match. So a different file, a register
that has moved since, or a caller whose role has changed is refused, and what
is written is what was shown. Nothing is kept between the two calls.
"""
import asyncio
import logging
from datetime import date
from typing import List, Literal, Optional
from uuid import UUID
from weakref import WeakValueDictionary

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from auth import OrgMembership, require_org_role
from database import get_db
from services.audit_service import detect_action_source, get_request_id
from services.reconciliation_service import org_lock_key
from services.register_files import (
    MAX_FILE_BYTES,
    XLSX_CONTENT_TYPE,
    RegisterFileError,
    build_workbook,
    file_digest,
    plan_digest,
    read_rows,
    totals,
)
from services.registers import REGISTERS, Actor, Register

logger = logging.getLogger(__name__)

router = APIRouter(tags=["register-files"])

#: int32 of b"REGF": the lock class that takes an organisation's imports one at
#: a time, so the same file confirmed twice at once is written once.
_IMPORT_LOCK_CLASS = 0x5245_4746

#: Files are read one at a time in each process. Reading is Python work, so
#: several at once finish no sooner and slow every other request.
_READING = asyncio.Semaphore(1)
#: Each organisation's turn to queue for that. Only one file of an organisation
#: waits to be read, however many it sends, so another's waits behind one of
#: them at most. An entry goes when no request is using it.
_TURNS: WeakValueDictionary = WeakValueDictionary()


class RegisterImportChange(BaseModel):
    field: str
    old: str
    new: str


class RegisterImportRow(BaseModel):
    row: int
    key: str
    outcome: Literal["new", "changed", "unchanged", "refused"]
    reason: Optional[str] = None
    changes: List[RegisterImportChange] = []


class RegisterImportTotals(BaseModel):
    rows: int
    new: int
    changed: int
    unchanged: int
    refused: int


class RegisterImportPreview(BaseModel):
    """What an import would do, row by row. Send ``fingerprint`` back to confirm it."""
    register_name: str
    fingerprint: str
    totals: RegisterImportTotals
    rows: List[RegisterImportRow]


class RegisterImportResult(BaseModel):
    """What an import wrote."""
    register_name: str
    totals: RegisterImportTotals


def _add_routes(register: Register) -> None:
    path = f"/organizations/{{org_id}}/registers/{register.key}"
    title = register.title.lower()

    @router.get(f"{path}/export", response_class=Response, summary=f"Export {title} to a spreadsheet")
    async def export_register(
        org_id: UUID,
        template: bool = Query(False, description="Headings only, to fill in and import"),
        membership: OrgMembership = Depends(require_org_role("viewer")),
        db: AsyncSession = Depends(get_db),
    ):
        records = [] if template else await register.records(db, org_id)
        content = await asyncio.to_thread(build_workbook, register.title, register.columns, records)
        name = f"{register.key}-template" if template else f"{register.key}-{date.today().isoformat()}"
        return Response(
            content=content,
            media_type=XLSX_CONTENT_TYPE,
            headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"', "Cache-Control": "no-store"},
        )

    @router.post(
        f"{path}/import/preview", response_model=RegisterImportPreview, summary=f"Preview an import of {title}",
    )
    async def preview_import(
        org_id: UUID,
        request: Request,
        file: UploadFile = File(..., description=".xlsx or .csv"),
        membership: OrgMembership = Depends(require_org_role(register.import_role)),
        db: AsyncSession = Depends(get_db),
    ):
        data = await _receive(file)
        rows = await _parse(register, db, org_id, data, file.filename)
        plan = await register.plan(db, _actor(membership, request), org_id, rows)
        return RegisterImportPreview(
            register_name=register.key,
            fingerprint=f"{file_digest(data)}.{plan_digest(register.key, org_id, plan)}",
            totals=totals(plan),
            rows=[row.public() for row in plan],
        )

    @router.post(f"{path}/import", response_model=RegisterImportResult, summary=f"Import {title}")
    async def confirm_import(
        org_id: UUID,
        request: Request,
        file: UploadFile = File(..., description="The file that was previewed"),
        fingerprint: str = Form(..., max_length=200, description="From the preview"),
        membership: OrgMembership = Depends(require_org_role(register.import_role)),
        db: AsyncSession = Depends(get_db),
    ):
        data = await _receive(file)
        previewed_file, _, previewed_plan = fingerprint.partition(".")
        if file_digest(data) != previewed_file:
            raise HTTPException(409, "This is not the file that was previewed. Preview it first.")

        rows = await _parse(register, db, org_id, data, file.filename)
        actor = _actor(membership, request)
        await db.execute(select(func.pg_advisory_xact_lock(_IMPORT_LOCK_CLASS, org_lock_key(org_id))))
        plan = await register.plan(db, actor, org_id, rows, lock=True)
        if plan_digest(register.key, org_id, plan) != previewed_plan:
            raise HTTPException(
                409, "The register has changed since this preview, so nothing was imported. Preview the file again."
            )
        try:
            await register.apply(db, actor, org_id, plan)
            await db.commit()
        except IntegrityError as exc:
            await db.rollback()
            raise HTTPException(
                409, "The register changed during the import, so nothing was imported. Preview the file again."
            ) from exc
        counts = totals(plan)
        logger.info("Imported %s for org %s: %s", register.key, org_id, counts)
        await register.after_commit(db, actor, org_id, plan)
        return RegisterImportResult(register_name=register.key, totals=counts)


def _actor(membership: OrgMembership, request: Request) -> Actor:
    return Actor(membership, detect_action_source(request), get_request_id(request))


async def _receive(file: UploadFile) -> bytes:
    # One byte past the limit is enough to know that it is too large.
    return await file.read(MAX_FILE_BYTES + 1)


async def _parse(register: Register, db: AsyncSession, org_id: UUID, data: bytes, filename: Optional[str]) -> list:
    # Checking the caller's role opened a transaction. Ending it gives the
    # connection back to the pool while the file is read.
    await db.rollback()
    turn = _TURNS.setdefault(org_id, asyncio.Lock())
    try:
        async with turn, _READING:
            return await asyncio.to_thread(read_rows, data, filename or "", register.columns)
    except RegisterFileError as exc:
        raise HTTPException(exc.status_code, str(exc)) from exc


for _register in REGISTERS.values():
    _add_routes(_register)
