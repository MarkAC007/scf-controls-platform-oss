#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Rebuild a generated document's ``merged_content`` from its stored layers (#1406).

Before #1406 a section edit whose body held a markdown heading line was written
into ``merged_content`` as text, and every later save rebuilt the document
around that text. The injected headings parsed as sections of their own that
no row owned, so the section's text was duplicated on each save and the
numbering after it drifted. The API now refuses such bodies and rebuilds from
the generated layer, but a document already corrupted stays corrupted until it
is rebuilt once: a plain section save cannot remove text no row owns.

This script performs that rebuild with the same code the API uses
(``api.documents._rebuild_merged`` over the ``DocumentVersion`` numbered
``generation_version``), shows what would change, and writes only with
``--apply``.

Usage (from the Docker host)::

    docker compose exec backend python scripts/repair_document_merged_content.py --document-id <uuid>
    docker compose exec backend python scripts/repair_document_merged_content.py --document-id <uuid> --diff
    docker compose exec backend python scripts/repair_document_merged_content.py --document-id <uuid> --demote-headings --apply
    docker compose exec backend python scripts/repair_document_merged_content.py --org-id <uuid> --all

Dry run is the default. ``--apply`` writes ``merged_content`` (and, with
``--demote-headings``, the affected sections' ``edited_content``) and one audit
row per document, committing per document.

**Heading lines inside a stored edit.** If an edit saved before the guard holds
a heading line itself, a rebuild keeps that text (it is the person's edit), so
the document still parses an extra section there. The script reports each such
line. ``--demote-headings`` turns those lines into bold text in that section's
edit (``### 5.1 Receipt`` becomes ``**5.1 Receipt**``), which is what the
editor's "Turn heading into bold" button does, so the repaired document is
clean.

Not touched: lifecycle status (a repair restores the intended text, it is not
an edit to be re-reviewed) and linked evidence snapshots. If the document is
linked as evidence, saving any section once in the editor afterwards writes a
fresh snapshot.

Exit status: 0 when every selected document is clean (or would be, in a dry
run); 1 when a document could not be rebuilt (no generated snapshot) or still
has heading lines in an edit.
"""
from __future__ import annotations

import argparse
import asyncio
import difflib
import json
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from uuid import UUID

# Runs from /app in the container or from backend/ on a checkout.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


@dataclass
class RepairPlan:
    """What a rebuild would do to one document. Pure: computed, not applied."""

    title: str
    before: str
    after: Optional[str]
    skipped: Optional[str] = None
    #: (section_id, line, text) for each heading line inside a stored edit.
    heading_lines: List[Tuple[str, int, str]] = field(default_factory=list)
    #: section_id -> demoted edited_content, when --demote-headings is set.
    demoted: Dict[str, str] = field(default_factory=dict)

    @property
    def changed(self) -> bool:
        return self.after is not None and self.after != self.before


def _headings(markdown: str) -> List[str]:
    from services.doc_gen.section_parser import (
        flatten_sections,
        parse_markdown_sections,
    )

    return [
        "#" * s.heading_level + " " + s.heading_text
        for s in flatten_sections(parse_markdown_sections(markdown or ""))
    ]


def plan_repair(document: Any, generated: Optional[str], demote: bool) -> RepairPlan:
    """Work out the rebuilt text for ``document`` without writing anything.

    ``document`` is a ``GeneratedDocument`` (or anything shaped like one) with
    its sections loaded; ``generated`` is its generated layer. With ``demote``
    the rebuild runs over the demoted edits, but the rows themselves are left
    alone here -- :func:`_apply` writes them.
    """
    from api.documents import _rebuild_merged
    from services.doc_gen.section_parser import (
        demote_heading_lines,
        flatten_sections,
        heading_lines_in_body,
        parse_markdown_sections,
    )

    plan = RepairPlan(title=document.title, before=document.merged_content or "", after=None)

    for section in sorted(document.sections, key=lambda s: s.ordinal or 0):
        if not (section.human_edited and section.edited_content):
            continue
        for found in heading_lines_in_body(section.edited_content):
            plan.heading_lines.append((section.section_id, found.line, found.text))
        if demote and heading_lines_in_body(section.edited_content):
            plan.demoted[section.section_id] = demote_heading_lines(section.edited_content)

    if not generated:
        plan.skipped = (
            f"no readable generated snapshot for version {document.generation_version}"
        )
        return plan
    generated_ids = {
        s.section_id for s in flatten_sections(parse_markdown_sections(generated))
    }
    if not any(s.section_id in generated_ids for s in document.sections):
        plan.skipped = "the generated snapshot shares no section with the stored rows"
        return plan

    originals = {}
    try:
        for section in document.sections:
            if section.section_id in plan.demoted:
                originals[section.section_id] = section.edited_content
                section.edited_content = plan.demoted[section.section_id]
        plan.after = _rebuild_merged(document, generated=generated)
    finally:
        for section in document.sections:
            if section.section_id in originals:
                section.edited_content = originals[section.section_id]
    return plan


def summarise(plan: RepairPlan, rows: int, show_diff: bool) -> List[str]:
    out = [f"Document: {plan.title}"]
    if plan.heading_lines:
        out.append("  Heading lines inside stored edits:")
        for section_id, line, text in plan.heading_lines:
            action = "demote to bold" if section_id in plan.demoted else "left as is"
            out.append(f"    {section_id} line {line}: {text!r} ({action})")
    if plan.skipped:
        out.append(f"  SKIPPED: {plan.skipped}")
        return out
    if not plan.changed:
        out.append("  Already clean: the rebuild gives the stored text byte for byte.")
        return out

    before_lines = plan.before.splitlines()
    after_lines = (plan.after or "").splitlines()
    diff = list(difflib.unified_diff(
        before_lines, after_lines, "merged_content (stored)", "merged_content (rebuilt)",
        lineterm="",
    ))
    added = sum(1 for d in diff if d.startswith("+") and not d.startswith("+++"))
    removed = sum(1 for d in diff if d.startswith("-") and not d.startswith("---"))
    before_h, after_h = Counter(_headings(plan.before)), Counter(_headings(plan.after or ""))
    out.append(
        f"  Lines: {len(before_lines)} -> {len(after_lines)} "
        f"(+{added} / -{removed})"
    )
    out.append(
        f"  Parsed headings: {sum(before_h.values())} -> {sum(after_h.values())} "
        f"(section rows: {rows})"
    )
    gone = {h: before_h[h] - after_h.get(h, 0) for h in before_h if before_h[h] > after_h.get(h, 0)}
    if gone:
        out.append("  Headings removed (duplicates or headings no row owns):")
        for heading, count in gone.items():
            out.append(f"    {heading!r}: {before_h[heading]} -> {after_h.get(heading, 0)}")
    if show_diff:
        out.extend("  " + line for line in diff)
    return out


async def _apply(db: Any, document: Any, plan: RepairPlan) -> None:
    from services.audit_service import create_audit_entry
    from services.doc_gen.fingerprint import sha256

    now = datetime.now(timezone.utc).replace(tzinfo=None)
    for section in document.sections:
        if section.section_id in plan.demoted:
            section.edited_content = plan.demoted[section.section_id]
            section.content_hash = sha256(section.edited_content.strip())
    document.merged_content = plan.after
    document.updated_at = now
    await create_audit_entry(
        db,
        organization_id=document.organization_id,
        entity_type="generated_document",
        entity_id=document.id,
        action="update",
        changed_by_user_id=None,
        field_name="merged_content:repair-1406",
        old_value=json.dumps({"lines": len(plan.before.splitlines())}),
        new_value=json.dumps({
            "lines": len((plan.after or "").splitlines()),
            "demoted_sections": sorted(plan.demoted),
        }),
        action_source="system",
    )
    await db.commit()


async def _documents(db: Any, args: argparse.Namespace) -> Sequence[Any]:
    from sqlalchemy import select
    from sqlalchemy.orm import selectinload

    from models import GeneratedDocument

    stmt = select(GeneratedDocument).options(selectinload(GeneratedDocument.sections))
    if args.document_id:
        stmt = stmt.where(GeneratedDocument.id == args.document_id)
    else:
        stmt = stmt.where(GeneratedDocument.organization_id == args.org_id)
    return (await db.execute(stmt.order_by(GeneratedDocument.title))).scalars().all()


async def run(args: argparse.Namespace) -> int:
    import catalog_models  # noqa: F401 -- registers the mappers models.py relates to
    from api.documents import generated_layer_markdown
    from database import AsyncSessionLocal

    status = 0
    async with AsyncSessionLocal() as db:
        documents = await _documents(db, args)
        if not documents:
            print("No matching documents.")
            return 1
        for document in documents:
            generated = await generated_layer_markdown(db, document)
            plan = plan_repair(document, generated, args.demote_headings)
            print("\n".join(summarise(plan, len(document.sections), args.diff)))
            if plan.skipped or (plan.heading_lines and not args.demote_headings):
                status = 1
            if args.apply and (plan.changed or plan.demoted) and not plan.skipped:
                await _apply(db, document, plan)
                print("  APPLIED.")
            elif plan.changed or plan.demoted:
                print("  Dry run: nothing written (pass --apply to write).")
            print()
    return status


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--document-id", type=UUID, help="One document.")
    target.add_argument("--org-id", type=UUID, help="Every document of one organisation (needs --all).")
    parser.add_argument("--all", action="store_true", help="Confirms --org-id means every document.")
    parser.add_argument("--apply", action="store_true", help="Write the rebuild (default: dry run).")
    parser.add_argument(
        "--demote-headings", action="store_true",
        help="Turn heading lines inside stored edits into bold text.",
    )
    parser.add_argument("--diff", action="store_true", help="Print the full unified diff.")
    args = parser.parse_args(argv)
    if args.org_id and not args.all:
        parser.error("--org-id needs --all")
    return args


if __name__ == "__main__":
    sys.exit(asyncio.run(run(parse_args())))
