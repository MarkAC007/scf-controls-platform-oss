// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The library's catalogue: every document the organisation's structure can
 * produce, generated or not, paired with its generated copy where one exists.
 *
 * Built from three reads the page already makes: the generators, the scopes
 * each profiled generator has under the current document structure, and the
 * generated documents. A document produced under a structure no longer in
 * use is not part of the catalogue; it is listed apart as superseded.
 */
import type {
  DocGenSettings,
  DocumentScopes,
  DocumentSummary,
  GenerationRequestItem,
  GeneratorInfo,
  ScopeOption,
} from '../../data/documentsApi'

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
  /** What the document covers under the current structure, when scoped. */
  scope?: ScopeOption
  /** The current generated copy, when there is one. */
  document?: DocumentSummary
}

export interface CatalogueGroup {
  type: string
  label: string
  entries: CatalogueEntry[]
  generated: number
  /** Said in place of rows, e.g. standards folded into the policies. */
  note?: string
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
  scopes: DocumentScopes | undefined,
  documents: DocumentSummary[]
): Catalogue {
  const current = new Map<string, DocumentSummary>()
  const superseded: DocumentSummary[] = []
  for (const d of documents) {
    if (d.superseded) superseded.push(d)
    else current.set(entryKey(d.generator_name, d.domain_id), d)
  }

  const entries: CatalogueEntry[] = []
  const notes = new Map<string, string>()
  const claimed = new Set<string>()
  for (const g of generators) {
    if (!g.domain_scoped) {
      const key = entryKey(g.name)
      claimed.add(key)
      entries.push({ key, generator: g, scopeKey: '', title: g.display_name, document: current.get(key) })
      continue
    }
    const profiled = scopes?.generators[g.name]
    if (profiled?.mode === 'none') {
      notes.set(
        g.document_type,
        g.name === 'standard' && scopes?.fold_standards
          ? 'No separate standards. This structure writes them into the policies.'
          : `No separate ${g.display_name.toLowerCase()} documents in this structure.`
      )
      continue
    }
    for (const scope of profiled?.scopes ?? []) {
      const key = entryKey(g.name, scope.key)
      claimed.add(key)
      const document = current.get(key)
      entries.push({
        key,
        generator: g,
        scopeKey: scope.key,
        title: document?.title ?? scope.title,
        scope,
        document,
      })
    }
  }

  // A current document the reads above did not place (its scope has no
  // controls in scope any more, say) still has to be on the page.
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
  for (const type of notes.keys()) if (!byType.has(type)) byType.set(type, [])

  const groups = [...byType.entries()]
    .sort((a, b) => groupRank(a[0]) - groupRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([type, list]) => ({
      type,
      label: GROUP_LABELS[type] ?? type,
      entries: list,
      generated: list.filter((e) => e.document).length,
      note: list.length === 0 ? notes.get(type) : undefined,
    }))

  return { groups, entries, superseded }
}

/** Why this generator cannot be run right now, or null when it can. */
export function generationBlock(
  generator: Pick<GeneratorInfo, 'is_derivative'>,
  settings: DocGenSettings | undefined
): string | null {
  if (!settings) return 'Loading the document generation settings.'
  if (!settings.enabled) return 'Document generation is not enabled. An administrator can enable it in Org Settings.'
  if (generator.is_derivative && !settings.derivative_generators_enabled) {
    return 'AI-augmented generation is switched off. Turn it on in Org Settings to generate this document.'
  }
  return null
}

export const requestFor = (entry: CatalogueEntry): GenerationRequestItem =>
  entry.scopeKey
    ? { generator: entry.generator.name, domain_id: entry.scopeKey }
    : { generator: entry.generator.name }
