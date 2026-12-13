// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The library's catalogue: every document the platform can produce, generated
 * or not, paired with its generated copy where one exists.
 *
 * Built from two reads the page already makes: the generators and the
 * generated documents. A document written by the removed AI feature stays in
 * the catalogue as a record (see `DERIVATIVE_NOTE`); one produced under a
 * document structure no longer in use is listed apart as superseded.
 */
import type {
  DocGenSettings,
  DocumentSummary,
  GenerationRequestItem,
  GeneratorInfo,
} from '../../data/documentsApi'

/** Shown on every document the removed AI feature wrote. */
export const DERIVATIVE_NOTE =
  'Written by an earlier AI feature that has been removed. Kept as a record; it can no longer be regenerated.'

/** Library order: the SoA and ISMS core first. */
export const GROUP_ORDER = ['soa', 'isms', 'policy', 'standard', 'procedure', 'plan', 'register', 'report']

export const GROUP_LABELS: Record<string, string> = {
  soa: 'Statement of Applicability',
  isms: 'ISMS Core (ISO/IEC 27001)',
  policy: 'Policies',
  standard: 'Standards',
  procedure: 'Procedures',
  plan: 'Plans',
  register: 'Registers',
  report: 'Reports',
}

/** A row's status: a lifecycle status, or the document does not exist yet. */
export const NOT_GENERATED = 'not_generated'

export interface CatalogueEntry {
  /** `generator:scope`, the same pairing the backend's unique key uses. */
  key: string
  generator: GeneratorInfo
  /** A domain, bundle or topic key; '' for an organisation-level document. */
  scopeKey: string
  title: string
  /** The current generated copy, when there is one. */
  document?: DocumentSummary
}

export interface CatalogueGroup {
  type: string
  label: string
  entries: CatalogueEntry[]
  generated: number
}

export interface Catalogue {
  groups: CatalogueGroup[]
  entries: CatalogueEntry[]
  superseded: DocumentSummary[]
}

export const entryKey = (generator: string, scopeKey?: string | null) =>
  `${generator}:${scopeKey ?? ''}`

const groupRank = (type: string) =>
  GROUP_ORDER.indexOf(type) === -1 ? GROUP_ORDER.length : GROUP_ORDER.indexOf(type)

export function buildCatalogue(
  generators: GeneratorInfo[],
  documents: DocumentSummary[]
): Catalogue {
  const current = new Map<string, DocumentSummary>()
  const superseded: DocumentSummary[] = []
  for (const d of documents) {
    if (d.superseded) superseded.push(d)
    else current.set(entryKey(d.generator_name, d.domain_id), d)
  }

  const entries: CatalogueEntry[] = []
  const claimed = new Set<string>()
  for (const g of generators) {
    if (g.domain_scoped) continue
    const key = entryKey(g.name)
    claimed.add(key)
    entries.push({ key, generator: g, scopeKey: '', title: g.display_name, document: current.get(key) })
  }

  // A current document the reads above did not place (one written by the
  // removed AI feature, say) still has to be on the page.
  for (const [key, document] of current) {
    if (claimed.has(key)) continue
    const generator = generators.find((g) => g.name === document.generator_name) ?? {
      name: document.generator_name,
      display_name: document.title,
      tier: document.tier,
      document_type: document.document_type,
      is_derivative: document.is_derivative,
      domain_scoped: Boolean(document.domain_id),
      description: '',
    }
    entries.push({ key, generator, scopeKey: document.domain_id, title: document.title, document })
  }

  const byType = new Map<string, CatalogueEntry[]>()
  for (const e of entries) {
    const type = e.document?.document_type ?? e.generator.document_type
    byType.set(type, [...(byType.get(type) ?? []), e])
  }

  const groups = [...byType.entries()]
    .sort((a, b) => groupRank(a[0]) - groupRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([type, list]) => ({
      type,
      label: GROUP_LABELS[type] ?? type,
      entries: list,
      generated: list.filter((e) => e.document).length,
    }))

  return { groups, entries, superseded }
}

/** Why this generator cannot be run right now, or null when it can. */
export function generationBlock(
  generator: Pick<GeneratorInfo, 'is_derivative'>,
  settings: DocGenSettings | undefined
): string | null {
  if (generator.is_derivative) return DERIVATIVE_NOTE
  if (!settings) return 'Loading the document generation settings.'
  if (!settings.enabled) return 'Document generation is not enabled. An administrator can enable it in Org Settings.'
  return null
}

export const requestFor = (entry: CatalogueEntry): GenerationRequestItem =>
  entry.scopeKey
    ? { generator: entry.generator.name, domain_id: entry.scopeKey }
    : { generator: entry.generator.name }
