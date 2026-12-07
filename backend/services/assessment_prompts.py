# SPDX-License-Identifier: AGPL-3.0-only
"""
Assessment Prompt Templates for Evidence AI Assessment.

Builds versioned prompts for evaluating evidence content against
control requirements. Includes control context assembly and
SHA-256 hashing for audit trail reproducibility.
"""
import hashlib
import json
import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from catalog_models import (
    SCFCatalogAssessmentObjective,
    SCFCatalogEvidence,
    SCFCatalogControl,
)
from models import ScopedControl

logger = logging.getLogger(__name__)

# Prompt template version — increment when changing prompt structure.
# 2.0.0 is the AO-grounded rewrite (#881): the model now answers per SCF
# assessment objective rather than producing one opinion about the file, and
# extracts the evidence's own effective date. Major bump because the output
# contract changed shape — a 1.x verdict cannot be read as a 2.x one, and the
# version is how a reader tells them apart.
PROMPT_VERSION = "2.0.0"

# The windowed (portfolio) prompt has its own version line. Until this constant
# existed the window prompt was stamped with PROMPT_VERSION, so a window row
# reading "2.0.0" is a v1-shaped window verdict written in the per-file 2.0.0
# era. Starting the window line at 2.1.0 keeps that history unambiguous: no
# window row stamped 2.1.0 or later was produced without assessment objectives.
WINDOW_PROMPT_VERSION = "2.1.0"

# Shape of the verdict a window row carries. 1 = the original portfolio verdict
# (status + findings only); 2 = per-objective ao_findings with file attribution,
# per-file effective dates and a derived status. Pre-existing rows are backfilled
# to 1 by the migration; the service writes the current value on every verdict.
WINDOW_SCHEMA_VERSION = 2

# SCF Assessment Rigor (AR), as carried on each assessment objective in the
# catalog (`SCFCatalogAssessmentObjective.assessment_rigor`, values 1-3). The
# descriptors follow the SCF Conformity Assessment Program's assessment types;
# the level is rendered as context for the model (#881 D2 allows catalog rigor
# as prompt context) and never as a user-facing knob.
ASSESSMENT_RIGOR_SCALE = {
    1: ("basic", "examination of documentation is normally enough to show the objective is met"),
    2: ("focused", "examination plus corroboration, such as records or interviews, is expected"),
    3: ("comprehensive", "examination, corroboration and evidence that the control operates as described are expected"),
}

# How many assessment objectives may enter one prompt. Mapped controls can
# carry a long tail of AOs, and past roughly this many the objective list
# crowds out the evidence itself — the model reads less of the document to
# answer more questions about it, which is the wrong trade. Objectives are
# taken in ao_id order so the cut is deterministic and the context hash stays
# stable; the caller discloses the cap in the findings.
MAX_ASSESSMENT_OBJECTIVES = 60

# The advisory vocabulary. These four words are the product contract: they are
# deliberately NOT the CAP assessor's terms (satisfied / other-than-satisfied),
# because this platform advises a preparer and must never look like it has
# rendered an assessor's determination.
AO_DESIGNATIONS = (
    "appears_satisfied",
    "gap_identified",
    "not_applicable",
    "cannot_assess",
)

# Output schema for structured AI response
ASSESSMENT_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "relevance_score": {
            "type": "number",
            "description": "0-100 score indicating how relevant this evidence is to the mapped controls",
        },
        "status": {
            "type": "string",
            "enum": ["sufficient", "partial", "insufficient"],
            "description": (
                "Your overall impression of sufficiency. Advisory only — the "
                "file's recorded status is derived by the server from your "
                "per-objective designations."
            ),
        },
        "summary": {
            "type": "string",
            "description": "2-3 sentence summary of the assessment",
        },
        "evidence_effective_date": {
            "type": ["string", "null"],
            "description": (
                "YYYY-MM-DD date this evidence CONTENT is effective (approval "
                "date, report period end, screenshot capture date). null when "
                "the document does not state one — never infer or guess."
            ),
        },
        "effective_date_source": {
            "type": ["string", "null"],
            "description": (
                "Where in the document the date came from, quoted or described "
                "(e.g. 'Approved: 14 March 2026 on page 1'). null when the date is null."
            ),
        },
        "ao_findings": {
            "type": "array",
            "description": (
                "Exactly one entry per assessment objective listed in the "
                "prompt, and no entries for anything else."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "ao_id": {
                        "type": "string",
                        "description": "Must be one of the AO ids listed in the prompt, copied exactly",
                    },
                    "suggested_designation": {
                        "type": "string",
                        "enum": list(AO_DESIGNATIONS),
                    },
                    "rationale": {
                        "type": "string",
                        "description": "Why, citing what the evidence does or does not show",
                    },
                    "suggestion": {
                        "type": "string",
                        "description": "Concrete next step to close the gap; empty string when there is nothing to add",
                    },
                },
                "required": ["ao_id", "suggested_designation", "rationale", "suggestion"],
            },
        },
        "findings": {
            "type": "array",
            "description": "File-level observations that are not about a single objective",
            "items": {
                "type": "object",
                "properties": {
                    "category": {
                        "type": "string",
                        "enum": ["relevance", "completeness", "quality", "error"],
                    },
                    "level": {
                        "type": "string",
                        "enum": ["sufficient", "partial", "insufficient", "info"],
                    },
                    "message": {"type": "string"},
                    "control_id": {"type": "string"},
                    "suggestion": {"type": "string"},
                },
                "required": ["category", "level", "message"],
            },
        },
    },
    "required": [
        "relevance_score", "status", "summary",
        "evidence_effective_date", "ao_findings", "findings",
    ],
}


def _control_entry(ctrl) -> Dict[str, str]:
    """Serialize one catalog control for the prompt context.

    Deprecation keys are added ONLY for deprecated controls (plan §4.4
    consumer 11) so context hashes for active controls are byte-identical to
    the pre-upgrade shape — no spurious cache invalidation or re-assessment.
    """
    entry = {
        "scf_id": ctrl.scf_id,
        "control_name": ctrl.control_name,
        "control_description": ctrl.control_description or "",
    }
    if getattr(ctrl, "status", None) == "deprecated":
        entry["catalog_status"] = "deprecated"
        entry["retired_in_version"] = ctrl.retired_in_version or ""
        entry["superseded_by"] = ctrl.superseded_by or ""
    return entry


def _control_requirements_block(controls: List[Dict[str, str]]) -> str:
    """Render the mapped-control requirements lines for a prompt.

    Deprecated controls still resolve — historical evidence is assessed
    against the scope it was collected under — but the LLM context carries an
    explicit deprecation note line (plan §4.4 consumer 11).
    """
    if not controls:
        return "No specific control mappings defined for this evidence item."
    lines: List[str] = []
    for ctrl in controls:
        lines.append(
            f"- **{ctrl['scf_id']}** ({ctrl['control_name']}): {ctrl['control_description']}"
        )
        if ctrl.get("catalog_status") == "deprecated":
            note = f"  - NOTE: control {ctrl['scf_id']} is deprecated in the SCF catalog"
            if ctrl.get("retired_in_version"):
                note += f" (retired in {ctrl['retired_in_version']})"
            if ctrl.get("superseded_by"):
                note += f"; superseded by {ctrl['superseded_by']}"
            note += ". Assess the evidence against it as historical scope."
            lines.append(note)
    return "\n".join(lines)


@dataclass
class ControlContext:
    """Assembled control context for an evidence item."""
    evidence_id: str
    artifact_title: str
    artifact_description: str
    area_of_focus: str
    controls: List[Dict[str, str]]  # [{scf_id, control_name, control_description}]
    context_hash: str  # SHA-256 of the assembled context
    framework_version: str
    # SCF assessment objectives for the mapped controls, ao_id-ordered.
    # [{ao_id, scf_id, objective_text, expected_results}]. Defaulted so the
    # eval harness and other direct constructions keep working unchanged.
    objectives: List[Dict[str, str]] = field(default_factory=list)
    # True when the mapped controls carry more objectives than one prompt can
    # usefully hold and the list was cut at MAX_ASSESSMENT_OBJECTIVES. The
    # caller discloses this; silently assessing against a subset would present
    # partial coverage as complete.
    objectives_capped: bool = False
    # SCF Assessment Rigor per ao_id, for the objectives above that carry one.
    # Deliberately NOT part of context_data / the context hash: rendering rigor
    # is a prompt-side choice for the window path, and folding it into the hash
    # would invalidate every cached per-file verdict for a value the per-file
    # prompt does not even render.
    objective_rigor: Dict[str, int] = field(default_factory=dict)
    # True when the controls above were chosen by the organisation's scope
    # rather than taken from the catalogue's global mapping. With scope
    # applied, an empty `controls` means no in-scope control asks for this
    # evidence, and the caller records that instead of assessing.
    scope_applied: bool = False


# In-scope controls with these implementation statuses are not assessed
# against. A deferred or not-applicable control is in scope on paper but makes
# no claim the evidence has to support, so it must not shape the verdict.
NOT_ASSESSED_STATUSES = ("deferred", "not_applicable")

NO_CONTROLS_IN_SCOPE_REASON = (
    "No in-scope control asks for this evidence (controls that are deferred or "
    "not applicable are not assessed against), so there was nothing to assess it against."
)


def _assessed_controls_query(organization_id: UUID, evidence_id: str):
    """The controls an organisation's evidence is assessed against.

    Membership follows the platform's one definition of a requiring control
    (services/scoping_service.in_scope_evidence_requests): a selected scoped
    control whose catalogue row lists the evidence in `evidence_requests`.
    On top of that, deferred and not-applicable controls are left out, and so
    are controls the current catalogue has retired (status 'deprecated'). The
    catalogue's global `control_mappings` for the evidence is never used: it
    names controls whatever the organisation's scope, which let out-of-scope
    controls into the assessment.
    """
    org_uuid = organization_id if isinstance(organization_id, UUID) else UUID(str(organization_id))
    return (
        select(ScopedControl.scf_id)
        .join(SCFCatalogControl, SCFCatalogControl.scf_id == ScopedControl.scf_id)
        .where(
            ScopedControl.organization_id == org_uuid,
            ScopedControl.selected.is_(True),
            # Retired catalogue rows keep the links of the release they came
            # from; only controls active in the current catalogue count.
            SCFCatalogControl.status == "active",
            or_(
                ScopedControl.implementation_status.is_(None),
                ScopedControl.implementation_status.notin_(NOT_ASSESSED_STATUSES),
            ),
            SCFCatalogControl.evidence_requests.contains([evidence_id]),
        )
        .order_by(ScopedControl.scf_id)
    )


def _objective_rigor_map(ao_rows) -> Dict[str, int]:
    """ao_id -> assessment_rigor for the objectives that publish one."""
    out: Dict[str, int] = {}
    for ao in ao_rows:
        rigor = getattr(ao, "assessment_rigor", None)
        if isinstance(rigor, int) and rigor in ASSESSMENT_RIGOR_SCALE:
            out[ao.ao_id] = rigor
    return out


def _objective_entry(ao) -> Dict[str, str]:
    """Serialize one catalog assessment objective for the prompt context."""
    return {
        "ao_id": ao.ao_id,
        "scf_id": ao.scf_id,
        "objective_text": ao.objective_text or "",
        "expected_results": ao.expected_results or "",
    }


def _objectives_query(control_ids: List[str]):
    """Select active assessment objectives for the mapped controls.

    Ordered by ao_id so the assembled context is byte-stable across runs: the
    objectives enter context_data, so any non-determinism here would change
    the context hash and re-assess every file for no reason.
    """
    return (
        select(SCFCatalogAssessmentObjective)
        .where(
            SCFCatalogAssessmentObjective.scf_id.in_(control_ids),
            SCFCatalogAssessmentObjective.status == "active",
        )
        .order_by(SCFCatalogAssessmentObjective.ao_id)
    )


def _cap_objectives(objectives: List[Dict[str, str]]) -> tuple[List[Dict[str, str]], bool]:
    """Trim the objective list to what one prompt can carry."""
    if len(objectives) <= MAX_ASSESSMENT_OBJECTIVES:
        return objectives, False
    return objectives[:MAX_ASSESSMENT_OBJECTIVES], True


def _context_hash(
    evidence_id: str,
    catalog_entry,
    controls: List[Dict[str, str]],
    objectives: List[Dict[str, str]],
) -> str:
    """SHA-256 over everything that can change the answer.

    Objectives are part of the hash, which is what makes the assessment cache
    self-invalidating: a catalog upgrade that adds, retires or rewords an AO
    moves the hash, and the next run re-assesses instead of serving a verdict
    reached against objectives that no longer exist.
    """
    context_data = {
        "evidence_id": evidence_id,
        "artifact_title": catalog_entry.artifact_title,
        "artifact_description": catalog_entry.artifact_description or "",
        "area_of_focus": catalog_entry.area_of_focus,
        "controls": controls,
        "objectives": objectives,
        "catalog_version": catalog_entry.catalog_version or "",
        "prompt_version": PROMPT_VERSION,
    }
    context_json = json.dumps(context_data, sort_keys=True, default=str)
    return hashlib.sha256(context_json.encode()).hexdigest()


async def assemble_control_context(
    db: AsyncSession,
    evidence_id: str,
    organization_id: Optional[UUID] = None,
) -> Optional[ControlContext]:
    """Assemble the control context for an evidence item.

    Looks up the evidence catalog entry and resolves mapped control
    descriptions. Returns None if the evidence ID is not in the catalog.

    With ``organization_id`` the controls are the organisation's assessed
    in-scope controls (see _assessed_controls_query); without it, the
    catalogue's global mapping, which only scope-free callers such as the
    eval harness should use.
    """
    # Look up catalog entry
    result = await db.execute(
        select(SCFCatalogEvidence).where(
            SCFCatalogEvidence.evidence_id == evidence_id
        )
    )
    catalog_entry = result.scalar_one_or_none()

    if not catalog_entry:
        return None

    # Resolve the controls to assess against
    if organization_id is not None:
        scoped = await db.execute(_assessed_controls_query(organization_id, evidence_id))
        control_ids = [row[0] for row in scoped.all()]
    else:
        control_ids = catalog_entry.control_mappings or []
    controls = []
    objectives: List[Dict[str, str]] = []
    rigor: Dict[str, int] = {}

    if control_ids:
        ctrl_result = await db.execute(
            select(SCFCatalogControl).where(
                SCFCatalogControl.scf_id.in_(control_ids)
            )
        )
        for ctrl in ctrl_result.scalars().all():
            controls.append(_control_entry(ctrl))

        ao_result = await db.execute(_objectives_query(control_ids))
        ao_rows = ao_result.scalars().all()
        objectives = [_objective_entry(ao) for ao in ao_rows]
        rigor = _objective_rigor_map(ao_rows)

    objectives, capped = _cap_objectives(objectives)

    return ControlContext(
        evidence_id=evidence_id,
        artifact_title=catalog_entry.artifact_title,
        artifact_description=catalog_entry.artifact_description or "",
        area_of_focus=catalog_entry.area_of_focus,
        controls=controls,
        context_hash=_context_hash(evidence_id, catalog_entry, controls, objectives),
        framework_version=catalog_entry.catalog_version or "unknown",
        objectives=objectives,
        objectives_capped=capped,
        objective_rigor=rigor,
        scope_applied=organization_id is not None,
    )


def assemble_control_context_sync(
    session,
    evidence_id: str,
    organization_id: Optional[UUID] = None,
) -> Optional[ControlContext]:
    """Sync variant of assemble_control_context for Celery tasks.

    Same logic as the async version but uses a sync SQLAlchemy session (psycopg2).
    """
    result = session.execute(
        select(SCFCatalogEvidence).where(
            SCFCatalogEvidence.evidence_id == evidence_id
        )
    )
    catalog_entry = result.scalar_one_or_none()

    if not catalog_entry:
        return None

    if organization_id is not None:
        control_ids = [
            row[0] for row in
            session.execute(_assessed_controls_query(organization_id, evidence_id)).all()
        ]
    else:
        control_ids = catalog_entry.control_mappings or []
    controls = []
    objectives: List[Dict[str, str]] = []
    rigor: Dict[str, int] = {}

    if control_ids:
        ctrl_result = session.execute(
            select(SCFCatalogControl).where(
                SCFCatalogControl.scf_id.in_(control_ids)
            )
        )
        for ctrl in ctrl_result.scalars().all():
            controls.append(_control_entry(ctrl))

        ao_result = session.execute(_objectives_query(control_ids))
        ao_rows = ao_result.scalars().all()
        objectives = [_objective_entry(ao) for ao in ao_rows]
        rigor = _objective_rigor_map(ao_rows)

    objectives, capped = _cap_objectives(objectives)

    return ControlContext(
        evidence_id=evidence_id,
        artifact_title=catalog_entry.artifact_title,
        artifact_description=catalog_entry.artifact_description or "",
        area_of_focus=catalog_entry.area_of_focus,
        controls=controls,
        context_hash=_context_hash(evidence_id, catalog_entry, controls, objectives),
        framework_version=catalog_entry.catalog_version or "unknown",
        objectives=objectives,
        objectives_capped=capped,
        objective_rigor=rigor,
        scope_applied=organization_id is not None,
    )


def _truncation_notice(truncated: bool, note: Optional[str] = None) -> str:
    """Factual disclosure appended to the evidence block when text was cut.

    ``note`` says what was left out when it was not the tail of the text:
    later pages of a scan, or files in an archive.
    """
    if not truncated:
        return ""
    if note:
        return (
            f"\n**Note:** {note} Judge what you can see, and do not treat the "
            "absence of the rest as a gap in the evidence."
        )
    return (
        "\n**Note:** the content above is only the beginning of this document; "
        "it was truncated to fit the assessment budget. Judge what you can see, "
        "and do not treat the absence of later material as a gap in the evidence."
    )


def _extract_notice(extract_label: Optional[str]) -> str:
    """Tell the model it holds one extract of a longer document."""
    if not extract_label:
        return ""
    return (
        "\n**Note:** this document is longer than one assessment call carries, so it is "
        f"assessed in extracts and the answers are combined afterwards. This message holds "
        f"{extract_label}. Answer every objective from what THIS extract shows. Where this "
        "extract does not speak to an objective, use `cannot_assess` and say so: another "
        "extract may, and the combination step reads every extract. A section that starts "
        "or stops part-way is where the extract was cut, not a defect of the evidence."
    )


def _picture_notice(picture_count: int, visual_only: bool) -> str:
    """Tell the model that pictures are attached and what they are.

    Without this a picture file reaches the model as a one-line description
    in the evidence block plus an unexplained image, and the model is left to
    guess which of the two it is being asked about.
    """
    if picture_count <= 0:
        return ""
    many = picture_count != 1
    attached = f"{picture_count} pictures are" if many else "1 picture is"
    if visual_only:
        return (
            f"\n**Note:** this evidence is a picture file. {attached} attached to this "
            f"message, in order. {'They are' if many else 'It is'} the evidence: read "
            f"{'them' if many else 'it'} directly (a screenshot, a scan or a photograph) "
            "and cite what is visible. The text block above only describes the file."
        )
    return (
        f"\n**Note:** {attached} attached to this message, in order, alongside the "
        "text above. They are part of the evidence: read them directly and cite what "
        "is visible in them."
    )


def _assessment_objectives_block(
    objectives: List[Dict[str, str]],
    capped: bool,
    rigor: Optional[Dict[str, int]] = None,
) -> str:
    """Render the assessment objectives the model must answer, grouped by control.

    Objectives arrive in ao_id order, so grouping preserves that order within
    each control and the block is byte-stable for a given catalog.

    ``rigor`` (ao_id -> SCF Assessment Rigor 1-3) is rendered beside the
    objective when supplied. The per-file prompt does not pass it; the window
    prompt does, with the scale explained once in its own section.
    """
    if not objectives:
        return (
            "No assessment objectives are published for the mapped controls. "
            "Return an empty `ao_findings` array and judge the file at the "
            "control level in `findings` instead."
        )

    grouped: Dict[str, List[Dict[str, str]]] = {}
    for obj in objectives:
        grouped.setdefault(obj["scf_id"], []).append(obj)

    lines: List[str] = []
    for scf_id, group in grouped.items():
        lines.append(f"### {scf_id}")
        for obj in group:
            level = (rigor or {}).get(obj["ao_id"])
            tag = f" _(AR {level})_" if level is not None else ""
            lines.append(f"- **{obj['ao_id']}**{tag}: {obj['objective_text']}")
            if obj.get("expected_results"):
                lines.append(f"  - Expected results: {obj['expected_results']}")
    if capped:
        lines.append("")
        lines.append(
            f"_Only the first {MAX_ASSESSMENT_OBJECTIVES} objectives (by AO id) are "
            "listed. Answer these and do not speculate about the rest._"
        )
    return "\n".join(lines)


def build_assessment_prompt(
    control_context: ControlContext,
    extracted_text: str,
    filename: str,
    content_type: str,
    assessment_date: str = "",
    truncated: bool = False,
    picture_count: int = 0,
    visual_only: bool = False,
    truncation_note: Optional[str] = None,
    extract_label: Optional[str] = None,
) -> tuple[str, str]:
    """Build the full assessment prompt.

    Returns (system_prompt, user_prompt) tuple.
    Also returns the prompt hash for audit trail.

    ``picture_count`` is how many pictures the caller will attach to the user
    message. For a file with none, the prompt is byte for byte what it was
    before pictures were supported, so stored prompt hashes still match.

    ``truncated`` discloses to the model that it is seeing only the head of
    the document. Without it the model reads a cut-off policy as an incomplete
    policy and marks the evidence down for gaps that exist in our extraction
    budget, not in the customer's evidence.

    ``extract_label`` is set when the file is longer than one model call and
    this prompt carries one extract of it (``Extract.describe()``). The model
    is told so, and told the extracts are combined afterwards. Unset, the
    prompt is byte for byte what it was.
    """
    # Format control requirements (deprecated controls get a note line)
    controls_text = _control_requirements_block(control_context.controls)
    objectives_text = _assessment_objectives_block(
        control_context.objectives, control_context.objectives_capped,
    )
    ao_ids = [obj["ao_id"] for obj in control_context.objectives]

    date_line = f"\n\nToday's date is {assessment_date}. Evaluate all date references relative to this date." if assessment_date else ""

    system_prompt = f"""You are a GRC (Governance, Risk, Compliance) evidence assessor for the Secure Controls Framework (SCF).{date_line}

You evaluate uploaded evidence against the SCF **assessment objectives** of the controls it is mapped to. An assessment objective is a single, testable statement; you answer each one separately, from what the document actually shows.

For every objective you return one of exactly four designations:

- `appears_satisfied` — the evidence shows this objective being met. Say what shows it.
- `gap_identified` — the evidence is on topic but does not show this objective being met, or shows it only partly.
- `not_applicable` — this objective cannot apply to this organisation or this artifact type. Use sparingly and justify it.
- `cannot_assess` — this artifact is not the kind of evidence that could demonstrate this objective, or the document does not contain enough to judge. This is not a criticism of the evidence.

`gap_identified` and `cannot_assess` are different answers. A gap means "I looked and it is not here"; cannot_assess means "this document was never going to tell me". Do not use one for the other.

You are ADVISORY. You are not an assessor and you do not issue determinations — a human reviewer confirms or overrides everything you say. Never use assessor vocabulary such as "satisfied", "other than satisfied", "finding", "nonconformity", "pass" or "fail". Use only the four designations above.

Be specific. A rationale that could have been written without reading the document is worthless.

Respond with valid JSON matching the required schema. No prose outside the JSON."""

    user_prompt = f"""Assess the following evidence file against the assessment objectives of its mapped controls.

## Evidence Item
- **Evidence ID:** {control_context.evidence_id}
- **Artifact Title:** {control_context.artifact_title}
- **Description:** {control_context.artifact_description}
- **Area of Focus:** {control_context.area_of_focus}
- **File:** {filename} ({content_type})
- **Assessment Date:** {assessment_date or "Not specified"}

## Mapped Control Requirements
{controls_text}

## Assessment Objectives
{objectives_text}

## Evidence Content
```
{extracted_text}
```
{_truncation_notice(truncated, truncation_note)}{_picture_notice(picture_count, visual_only)}{_extract_notice(extract_label)}

## Assessment Instructions
1. Answer EVERY assessment objective listed above — exactly one `ao_findings` entry per AO id, using the id verbatim. Do not invent, merge, split or omit ids, and do not answer an objective that is not listed. There are {len(ao_ids)} to answer.
2. Give each objective a `suggested_designation` from: {", ".join(f"`{d}`" for d in AO_DESIGNATIONS)}. Cite what the evidence does or does not show in `rationale`. Put a concrete next step in `suggestion`, or an empty string when there is nothing useful to add.
3. Extract `evidence_effective_date`: the date this CONTENT is effective — the approval or issue date of a policy, the period end of a report, the capture date of a screenshot or export. It is not the upload date, and it is not today. If the document does not state a date you can rely on, return null. Do not estimate, infer from context, or guess: a wrong date in a compliance record is worse than an absent one. When you do return one, say where it came from in `effective_date_source`.
4. Evidence supporting an assessment is normally expected to be no more than 12 months old at the time of assessment. If the effective date you found is older than that, add a `quality` finding saying so and recommending refreshed evidence — but do NOT downgrade the objective designations for age alone. Age is a currency problem for the reviewer to weigh, not an absence of the control.
5. Score `relevance_score` 0-100: how well this content addresses the mapped controls overall.
6. Set `status` to your overall impression. It is advisory — the recorded status is derived by the server from your per-objective designations — so spend your effort on the objectives, not on this field.
7. Use `findings` for observations about the file as a whole (blank or placeholder content, wrong document, illegible scan, missing signatures, currency). Keep objective-specific reasoning in `ao_findings`.

Respond with JSON only, matching this schema:
{json.dumps(ASSESSMENT_OUTPUT_SCHEMA, indent=2)}"""

    return system_prompt, user_prompt


def hash_prompt(system_prompt: str, user_prompt: str) -> str:
    """SHA-256 hash of the full prompt for audit trail."""
    combined = f"{system_prompt}\n---\n{user_prompt}"
    return hashlib.sha256(combined.encode()).hexdigest()


# ---------------------------------------------------------------------------
# Windowed assessment (portfolio over a time window)
#
# v2 (window parity with #881): the portfolio is answered per SCF assessment
# objective, every objective answer names the files it relied on, each file's
# own effective date is extracted, and truncation / deduplication / omission
# are disclosed to the model rather than hidden from it.
# ---------------------------------------------------------------------------

WINDOW_ASSESSMENT_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "relevance_score": {
            "type": "number",
            "description": "0-100 score of how well the PORTFOLIO of files in this window addresses the mapped controls",
        },
        "status": {
            "type": "string",
            "enum": ["sufficient", "partial", "insufficient"],
            "description": "Your overall impression of the portfolio. Advisory: the recorded status is derived server-side from the per-objective designations (or pre-computed as insufficient_sample).",
        },
        "summary": {
            "type": "string",
            "description": "2-3 sentence summary of the portfolio assessment, naming any missing expected artifact types or absent sources",
        },
        "ao_findings": {
            "type": "array",
            "description": "Exactly one entry per assessment objective listed in the prompt, using the AO id verbatim",
            "items": {
                "type": "object",
                "properties": {
                    "ao_id": {"type": "string"},
                    "suggested_designation": {
                        "type": "string",
                        "enum": list(AO_DESIGNATIONS),
                    },
                    "rationale": {
                        "type": "string",
                        "description": "What in the named files shows, or fails to show, this objective",
                    },
                    "suggestion": {
                        "type": "string",
                        "description": "A concrete next step, or an empty string",
                    },
                    "evidence_file_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Ids of the files this answer rests on, drawn only from the ids listed in the prompt. Empty when no file speaks to the objective.",
                    },
                },
                "required": ["ao_id", "suggested_designation", "rationale", "evidence_file_ids"],
            },
        },
        "file_effective_dates": {
            "type": "array",
            "description": "One entry per file whose content states a date it is effective; omit files that state none",
            "items": {
                "type": "object",
                "properties": {
                    "file_id": {"type": "string"},
                    "evidence_effective_date": {
                        "type": ["string", "null"],
                        "description": "YYYY-MM-DD from the document itself, or null",
                    },
                    "effective_date_source": {
                        "type": "string",
                        "description": "Where in the document the date came from",
                    },
                },
                "required": ["file_id", "evidence_effective_date"],
            },
        },
        "findings": {
            "type": "array",
            "description": "Portfolio-level observations. Keep objective-specific reasoning in ao_findings.",
            "items": {
                "type": "object",
                "properties": {
                    "category": {
                        "type": "string",
                        "enum": ["relevance", "completeness", "quality", "coverage", "error"],
                    },
                    "level": {
                        "type": "string",
                        "enum": ["sufficient", "partial", "insufficient", "info"],
                    },
                    "message": {"type": "string"},
                    "control_id": {"type": "string"},
                    "artifact_type": {
                        "type": "string",
                        "description": "If the finding is about a missing or insufficient artifact type, name it here",
                    },
                    "suggestion": {"type": "string"},
                },
                "required": ["category", "level", "message"],
            },
        },
    },
    "required": ["relevance_score", "status", "summary", "ao_findings", "file_effective_dates", "findings"],
}


def _rigor_scale_block() -> str:
    """Explain the SCF Assessment Rigor levels the objectives are tagged with."""
    lines = [
        "Objectives tagged `(AR n)` carry the SCF's Assessment Rigor level for that objective:",
    ]
    for level, (name, meaning) in ASSESSMENT_RIGOR_SCALE.items():
        lines.append(f"- **AR {level} — {name}:** {meaning}.")
    lines.append(
        "Higher rigor means an objective needs more direct evidence before "
        "`appears_satisfied` is warranted. It never changes which four "
        "designations you may use, and an untagged objective is treated as AR 1."
    )
    return "\n".join(lines)


def _collection_block(collection: Optional[Dict[str, Optional[str]]]) -> str:
    """Render how the organisation says this evidence is collected.

    Comes from EvidenceTracking.method_of_collection / collecting_system —
    a human description of the collection process, shown so the model can
    judge whether what arrived matches how it was supposed to arrive.
    """
    method = ((collection or {}).get("method_of_collection") or "").strip()
    system = ((collection or {}).get("collecting_system") or "").strip()
    if not method and not system:
        return "- Not recorded for this evidence item."
    lines = []
    if method:
        lines.append(f"- **Method of collection:** {method}")
    if system:
        lines.append(f"- **Collecting system:** {system}")
    return "\n".join(lines)


def _window_file_block(index: int, f: dict) -> str:
    """One file's header, provenance lines, content and truncation notice."""
    file_id = f.get("file_id", "")
    lines = [
        f"### File {index} — id={file_id}",
        f"- **Filename:** {f.get('filename', '')} ({f.get('content_type', '')})",
        f"- **Source:** {f.get('source', 'unknown')}",
        f"- **Uploaded at:** {f.get('uploaded_at', '')}",
    ]
    start = f.get("effective_period_start")
    end = f.get("effective_period_end")
    if start or end:
        lines.append(
            f"- **Preparer-asserted effective period:** {start or 'unspecified'} → {end or 'unspecified'} "
            "(a human assertion supplied as context; it is not a date extracted from the document)"
        )
    rule = f.get("membership_rule")
    if rule == "asserted_period":
        lines.append("- **In this window because:** its asserted effective period overlaps the window")
    elif rule == "uploaded_at":
        lines.append("- **In this window because:** it was uploaded inside the window")
    represents = [r for r in (f.get("represents") or []) if r and r != file_id]
    if represents:
        lines.append(
            f"- **Identical content was also uploaded as:** {', '.join(represents)} "
            f"({len(represents)} more file(s); cite this file's id for all of them)"
        )
    if f.get("part"):
        lines.append(
            f"- **Part shown here:** {f['part']}. The rest of this file is assessed in "
            "another batch; a section that starts or stops part-way is where it was cut."
        )
    text_body = (f.get("text") or "").strip()
    lines.append("```")
    lines.append(text_body if text_body else "(no extractable text)")
    lines.append("```")
    if f.get("truncated"):
        lines.append(
            f"**Note:** file {file_id} is shown only in part; its content was cut to fit the "
            "assessment budget. Judge what you can see and do not treat the absence of later "
            "material as a gap."
        )
    return "\n".join(lines)


def _batch_notice(batch_label: Optional[str]) -> str:
    if not batch_label:
        return ""
    return (
        "## This Batch\n"
        "The files in this window are longer than one assessment call carries, so they "
        f"are assessed in batches and the answers are combined afterwards. This message "
        f"holds {batch_label}. Answer every objective from the files shown HERE. Where "
        "nothing here speaks to an objective, use `cannot_assess` and say so: another "
        "batch may, and the combination step reads every batch.\n\n"
    )


def _omitted_files_block(omitted_files: Optional[list[dict]]) -> str:
    if not omitted_files:
        return ""
    lines = [
        "## Files Counted but Not Shown",
        "These files are part of the window and count toward coverage, but their "
        "content is not included because the window exceeded the text budget. Do not "
        "treat their absence here as a gap; if their content would change an answer, "
        "say so in `findings`.",
    ]
    for f in omitted_files:
        lines.append(
            f"- id={f.get('file_id', '')} — {f.get('filename', '')} "
            f"(source={f.get('source', 'unknown')}, uploaded_at={f.get('uploaded_at', '')})"
        )
    return "\n".join(lines) + "\n\n"


def build_window_assessment_prompt(
    control_context: ControlContext,
    window_start: str,
    window_end: str,
    frequency_used: str,
    files: list[dict],
    expected_artifact_types: list[dict],
    source_coverage: dict,
    artifact_type_coverage: dict,
    assessment_date: str = "",
    collection: Optional[Dict[str, Optional[str]]] = None,
    omitted_files: Optional[list[dict]] = None,
    batch_label: Optional[str] = None,
    window_file_count: Optional[int] = None,
) -> tuple[str, str]:
    """Build the windowed assessment prompt (v2, WINDOW_PROMPT_VERSION).

    Args:
        control_context: Assembled control context (same as per-file path),
            including objectives and per-objective rigor.
        window_start / window_end: ISO-8601 timestamps bounding the window.
        frequency_used: Frequency string that drove the window size.
        files: Files whose content is shown, each
            {file_id, filename, content_type, source, uploaded_at, text,
             truncated, effective_period_start, effective_period_end,
             membership_rule, represents}.
        expected_artifact_types: Union of required_artifact_types across
            mapped controls. When empty, the artifact-type sections are
            omitted entirely rather than rendered as "not extracted".
        source_coverage: {source_label: file_count} for files actually present.
        artifact_type_coverage: {artifact_type: {present: bool, file_count: int}}.
        assessment_date: Optional date string to anchor freshness reasoning.
        collection: {method_of_collection, collecting_system} from tracking.
        omitted_files: Files in the window whose content was not sent.
        batch_label: Set when the window's files are longer than one model
            call and this prompt carries one batch of them; the batches are
            combined afterwards. A file dict may then carry ``part``, saying
            which characters of that file this batch holds.
        window_file_count: Files in the whole window, when this prompt
            carries only a batch of them.

    Returns (system_prompt, user_prompt).
    """
    controls_text = _control_requirements_block(control_context.controls)
    objectives_text = _assessment_objectives_block(
        control_context.objectives,
        control_context.objectives_capped,
        rigor=control_context.objective_rigor,
    )
    ao_ids = [obj["ao_id"] for obj in control_context.objectives]
    file_ids = [f.get("file_id", "") for f in files]

    # --- Artifact-type sections: only when the catalog says what to expect ---
    if expected_artifact_types:
        atype_lines = []
        for a in expected_artifact_types:
            mand = "mandatory" if a.get("mandatory") else "optional"
            weight = a.get("weight", "medium")
            desc = a.get("description", "")
            atype_lines.append(f"- `{a['type']}` ({mand}, weight={weight}): {desc}")
        atype_coverage_lines = []
        for atype in expected_artifact_types:
            key = atype.get("type", "")
            cov = artifact_type_coverage.get(key, {})
            marker = "PRESENT" if cov.get("present", False) else "MISSING"
            atype_coverage_lines.append(f"- {key}: {marker} ({cov.get('file_count', 0)} file(s))")
        artifact_sections = (
            f"## Expected Artifact Types\n{chr(10).join(atype_lines)}\n\n"
            f"## Artifact Type Coverage\n{chr(10).join(atype_coverage_lines)}\n\n"
        )
        coverage_instruction = (
            "Use category=coverage for expected artifact types that are missing from the "
            "portfolio; use completeness/quality for weaknesses within files present."
        )
    else:
        artifact_sections = ""
        coverage_instruction = (
            "No expected artifact types are published for these controls, so judge "
            "coverage from the assessment objectives and control requirements alone; "
            "do not invent an artifact-type checklist."
        )

    present_sources = sorted(source_coverage.items(), key=lambda kv: kv[0])
    sources_text = (
        "\n".join(f"- {src}: {count} file(s)" for src, count in present_sources)
        if present_sources else "- (none)"
    )

    file_blocks = [_window_file_block(i, f) for i, f in enumerate(files, start=1)]
    files_text = "\n\n".join(file_blocks) if file_blocks else "_No file content in window._"

    date_line = (
        f"\n\nToday's date is {assessment_date}. Evaluate all date references relative to this date."
        if assessment_date else ""
    )

    system_prompt = f"""You are a GRC (Governance, Risk, Compliance) evidence assessor for the Secure Controls Framework (SCF).{date_line}

You are assessing a PORTFOLIO of evidence files collected for one evidence item over a time window, against the SCF **assessment objectives** of the controls it is mapped to. An assessment objective is a single, testable statement; you answer each one separately, from what the files actually show, and you name the files each answer rests on.

For every objective you return one of exactly four designations:

- `appears_satisfied` — the portfolio shows this objective being met. Say which file shows it and what it shows.
- `gap_identified` — the portfolio is on topic but does not show this objective being met, or shows it only partly.
- `not_applicable` — this objective cannot apply to this organisation or this artifact type. Use sparingly and justify it.
- `cannot_assess` — nothing in this window is the kind of evidence that could demonstrate this objective, or the files do not contain enough to judge. This is not a criticism of the evidence.

`gap_identified` and `cannot_assess` are different answers. A gap means "I looked and it is not here"; cannot_assess means "these files were never going to tell me". Do not use one for the other.

Score the set as a whole, not each file in isolation: one file may satisfy an objective that another does not mention. When an expected artifact type is listed and missing, that is a coverage gap of the portfolio, not a defect of the files present.

You are ADVISORY. You are not an assessor and you do not issue determinations — a human reviewer confirms or overrides everything you say. Never use assessor vocabulary such as "satisfied", "other than satisfied", "finding", "nonconformity", "pass" or "fail". Use only the four designations above.

Be specific. A rationale that could have been written without reading the files is worthless.

Respond with valid JSON matching the required schema. No prose outside the JSON."""

    user_prompt = f"""Assess the following evidence portfolio against the assessment objectives of its mapped controls.

## Evidence Item
- **Evidence ID:** {control_context.evidence_id}
- **Artifact Title:** {control_context.artifact_title}
- **Description:** {control_context.artifact_description}
- **Area of Focus:** {control_context.area_of_focus}
- **Assessment Date:** {assessment_date or "Not specified"}

## Assessment Window
- **Start:** {window_start}
- **End:** {window_end}
- **Frequency driving window size:** {frequency_used}
- **Files in window:** {window_file_count if window_file_count is not None else len(files) + len(omitted_files or [])} ({len(files)} shown below)

## How This Evidence Is Collected
{_collection_block(collection)}

## Mapped Control Requirements
{controls_text}

## Assessment Rigor Scale
{_rigor_scale_block()}

## Assessment Objectives
{objectives_text}

{artifact_sections}## Source Coverage (what actually arrived)
{sources_text}

## Files in Window
{files_text}

{_omitted_files_block(omitted_files)}{_batch_notice(batch_label)}## Assessment Instructions
1. Answer EVERY assessment objective listed above — exactly one `ao_findings` entry per AO id, using the id verbatim. Do not invent, merge, split or omit ids, and do not answer an objective that is not listed. There are {len(ao_ids)} to answer.
2. Give each objective a `suggested_designation` from: {", ".join(f"`{d}`" for d in AO_DESIGNATIONS)}. Cite what the files do or do not show in `rationale`. Put a concrete next step in `suggestion`, or an empty string when there is nothing useful to add.
3. In `evidence_file_ids`, list the ids of the files each answer rests on. Use only these ids: {", ".join(file_ids) if file_ids else "(none)"}. Leave the array empty when no file speaks to the objective.
4. In `file_effective_dates`, give each file the date its CONTENT is effective — the approval or issue date of a policy, the period end of a report, the capture date of a screenshot or export. It is not the upload date, and it is not today. A preparer-asserted effective period shown beside a file is a human's claim supplied as context: do not copy it as the extracted date unless the document itself states that date. If a file states no date you can rely on, return null for it or omit it. Do not estimate, infer from context, or guess. When you do return one, say where it came from in `effective_date_source`.
5. Evidence supporting an assessment is normally expected to be no more than 12 months old at the time of assessment. If a file's effective date is older than that, add a `quality` finding saying so and recommending refreshed evidence — but do NOT downgrade the objective designations for age alone.
6. Score `relevance_score` 0-100: how well the portfolio as a whole addresses the mapped controls.
7. Set `status` to your overall impression. It is advisory — the recorded status is derived by the server from your per-objective designations — so spend your effort on the objectives, not on this field.
8. Use `findings` for observations about the portfolio as a whole (absent sources, thin or placeholder files, wrong documents, currency). {coverage_instruction} Keep objective-specific reasoning in `ao_findings`.

Respond with JSON only, matching this schema:
{json.dumps(WINDOW_ASSESSMENT_OUTPUT_SCHEMA, indent=2)}"""

    return system_prompt, user_prompt


# ---------------------------------------------------------------------------
# Combining extracts (a file, or a window, longer than one model call)
#
# A long file is assessed one extract at a time (see services.assessment_budget)
# and a long window one batch of files at a time. These prompts give the model
# every partial answer and ask for the one answer the whole document, or the
# whole window, supports. The output schema is the same one a single call
# returns, so the same parser and the same status derivation apply.
# ---------------------------------------------------------------------------

def _partial_answer_block(label: str, part: Dict[str, Any], with_files: bool) -> str:
    """Render one extract's (or batch's) answer for the combining call."""
    lines = [f"### {label}"]
    score = part.get("relevance_score")
    lines.append(f"- **Relevance score:** {score if score is not None else 'not given'}")
    lines.append(f"- **Summary:** {part.get('summary') or '(none)'}")
    if not with_files:
        effective = part.get("evidence_effective_date")
        if effective:
            lines.append(
                f"- **Effective date found:** {effective} "
                f"(source: {part.get('effective_date_source') or 'not stated'})"
            )
        else:
            lines.append("- **Effective date found:** none")
    else:
        dates = part.get("file_effective_dates") or []
        if dates:
            lines.append("- **File effective dates found:**")
            for d in dates:
                lines.append(
                    f"  - {d.get('file_id', '')}: {d.get('evidence_effective_date')} "
                    f"(source: {d.get('effective_date_source') or 'not stated'})"
                )
        else:
            lines.append("- **File effective dates found:** none")
    findings = part.get("findings") or []
    if findings:
        lines.append("- **Observations:**")
        for f in findings:
            lines.append(f"  - [{f.get('category', '')}/{f.get('level', '')}] {f.get('message', '')}")
    lines.append("- **Objective answers:**")
    for ao in part.get("ao_findings") or []:
        files = ""
        if with_files:
            files = f" files={', '.join(ao.get('evidence_file_ids') or []) or '(none)'}"
        lines.append(
            f"  - {ao.get('ao_id', '')}: `{ao.get('suggested_designation', '')}`{files} — "
            f"{ao.get('rationale', '')}"
        )
        if ao.get("suggestion"):
            lines.append(f"    - suggestion: {ao['suggestion']}")
    return "\n".join(lines)


_COMBINE_RULES = """1. Answer EVERY assessment objective listed above — exactly one `ao_findings` entry per AO id, using the id verbatim. There are {count} to answer.
2. Judge each objective on the {whole} as a whole. Evidence for one objective can be spread over several {parts}: two that each show half of it can together show all of it. `appears_satisfied` when, read together, the {parts} show it met. `gap_identified` when the {whole} is on topic but, read together, does not show it. `cannot_assess` only when no {part} could speak to it. `not_applicable` only when a {part} justified it.
3. A {part} that answered `cannot_assess` because the objective sits elsewhere in the {whole} is not a gap. Do not carry a gap forward when another {part} shows the objective met.
4. In each `rationale`, say which {parts} the answer rests on and what they show. Do not invent content no {part} reported.
5. Drop observations that only reflect the split (a section starting or stopping part-way, a document that seems to begin mid-way). Keep whole-{whole} observations: wrong or placeholder content, currency, missing signatures.
6. Score `relevance_score` 0-100 for the {whole} as a whole, and set `status` to your overall impression (advisory; the recorded status is derived from your per-objective designations)."""


def build_extract_synthesis_prompt(
    control_context: ControlContext,
    filename: str,
    content_type: str,
    assessment_date: str,
    parts: List[tuple[str, Dict[str, Any]]],
    char_total: int,
    picture_total: int = 0,
) -> tuple[str, str]:
    """Combine the answers for a file's extracts into one answer for the file.

    ``parts`` is ``[(label, answer)]`` in document order, where ``answer`` is
    a parsed per-extract assessment as a dict (summary, relevance_score,
    evidence_effective_date, effective_date_source, findings, ao_findings).
    A label may cover several extracts when the answers were combined in
    groups first. Returns (system_prompt, user_prompt); the response follows
    ``ASSESSMENT_OUTPUT_SCHEMA``.
    """
    controls_text = _control_requirements_block(control_context.controls)
    objectives_text = _assessment_objectives_block(
        control_context.objectives, control_context.objectives_capped,
    )
    ao_ids = [obj["ao_id"] for obj in control_context.objectives]
    date_line = f"\n\nToday's date is {assessment_date}. Evaluate all date references relative to this date." if assessment_date else ""
    size = f"{char_total:,} characters of text"
    if picture_total:
        size += f" and {picture_total} picture{'s' if picture_total != 1 else ''}"

    system_prompt = f"""You are a GRC (Governance, Risk, Compliance) evidence assessor for the Secure Controls Framework (SCF).{date_line}

One evidence document was too long for a single assessment call, so it was assessed in extracts that together cover all of it, each against the same SCF assessment objectives. You now combine those answers into the one answer the whole document supports.

You use exactly the four designations the extracts used: `appears_satisfied`, `gap_identified`, `not_applicable`, `cannot_assess`. You are ADVISORY: never use assessor vocabulary such as "satisfied", "other than satisfied", "finding", "nonconformity", "pass" or "fail".

Respond with valid JSON matching the required schema. No prose outside the JSON."""

    answers = "\n\n".join(_partial_answer_block(label, part, with_files=False) for label, part in parts)
    rules = _COMBINE_RULES.format(count=len(ao_ids), whole="document", parts="extracts", part="extract")
    user_prompt = f"""Combine the extract answers below into one assessment of the whole evidence document.

## Evidence Item
- **Evidence ID:** {control_context.evidence_id}
- **Artifact Title:** {control_context.artifact_title}
- **Description:** {control_context.artifact_description}
- **Area of Focus:** {control_context.area_of_focus}
- **File:** {filename} ({content_type}), {size}, assessed in full over {len(parts)} part(s) below
- **Assessment Date:** {assessment_date or "Not specified"}

## Mapped Control Requirements
{controls_text}

## Assessment Objectives
{objectives_text}

## Extract Answers
{answers}

## Instructions
{rules}
7. `evidence_effective_date`: the date the document's CONTENT is effective, as the extracts report it. When they differ, prefer the approval or issue date in the document's own front matter or revision history, and say so in `effective_date_source`. Return null when no extract reported one it could rely on. Do not estimate.

Respond with JSON only, matching this schema:
{json.dumps(ASSESSMENT_OUTPUT_SCHEMA, indent=2)}"""
    return system_prompt, user_prompt


def build_window_synthesis_prompt(
    control_context: ControlContext,
    window_start: str,
    window_end: str,
    frequency_used: str,
    files: list[dict],
    expected_artifact_types: list[dict],
    artifact_type_coverage: dict,
    assessment_date: str,
    parts: List[tuple[str, Dict[str, Any]]],
) -> tuple[str, str]:
    """Combine the answers for a window's batches into one portfolio answer.

    ``files`` lists every file shown to some batch: {file_id, filename,
    source, uploaded_at, batches}. ``parts`` is ``[(label, answer)]`` where
    ``answer`` is a parsed window assessment as a dict. The response follows
    ``WINDOW_ASSESSMENT_OUTPUT_SCHEMA``.
    """
    controls_text = _control_requirements_block(control_context.controls)
    objectives_text = _assessment_objectives_block(
        control_context.objectives,
        control_context.objectives_capped,
        rigor=control_context.objective_rigor,
    )
    ao_ids = [obj["ao_id"] for obj in control_context.objectives]
    file_ids = [f.get("file_id", "") for f in files]
    date_line = f"\n\nToday's date is {assessment_date}. Evaluate all date references relative to this date." if assessment_date else ""

    file_lines = [
        f"- id={f.get('file_id', '')}: {f.get('filename', '')} "
        f"(source={f.get('source', 'unknown')}, uploaded_at={f.get('uploaded_at', '')}; "
        f"in {f.get('batches', '')})"
        for f in files
    ]
    if expected_artifact_types:
        cov_lines = []
        for atype in expected_artifact_types:
            key = atype.get("type", "")
            cov = artifact_type_coverage.get(key, {})
            mand = "mandatory" if atype.get("mandatory") else "optional"
            marker = "PRESENT" if cov.get("present", False) else "MISSING"
            cov_lines.append(f"- `{key}` ({mand}): {marker} ({cov.get('file_count', 0)} file(s))")
        coverage = "## Artifact Type Coverage\n" + "\n".join(cov_lines) + "\n\n"
    else:
        coverage = ""

    system_prompt = f"""You are a GRC (Governance, Risk, Compliance) evidence assessor for the Secure Controls Framework (SCF).{date_line}

The files collected for one evidence item over a time window were too long for a single assessment call, so they were assessed in batches that together cover every file in full, each against the same SCF assessment objectives. You now combine those answers into the one answer the whole portfolio supports, naming the files each answer rests on.

You use exactly the four designations the batches used: `appears_satisfied`, `gap_identified`, `not_applicable`, `cannot_assess`. You are ADVISORY: never use assessor vocabulary such as "satisfied", "other than satisfied", "finding", "nonconformity", "pass" or "fail".

Respond with valid JSON matching the required schema. No prose outside the JSON."""

    answers = "\n\n".join(_partial_answer_block(label, part, with_files=True) for label, part in parts)
    rules = _COMBINE_RULES.format(count=len(ao_ids), whole="portfolio", parts="batches", part="batch")
    user_prompt = f"""Combine the batch answers below into one assessment of the whole evidence portfolio.

## Evidence Item
- **Evidence ID:** {control_context.evidence_id}
- **Artifact Title:** {control_context.artifact_title}
- **Description:** {control_context.artifact_description}
- **Area of Focus:** {control_context.area_of_focus}
- **Assessment Date:** {assessment_date or "Not specified"}

## Assessment Window
- **Start:** {window_start}
- **End:** {window_end}
- **Frequency driving window size:** {frequency_used}

## Files Assessed
{chr(10).join(file_lines) if file_lines else "- (none)"}

## Mapped Control Requirements
{controls_text}

## Assessment Objectives
{objectives_text}

{coverage}## Batch Answers
{answers}

## Instructions
{rules}
7. In `evidence_file_ids`, list the files each answer rests on, from the ids the batches cited. Use only these ids: {", ".join(file_ids) if file_ids else "(none)"}.
8. In `file_effective_dates`, give each file the effective date the batches reported for it. A file split over two batches may have its date in either; use the one that comes from the document itself. Omit files no batch dated.
9. Missing expected artifact types are a coverage gap of the portfolio: keep any such observation as a `coverage` finding.

Respond with JSON only, matching this schema:
{json.dumps(WINDOW_ASSESSMENT_OUTPUT_SCHEMA, indent=2)}"""
    return system_prompt, user_prompt
