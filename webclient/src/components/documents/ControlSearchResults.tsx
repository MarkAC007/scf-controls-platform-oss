// SPDX-License-Identifier: AGPL-3.0-only
/**
 * "Which document is this control in?" — the library's control search.
 *
 * While a search is active its results replace the document list. Each
 * matching control shows the policy, standard and procedure it lands in
 * under the current document structure, with that document's status; a
 * generated document opens from its chip and a missing one can be generated
 * from it.
 *
 * Membership is control-level and comes from the backend, because a topic
 * procedure can take named control families out of a domain: a control's
 * domain alone does not say which procedure holds it.
 */
import { useMemo } from 'react'
import type { DocumentMap, DocumentSummary, MapScope } from '../../data/documentsApi'
import StatusPill from './StatusPill'
import { entryKey } from './libraryCatalogue'

/** Policy, standard, procedure — the order a reader climbs down. */
const GENERATOR_ORDER = ['policy', 'standard', 'procedure']

/** Search results shown at once; a domain code alone can match hundreds. */
export const RESULT_LIMIT = 40

interface Placement {
  generator: string
  scope: MapScope
}

interface Props {
  map: DocumentMap
  query: string
  /** Current generated documents by `generator:scope`. */
  generated: Map<string, DocumentSummary>
  onOpenDocument: (documentId: string) => void
  onGenerate: (generator: string, scopeKey: string) => void
  /** Why a generator cannot be run right now, or null when it can. */
  blockFor: (generator: string) => string | null
  /** A run is queued or in progress: nothing new can be started. */
  busy: boolean
  onClear: () => void
}

export default function ControlSearchResults({
  map,
  query,
  generated,
  onOpenDocument,
  onGenerate,
  blockFor,
  busy,
  onClear,
}: Props) {
  const generators = useMemo(
    () => GENERATOR_ORDER.filter((g) => map.generators[g]).map((g) => [g, map.generators[g]] as const),
    [map],
  )
  const domainNames = useMemo(() => new Map(map.domains.map((d) => [d.identifier, d.name])), [map])

  const placements = useMemo(() => {
    const out = new Map<string, Placement[]>()
    for (const [generator, g] of generators) {
      for (const scope of g.scopes) {
        for (const c of scope.controls) {
          const list = out.get(c) ?? []
          list.push({ generator, scope })
          out.set(c, list)
        }
      }
    }
    return out
  }, [generators])

  const needle = query.trim().toLowerCase()
  const matches = useMemo(
    () =>
      map.controls.filter(
        (c) =>
          c.scf_id.toLowerCase().startsWith(needle) ||
          c.name.toLowerCase().includes(needle) ||
          (domainNames.get(c.domain) ?? '').toLowerCase().includes(needle),
      ),
    [map, needle, domainNames],
  )

  /** What to say for a generator that does not place a control anywhere. */
  function absence(generator: string): string | null {
    const g = map.generators[generator]
    if (generator === 'standard' && map.fold_standards) return 'Folded into the policy'
    if (g.mode === 'none') return `No ${g.display_name.toLowerCase()}s in this structure`
    if (g.mode === 'topic') return `Not covered by a topic ${g.display_name.toLowerCase()}`
    return null
  }

  function renderChip({ generator, scope }: Placement) {
    const key = entryKey(generator, scope.key)
    const doc = generated.get(key)
    const kind = map.generators[generator].display_name
    const block = blockFor(generator)
    return (
      <span key={key} className={`doclib-chip${doc ? ' is-generated' : ''}`}>
        <span className="doclib-chip-kind">{kind}</span>
        {doc ? (
          <button type="button" className="doclib-chip-title" onClick={() => onOpenDocument(doc.id)}>
            {doc.title}
          </button>
        ) : (
          <span className="doclib-chip-title">{scope.title}</span>
        )}
        <StatusPill status={doc ? doc.lifecycle_status : 'not_generated'} />
        {!doc && (
          <button
            type="button"
            className="doclib-action is-generate"
            disabled={busy || Boolean(block)}
            title={block ?? undefined}
            aria-label={`Generate ${kind}: ${scope.title}`}
            onClick={() => onGenerate(generator, scope.key)}
          >
            Generate
          </button>
        )}
      </span>
    )
  }

  return (
    <section className="doclib-results" aria-label="Matching controls">
      <div className="doclib-results-head">
        <p className="doclib-results-count" role="status">
          {matches.length === 0
            ? `No in-scope control matches “${query.trim()}”. A control outside your scope is in no document.`
            : matches.length > RESULT_LIMIT
              ? `Showing ${RESULT_LIMIT} of ${matches.length} controls. Narrow the search to see the rest.`
              : `${matches.length} control${matches.length === 1 ? '' : 's'}`}
        </p>
        <button type="button" className="btn-link" onClick={onClear}>
          Back to all documents
        </button>
      </div>
      {matches.length > 0 && (
        <ul className="doclib-result-list">
          {matches.slice(0, RESULT_LIMIT).map((c) => {
            const found = placements.get(c.scf_id) ?? []
            const missing = generators
              .map(([g]) => g)
              .filter((g) => !found.some((p) => p.generator === g))
              .map((g) => ({ generator: g, text: absence(g) }))
              .filter((m): m is { generator: string; text: string } => Boolean(m.text))
            return (
              <li key={c.scf_id} className="doclib-result">
                <div className="doclib-result-head">
                  <span className="doclib-result-id">{c.scf_id}</span>
                  <span className="doclib-result-name">{c.name}</span>
                  <span className="doclib-domain" title={domainNames.get(c.domain)}>
                    {c.domain}
                  </span>
                </div>
                <div className="doclib-chips">
                  {found.map(renderChip)}
                  {missing.map((m) => (
                    <span key={m.generator} className="doclib-chip is-absent">
                      <span className="doclib-chip-kind">{map.generators[m.generator].display_name}</span>
                      <span className="doclib-chip-title">{m.text}</span>
                    </span>
                  ))}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
