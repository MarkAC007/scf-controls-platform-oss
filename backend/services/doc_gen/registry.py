# SPDX-License-Identifier: AGPL-3.0-only
"""
Generator registry — loads ``templates/generators.yaml`` into typed records.

The standalone tool kept its registry as a TypeScript array of objects with
``generate()`` methods attached. That works when the registry only has to
satisfy a compiler. Here it also has to satisfy a licence review: someone needs
to be able to answer "which of these produce derivative works?" without reading
Python. So the metadata is declarative YAML and only the rendering function is
code, resolved by name.
"""
from __future__ import annotations

import functools
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import yaml

logger = logging.getLogger(__name__)

_TEMPLATES_DIR = Path(__file__).parent / "templates"
_REGISTRY_FILE = _TEMPLATES_DIR / "generators.yaml"


class GeneratorNotFound(KeyError):
    """Raised when a caller asks for a generator name that is not registered."""


#: Generators that were removed to comply with the SCF licence (CC BY-ND 4.0):
#: a language model wrote prose from SCF content, which is a derivative work.
#: They are not registered, so :func:`get_generator` treats them as unknown and
#: nothing can generate or regenerate them. Documents they produced remain in
#: ``generated_documents`` (``is_derivative = true``) and stay readable,
#: exportable and deletable. Kept here, name -> domain_scoped, only so code that
#: reads those stored documents (journey checks, for one) can still name them.
REMOVED_GENERATORS: Dict[str, bool] = {
    "policy": True,
    "procedure": True,
    "standard": True,
    "information-security-policy": False,
}


@dataclass(frozen=True)
class DataRequirements:
    """Which context sections a generator needs.

    Drives the ``include_*`` flags on :func:`context.build_context`. A policy
    generator that does not read the vendor register should not pull it, both
    for query cost and because unused data must not perturb the fingerprint.
    """

    controls: bool = True
    evidence: bool = False
    risks: bool = False
    systems: bool = False
    #: The due-care governance figures (PIG R10): posture, validation,
    #: deficiencies, risk acceptance, suppliers and the snapshot a quarter ago.
    governance: bool = False
    #: ISO 27001 core pack inputs; see context.build_context.
    isms: bool = False
    deficiencies: bool = False
    obligations: bool = False
    documents: bool = False


@dataclass(frozen=True)
class GeneratorSpec:
    """One registered generator."""

    name: str
    display_name: str
    tier: int
    document_type: str
    is_derivative: bool
    domain_scoped: bool
    description: str
    filename: str
    requires: DataRequirements
    renderer: Optional[str] = None      # "module.function"
    title: Optional[str] = None         # Template, may contain {domain_name}

    def resolve_filename(self, domain_id: Optional[str] = None) -> str:
        return self.filename.format(domain=(domain_id or "").lower())

    def resolve_title(self, domain_name: Optional[str] = None) -> str:
        if self.title:
            return self.title.format(domain_name=domain_name or "")
        return self.display_name

    def resolve_renderer(self) -> Callable[..., str]:
        """Import and return the rendering function."""
        if not self.renderer:
            raise ValueError(f"Generator '{self.name}' has no renderer")
        module_name, _, func_name = self.renderer.rpartition(".")
        module = __import__(
            f"services.doc_gen.{module_name}", fromlist=[func_name]
        )
        return getattr(module, func_name)


def _parse(entry: Dict[str, Any]) -> GeneratorSpec:
    requires = entry.get("requires") or {}
    return GeneratorSpec(
        name=entry["name"],
        display_name=entry["display_name"],
        tier=int(entry["tier"]),
        document_type=entry["document_type"],
        is_derivative=bool(entry["is_derivative"]),
        domain_scoped=bool(entry.get("domain_scoped", False)),
        description=(entry.get("description") or "").strip(),
        filename=entry["filename"],
        renderer=entry.get("renderer"),
        title=entry.get("title"),
        requires=DataRequirements(
            controls=bool(requires.get("controls", True)),
            evidence=bool(requires.get("evidence", False)),
            risks=bool(requires.get("risks", False)),
            systems=bool(requires.get("systems", False)),
            governance=bool(requires.get("governance", False)),
            isms=bool(requires.get("isms", False)),
            deficiencies=bool(requires.get("deficiencies", False)),
            obligations=bool(requires.get("obligations", False)),
            documents=bool(requires.get("documents", False)),
        ),
    )


@functools.lru_cache(maxsize=1)
def _load() -> Dict[str, GeneratorSpec]:
    raw = yaml.safe_load(_REGISTRY_FILE.read_text(encoding="utf-8"))
    specs: Dict[str, GeneratorSpec] = {}
    for entry in raw.get("generators", []):
        spec = _parse(entry)
        if spec.name in specs:
            raise ValueError(f"Duplicate generator name in registry: {spec.name}")
        # Derivative (AI-written) generators were removed to comply with the
        # SCF licence. Refuse to load one rather than let it slip back in
        # through a YAML edit.
        if spec.is_derivative or spec.tier != 1 or not spec.renderer:
            raise ValueError(
                f"Generator '{spec.name}' is not a Tier 1 generator with a "
                "renderer. Derivative, AI-written generators are not permitted."
            )
        if spec.name in REMOVED_GENERATORS:
            raise ValueError(f"Generator '{spec.name}' was removed and cannot be registered")
        specs[spec.name] = spec
    logger.info("doc_gen registry loaded: %d generators", len(specs))
    return specs


def get_generator(name: str) -> GeneratorSpec:
    specs = _load()
    if name not in specs:
        raise GeneratorNotFound(
            f"Unknown generator '{name}'. Available: {', '.join(sorted(specs))}"
        )
    return specs[name]


def all_generators() -> List[GeneratorSpec]:
    return sorted(_load().values(), key=lambda s: (s.tier, s.name))


def generators_by_tier(tier: int) -> List[GeneratorSpec]:
    return [s for s in all_generators() if s.tier == tier]


def derivative_generators() -> List[GeneratorSpec]:
    return [s for s in all_generators() if s.is_derivative]
