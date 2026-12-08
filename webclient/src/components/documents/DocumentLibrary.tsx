// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The document library: one list of every document the organisation's
 * structure can produce, generated or not.
 *
 * It replaces three surfaces that each showed part of the same thing: a card
 * grid of generated documents, a Generate panel listing what could be
 * generated, and a Document map pairing the two. Here a document is one row
 * from the moment the structure calls for it: Generate on the row creates
 * it, the row then carries its status and its Regenerate, and the control
 * search answers "which document is this control in?" in place.
 *
 * Documents are grouped by type rather than listed flat. An ISMS is a set of
 * related artefacts, and a reader looking for "the access control policy"
 * navigates by kind first.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'react-hot-toast'
import { useConfirm } from '../../contexts/ConfirmContext'
import {
  deleteDocument,
  downloadDocument,
  generateDocuments,
  getDocumentMap,
  getGenerationStatus,
  listDocumentScopes,
  listGenerators,
  type DocGenSettings,
  type DocumentSummary,
  type ExportFormat,
  type GenerationRequestItem,
  type ScopeOption,
} from '../../data/documentsApi'
import ControlSearchResults from './ControlSearchResults'
import GenerationRunCard from './GenerationRunCard'
import RowMenu, { type RowMenuItem } from './RowMenu'
import StatusPill, { type PillStatus } from './StatusPill'
import { docVersionLabel } from './docVersion'
import {
  NOT_GENERATED,
  buildCatalogue,
  entryKey,
  generationBlock,
  requestFor,
  type CatalogueEntry,
  type CatalogueGroup,
} from './libraryCatalogue'

interface Props {
  organizationId: string
  /** Every generated document, unfiltered: the page owns this read. */
  documents: DocumentSummary[]
  isLoading: boolean
  settings: DocGenSettings | undefined
  onOpenDocument: (documentId: string) => void
  onOpenSettings?: () => void
}

const STATUS_FILTERS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All' },
  { value: NOT_GENERATED, label: 'Not generated' },
  { value: 'draft', label: 'Draft' },
  { value: 'in_review', label: 'In Review' },
  { value: 'approved', label: 'Approved' },
  { value: 'published', label: 'Published' },
]

const EXPORTS: Array<{ format: ExportFormat; label: string }> = [
  { format: 'pdf', label: 'Export as PDF' },
  { format: 'docx', label: 'Export as Word' },
  { format: 'md', label: 'Export as Markdown' },
]

/** Group key for documents from a document structure no longer in use. */
const SUPERSEDED = 'superseded'

/** Domain codes listed in full up to this many; beyond it, a count. */
const DOMAIN_CODES_SHOWN = 9

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/**
 * A superseded document's scope label. A domain document shows its domain
 * code; a bundle shows how many domains it covered rather than an internal
 * key like "G-TECHOPS", and a topic says it is one.
 */
function supersededScopeLabel(d: DocumentSummary): string | null {
  if (!d.domain_id) return null
  if (d.scope_kind === 'bundle') {
    const n = d.scope_domains?.length ?? 0
    return n === 1 ? d.scope_domains![0] : `${n} domains`
  }
  if (d.scope_kind === 'topic') return 'Topic'
  return d.domain_id
}

/** The pieces of a mono meta line, separated by middle dots. */
function MetaLine({ parts }: { parts: ReactNode[] }) {
  return (
    <div className="doclib-meta">
      {parts.map((part, i) => (
        <span key={i} className="doclib-meta-part">
          {i > 0 && (
            <span className="doclib-meta-sep" aria-hidden="true">
              ·
            </span>
          )}
          {part}
        </span>
      ))}
    </div>
  )
}

/** The count badges a generated document carries beside its title. */
function Flags({ d }: { d: DocumentSummary }) {
  return (
    <>
      {d.conflict_count > 0 && (
        <span className="doc-section-badge status-conflict">
          {d.conflict_count} section
          {d.conflict_count === 1 ? '' : 's'} {d.conflict_count === 1 ? 'needs' : 'need'} a decision
        </span>
      )}
      {/* Same wording as OutlineCount's "+30 retiring", and the same
          `undefined` guard for the same reason: the field landed with the
          operative-only section_count, so an older backend that omits it must
          read as "not reported" rather than as zero. */}
      {d.pending_retirement_count !== undefined && d.pending_retirement_count > 0 && (
        <span
          className="doc-section-badge status-pending_retirement"
          title={
            `${d.pending_retirement_count} section` +
            `${d.pending_retirement_count === 1 ? ' is' : 's are'} ` +
            'pending retirement, still in the document until you decide.'
          }
        >
          +{d.pending_retirement_count} retiring
        </span>
      )}
      {d.edited_count > 0 && (
        <span className="doc-section-badge status-human_preserved">{d.edited_count} edited</span>
      )}
    </>
  )
}

/** What a scoped document covers: a control count and its domain codes. */
function coverageParts(scope: ScopeOption, generated: boolean): ReactNode[] {
  const out: ReactNode[] = [`${generated ? 'covers' : 'Covers'} ${plural(scope.control_count, 'control')}`]
  if (scope.domains.length > DOMAIN_CODES_SHOWN) {
    out.push(<span title={scope.domains.join(', ')}>{scope.domains.length} domains</span>)
  } else if (scope.domains.length > 0) {
    out.push(scope.domains.join(' '))
  }
  return out
}

/**
 * Operative sections only — `section_count` excludes pending_retirement rows
 * (backend `_section_stats`). The retiring tally is a separate badge rather
 * than a number folded in here, because a Statement of Applicability with 39
 * live sections and 30 retiring ones is a 39-section document, not a
 * 69-section one.
 */
function documentParts(d: DocumentSummary, kind: string | null): ReactNode[] {
  const out: ReactNode[] = []
  const version = docVersionLabel(d.generation_version)
  if (version) out.push(`v${version}`)
  if (kind) out.push(kind)
  out.push(plural(d.section_count, 'section'))
  if (d.catalog_version) out.push(`SCF ${d.catalog_version}`)
  return out
}

const updatedLabel = (d: DocumentSummary | undefined) =>
  d?.updated_at ? `Updated ${new Date(d.updated_at).toLocaleDateString('en-GB')}` : ''

export default function DocumentLibrary({
  organizationId,
  documents,
  isLoading,
  settings,
  onOpenDocument,
  onOpenSettings,
}: Props) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const [statusFilter, setStatusFilter] = useState('')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [force, setForce] = useState(false)
  // Superseded documents are kept, not current: closed until asked for.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set([SUPERSEDED]))

  const { data: generators = [], isLoading: generatorsLoading } = useQuery({
    queryKey: ['docgen-generators', organizationId],
    queryFn: () => listGenerators(organizationId),
  })
  // Keyed on the structure so switching it in Org Settings refetches both.
  const { data: scopeData } = useQuery({
    queryKey: ['docgen-scopes', organizationId, settings?.document_profile],
    queryFn: () => listDocumentScopes(organizationId),
  })
  const { data: map, isError: mapFailed } = useQuery({
    queryKey: ['document-map', organizationId, settings?.document_profile],
    queryFn: () => getDocumentMap(organizationId),
  })
  // Shares the run card's query, which does the polling.
  const { data: status } = useQuery({
    queryKey: ['docgen-status', organizationId],
    queryFn: () => getGenerationStatus(organizationId),
  })
  const running = status?.status === 'running' || status?.status === 'queued'

  const catalogue = useMemo(
    () => buildCatalogue(generators, scopeData, documents),
    [generators, scopeData, documents],
  )
  const generatedByKey = useMemo(() => {
    const out = new Map<string, DocumentSummary>()
    for (const e of catalogue.entries) if (e.document) out.set(e.key, e.document)
    return out
  }, [catalogue])

  /** Documents the run in progress has still to write, or is writing. */
  const inRun = useMemo(() => {
    const out = new Map<string, PillStatus>()
    if (!running) return out
    for (const item of status?.items ?? []) {
      if (item.state === 'pending') out.set(entryKey(item.generator, item.domain_id), 'queued')
      if (item.state === 'running') out.set(entryKey(item.generator, item.domain_id), 'writing')
    }
    return out
  }, [running, status?.items])

  const generate = useMutation({
    mutationFn: (run: { requests: GenerationRequestItem[]; force: boolean }) =>
      generateDocuments(organizationId, run.requests, run.force),
    onSuccess: (result) => {
      toast.success(`Queued ${plural(result.queued, 'document')}`)
      setSelected(new Set())
      setForce(false)
      queryClient.invalidateQueries({ queryKey: ['docgen-status', organizationId] })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  // One run at a time per organisation: nothing starts while one is live.
  const busy = running || generate.isPending

  const remove = useMutation({
    mutationFn: (d: DocumentSummary) => deleteDocument(organizationId, d.id),
    onSuccess: (_result, d) => {
      toast.success(`Deleted “${d.title}”`)
      queryClient.invalidateQueries({ queryKey: ['documents', organizationId] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const blockOf = (e: CatalogueEntry) => generationBlock(e.generator, settings)

  function start(entries: CatalogueEntry[], forced = false) {
    const ready = entries.filter((e) => !blockOf(e))
    if (ready.length === 0 || busy) return
    generate.mutate({ requests: ready.map(requestFor), force: forced })
  }

  async function askDelete(d: DocumentSummary) {
    const confirmed = await confirm({
      title: 'Delete document',
      message:
        `Delete “${d.title}”? Its sections, versions and edit history are removed. ` +
        (d.superseded
          ? 'This cannot be undone.'
          : 'The document goes back to Not generated and can be generated again. This cannot be undone.'),
      confirmLabel: 'Delete document',
      destructive: true,
    })
    if (confirmed) remove.mutate(d)
  }

  async function exportDocument(d: DocumentSummary, format: ExportFormat) {
    try {
      await downloadDocument(organizationId, d.id, format, d.title)
    } catch (error) {
      toast.error((error as Error).message)
    }
  }

  function toggle(set: Set<string>, key: string, apply: (next: Set<string>) => void) {
    const next = new Set(set)
    next.has(key) ? next.delete(key) : next.add(key)
    apply(next)
  }

  const statusOf = (e: CatalogueEntry) => (e.document ? e.document.lifecycle_status : NOT_GENERATED)
  const shown = (e: CatalogueEntry) => !statusFilter || statusOf(e) === statusFilter
  const counts = useMemo(() => {
    const out: Record<string, number> = { '': catalogue.entries.length }
    for (const e of catalogue.entries) out[statusOf(e)] = (out[statusOf(e)] ?? 0) + 1
    return out
  }, [catalogue])

  const total = catalogue.entries.length
  const generatedCount = catalogue.entries.filter((e) => e.document).length
  const missing = catalogue.entries.filter((e) => !e.document)
  const missingReady = missing.filter((e) => !blockOf(e))
  const selectedEntries = catalogue.entries.filter((e) => selected.has(e.key))
  const supersededShown = catalogue.superseded.filter(
    (d) => !statusFilter || d.lifecycle_status === statusFilter,
  )
  const profileName =
    map?.profile_display_name ??
    settings?.profiles?.find((p) => p.name === settings.document_profile)?.display_name

  const needle = query.trim()

  function menuFor(d: DocumentSummary, entry?: CatalogueEntry): { items: RowMenuItem[]; note: string | null } {
    const items: RowMenuItem[] = [
      { label: 'Open document', onSelect: () => onOpenDocument(d.id) },
      ...EXPORTS.map(({ format, label }) => ({ label, onSelect: () => exportDocument(d, format) })),
    ]
    if (entry && !blockOf(entry) && !busy) {
      items.push({
        label: 'Regenerate even if nothing has changed',
        onSelect: () => start([entry], true),
      })
    }
    if (d.can_delete) {
      items.push({ label: 'Delete document', danger: true, onSelect: () => askDelete(d) })
    }
    return { items, note: d.can_delete ? null : d.delete_blocked_reason ?? null }
  }

  function renderEntry(e: CatalogueEntry) {
    const d = e.document
    const block = blockOf(e)
    const runState = inRun.get(e.key)
    const parts: ReactNode[] = d ? documentParts(d, e.scope?.kind === 'topic' ? 'Topic' : null) : []
    if (e.scope) parts.push(...coverageParts(e.scope, Boolean(d)))
    const menu = d ? menuFor(d, e) : null
    return (
      <li
        key={e.key}
        className={`doclib-row${d ? '' : ' is-missing'}${selected.has(e.key) ? ' is-selected' : ''}`}
      >
        <span className="doclib-cell-tick">
          <input
            type="checkbox"
            checked={selected.has(e.key)}
            disabled={Boolean(block)}
            aria-label={`Select ${e.title}`}
            onChange={() => toggle(selected, e.key, setSelected)}
          />
        </span>
        <div className="doclib-cell-main">
          <div className="doclib-title-line">
            {/* A heading per document, as the cards had: a screen reader
                user moves through the library by heading. */}
            <h3 className="doclib-title-heading">
              {d ? (
                <button type="button" className="doclib-title" onClick={() => onOpenDocument(d.id)}>
                  {e.title}
                </button>
              ) : (
                <span className="doclib-title is-plain">{e.title}</span>
              )}
            </h3>
            {d && <Flags d={d} />}
          </div>
          {parts.length > 0 && <MetaLine parts={parts} />}
          {!d && !e.scope && e.generator.description && (
            <p className="doclib-desc">{e.generator.description}</p>
          )}
          {/* Said on the row, not in a tooltip: a disabled button's title is
              not reliably shown, and this is the answer to "why can't I?". */}
          {block && settings?.enabled && <p className="doclib-desc is-reason">{block}</p>}
        </div>
        <span className="doclib-cell-status">
          <StatusPill status={runState ?? (statusOf(e) as PillStatus)} />
        </span>
        <span className="doclib-cell-when">{updatedLabel(d)}</span>
        <span className="doclib-cell-action">
          {runState ? (
            <button type="button" className="doclib-action" disabled>
              Generating
            </button>
          ) : (
            <button
              type="button"
              className={`doclib-action${d ? '' : ' is-generate'}`}
              disabled={busy || Boolean(block)}
              aria-label={`${d ? 'Regenerate' : 'Generate'} ${e.title}`}
              onClick={() => start([e])}
            >
              {d ? 'Regenerate' : 'Generate'}
            </button>
          )}
        </span>
        <span className="doclib-cell-menu">
          {d && menu && <RowMenu label={e.title} items={menu.items} note={menu.note} />}
        </span>
      </li>
    )
  }

  function renderSuperseded(d: DocumentSummary) {
    const menu = menuFor(d)
    return (
      <li key={d.id} className="doclib-row is-superseded">
        <span className="doclib-cell-tick" />
        <div className="doclib-cell-main">
          <div className="doclib-title-line">
            <h3 className="doclib-title-heading">
              <button type="button" className="doclib-title" onClick={() => onOpenDocument(d.id)}>
                {d.title}
              </button>
            </h3>
            <Flags d={d} />
          </div>
          <MetaLine parts={documentParts(d, supersededScopeLabel(d))} />
        </div>
        <span className="doclib-cell-status">
          <StatusPill status={d.lifecycle_status} />
        </span>
        <span className="doclib-cell-when">{updatedLabel(d)}</span>
        <span className="doclib-cell-action">
          <button
            type="button"
            className="doclib-action"
            aria-label={`Open ${d.title}`}
            onClick={() => onOpenDocument(d.id)}
          >
            Open
          </button>
        </span>
        <span className="doclib-cell-menu">
          <RowMenu label={d.title} items={menu.items} note={menu.note} />
        </span>
      </li>
    )
  }

  function renderGroup(group: CatalogueGroup) {
    const rows = group.entries.filter(shown)
    // Under a status filter a group with nothing to show is left out; the
    // note-only Standards group belongs to the unfiltered list.
    if (rows.length === 0 && (statusFilter || !group.note)) return null
    const open = !collapsed.has(group.type)
    const ready = group.entries.filter((e) => !e.document && !blockOf(e))
    const mapped = map?.generators[group.type]
    const uncovered =
      map && mapped?.mode === 'topic'
        ? map.controls.length - new Set(mapped.scopes.flatMap((s) => s.controls)).size
        : 0
    return (
      <section key={group.type} className="doclib-group" aria-label={group.label}>
        <div className="doclib-group-head">
          <button
            type="button"
            className="doclib-group-toggle"
            aria-expanded={open}
            onClick={() => toggle(collapsed, group.type, setCollapsed)}
          >
            <span className="doclib-caret" aria-hidden="true" />
            <span className="doclib-group-label">{group.label}</span>
            {group.entries.length > 0 && (
              <span className="doclib-group-count">
                {group.generated} of {group.entries.length} generated
              </span>
            )}
          </button>
          {ready.length > 0 && (
            <button
              type="button"
              className="btn-link doclib-group-generate"
              disabled={busy}
              aria-label={`Generate missing ${group.label} (${ready.length})`}
              onClick={() => start(ready)}
            >
              Generate missing ({ready.length})
            </button>
          )}
        </div>
        {open && group.note && <p className="doclib-note">{group.note}</p>}
        {open && uncovered > 0 && (
          <p className="doclib-note is-warning">
            {uncovered} in-scope control{uncovered === 1 ? ' has' : 's have'} no{' '}
            {mapped!.display_name.toLowerCase()} under this structure. Every in-scope control should be in
            one; search a control to check it, and report this if it persists.
          </p>
        )}
        {open && rows.length > 0 && <ul className="doclib-rows">{rows.map(renderEntry)}</ul>}
      </section>
    )
  }

  const documentKinds = map
    ? ['policy', 'standard', 'procedure']
        .filter((g) => (map.generators[g]?.scopes.length ?? 0) > 0)
        .map((g) => map.generators[g].display_name.toLowerCase())
    : []
  const structureDocuments = map
    ? Object.values(map.generators).reduce((n, g) => n + g.scopes.length, 0)
    : 0
  const kindsText =
    documentKinds.length > 1
      ? `${documentKinds.slice(0, -1).join(', ')} and ${documentKinds[documentKinds.length - 1]}`
      : documentKinds[0] ?? ''

  const loading = isLoading || generatorsLoading
  const nothingShown =
    !loading &&
    supersededShown.length === 0 &&
    catalogue.groups.every((g) => g.entries.filter(shown).length === 0 && (statusFilter || !g.note))

  return (
    <div className="doclib">
      {map && (
        <section className="doclib-structure" aria-label="Document structure">
          <div>
            <p className="doclib-eyebrow">Document structure</p>
            <h2>{map.profile_display_name}</h2>
            <p className="doclib-structure-summary">
              {plural(map.controls.length, 'in-scope control')} across {plural(map.domains.length, 'domain')},
              written into {structureDocuments} {kindsText} document{structureDocuments === 1 ? '' : 's'}.
              {map.fold_standards &&
                ' Standards are written into the policies rather than as separate documents.'}
            </p>
          </div>
          {onOpenSettings && (
            <button type="button" className="btn-secondary" onClick={onOpenSettings}>
              Change in Org Settings
            </button>
          )}
        </section>
      )}

      {!loading && total > 0 && (
        <div className="doclib-summary">
          <p className="doclib-summary-text">
            {profileName && <strong>{profileName} structure</strong>}
            {profileName && <span aria-hidden="true"> · </span>}
            {plural(total, 'document')}
            <span aria-hidden="true"> · </span>
            {generatedCount} generated
            <span aria-hidden="true"> · </span>
            {missing.length} not generated
          </p>
          {missing.length > 0 && (
            <button
              type="button"
              className="btn-primary"
              disabled={busy || missingReady.length === 0}
              onClick={() => start(missingReady)}
            >
              Generate missing ({missingReady.length})
            </button>
          )}
        </div>
      )}

      {/* Run status sits above the list so it stays visible while a run is
          live; it owns the polling and the library refresh at the end. */}
      <GenerationRunCard organizationId={organizationId} onOpenDocument={onOpenDocument} />

      <div className="doclib-toolbar">
        <div className="doclib-toolbar-row">
          <div className="doclib-filters" role="group" aria-label="Filter by status">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                className={`docs-list-filter-chip${statusFilter === f.value ? ' is-active' : ''}`}
                aria-pressed={statusFilter === f.value}
                onClick={() => setStatusFilter(f.value)}
              >
                {f.label}
                {!loading && <span className="doclib-filter-count">{counts[f.value] ?? 0}</span>}
              </button>
            ))}
          </div>
          <div className="doclib-search">
            <label htmlFor="doclib-search-input">Find a control</label>
            <input
              id="doclib-search-input"
              type="search"
              value={query}
              placeholder="Control ID, name or domain"
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
            />
          </div>
        </div>
        {selectedEntries.length > 0 && (
          <div className="doclib-selection" role="group" aria-label="Selected documents">
            <strong>{selectedEntries.length} selected</strong>
            <button
              type="button"
              className="btn-primary"
              disabled={busy}
              onClick={() => start(selectedEntries, force)}
            >
              {running ? 'Generation running…' : 'Generate selected'}
            </button>
            <label className="doclib-force">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
              <span>
                Regenerate even if nothing has changed
                <em>Without this, documents whose inputs are identical are left alone.</em>
              </span>
            </label>
            <button type="button" className="btn-link" onClick={() => setSelected(new Set())}>
              Clear
            </button>
          </div>
        )}
      </div>

      {needle ? (
        map ? (
          <ControlSearchResults
            map={map}
            query={query}
            generated={generatedByKey}
            onOpenDocument={onOpenDocument}
            onGenerate={(generator, scopeKey) => {
              const entry = catalogue.entries.find((e) => e.key === entryKey(generator, scopeKey))
              if (entry) start([entry])
            }}
            blockFor={(generator) => {
              const g = generators.find((x) => x.name === generator)
              return g ? generationBlock(g, settings) : 'This document cannot be generated here.'
            }}
            busy={busy}
            onClear={() => setQuery('')}
          />
        ) : (
          <p className="docs-list-loading">
            {mapFailed ? 'The document map could not be loaded.' : 'Loading the document map…'}
          </p>
        )
      ) : loading ? (
        <p className="docs-list-loading">Loading documents…</p>
      ) : (
        <>
          {generatedCount === 0 && catalogue.superseded.length === 0 && settings?.enabled && (
            <p className="doclib-note">
              Nothing generated yet. Generate a Statement of Applicability to start: it needs no AI and
              no additional licence position.
            </p>
          )}
          {catalogue.groups.map(renderGroup)}
          {supersededShown.length > 0 && (
            <section className="doclib-group is-superseded" aria-label="Superseded documents">
              <div className="doclib-group-head">
                <button
                  type="button"
                  className="doclib-group-toggle"
                  aria-expanded={!collapsed.has(SUPERSEDED)}
                  onClick={() => toggle(collapsed, SUPERSEDED, setCollapsed)}
                >
                  <span className="doclib-caret" aria-hidden="true" />
                  <span className="doclib-group-label">Superseded by a change of document structure</span>
                  <span className="doclib-group-count">
                    {supersededShown.length} kept. Read and export only.
                  </span>
                </button>
              </div>
              {!collapsed.has(SUPERSEDED) && (
                <ul className="doclib-rows">{supersededShown.map(renderSuperseded)}</ul>
              )}
            </section>
          )}
          {nothingShown && <p className="docs-list-loading">No documents match this filter.</p>}
        </>
      )}
    </div>
  )
}
