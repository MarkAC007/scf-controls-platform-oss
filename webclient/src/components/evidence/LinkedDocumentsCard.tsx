// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState, type JSX } from 'react'
import { toast } from 'react-hot-toast'
import AppLink from '../AppLink'
import { docVersionLabel } from '../documents/docVersion'
import {
  LIFECYCLE_LABELS,
  SIGNED_OFF_STATUSES,
  type DocumentSummary,
  type LifecycleStatus,
} from '../../data/documentsApi'
import {
  DOCUMENT_TYPE_GROUPS,
  DOCUMENT_TYPE_LABELS,
  LINK_SOURCE_LABELS,
  type LinkedDocument,
  type SuggestedDocument,
} from '../../data/evidenceDocumentsApi'
import { useOrgDocuments } from '../../hooks/useCustomRiskLinks'
import { useDismissedLinkSuggestions } from '../../hooks/useDismissedLinkSuggestions'
import {
  useEvidenceDocumentSuggestions,
  useEvidenceDocuments,
  useLinkDocumentEvidence,
  useSetEvidenceDocuments,
} from '../../hooks/useEvidenceDocuments'
import { useOrgRoleState } from '../../hooks/useHasOrgRole'

interface Props {
  organizationId: string
  evidenceId: string
  /** No tracking record yet: nothing can be linked, and the card says why. */
  disabled: boolean
}

const STATUS_FILTERS: ReadonlyArray<['' | LifecycleStatus, string]> = [
  ['', 'All'],
  ['draft', LIFECYCLE_LABELS.draft],
  ['in_review', LIFECYCLE_LABELS.in_review],
  ['approved', LIFECYCLE_LABELS.approved],
  ['published', LIFECYCLE_LABELS.published],
]

const signedOff = (status: LifecycleStatus) => SIGNED_OFF_STATUSES.includes(status)
const typeLabel = (type: string) => DOCUMENT_TYPE_LABELS[type] ?? type

function StatusPill({ status }: { status: LifecycleStatus }) {
  return (
    <span className={`doc-lifecycle-pill status-${status}`}>
      {LIFECYCLE_LABELS[status] ?? status}
    </span>
  )
}

/** Up to three shared controls by name, then a count. */
function sharedLabel(controls: string[]): string {
  if (controls.length === 0) return ''
  const named = controls.slice(0, 3).join(', ')
  return controls.length > 3 ? `shares ${named} +${controls.length - 3}` : `shares ${named}`
}

/*
 * Documents the matching rule suggests for this item: written from a control
 * the catalogue maps the item to, scoped to a domain or topic, and not yet
 * linked. Link makes the link (recorded as "suggested"); Dismiss hides the
 * suggestion in this browser. Nothing is linked without a click.
 */
function SuggestedDocuments({
  organizationId,
  evidenceId,
}: {
  organizationId: string
  evidenceId: string
}): JSX.Element | null {
  const suggestions = useEvidenceDocumentSuggestions(organizationId, evidenceId)
  const { dismissed, dismiss } = useDismissedLinkSuggestions(organizationId, `evidence:${evidenceId}`)
  const link = useLinkDocumentEvidence(organizationId)
  const shown = (suggestions.data?.suggestions ?? []).filter(s => !dismissed.has(s.document_id))
  if (shown.length === 0) return null

  const confirm = (doc: SuggestedDocument) =>
    link.mutate(
      { documentId: doc.document_id, evidenceIds: [evidenceId] },
      {
        onSuccess: () => toast.success(`Linked ${doc.title}`),
        onError: (e: unknown) =>
          toast.error(e instanceof Error ? e.message : 'Could not link the document'),
      },
    )

  return (
    <div className="linked-docs-suggested" data-testid="evidence-linked-documents-suggested">
      <h5 className="evidence-task-section-title">Suggested</h5>
      <ul className="linked-docs-list">
        {shown.map(d => (
          <li key={d.document_id} className="linked-docs-row">
            <div className="linked-docs-row-text">
              <AppLink to={{ kind: 'document', id: d.document_id }} className="linked-docs-title">
                {d.title}
              </AppLink>
              <span className="linked-docs-sub">
                {typeLabel(d.document_type)}
                {d.domain_id && ` · ${d.domain_id}`}
                {d.shared_controls.length > 0 && ` · ${sharedLabel(d.shared_controls)}`}
              </span>
            </div>
            <StatusPill status={d.lifecycle_status} />
            <button
              type="button"
              className="btn-secondary btn-small"
              onClick={() => confirm(d)}
              disabled={link.isPending}
            >
              Link
            </button>
            <button
              type="button"
              className="linked-docs-dismiss"
              onClick={() => dismiss([d.document_id])}
              aria-label={`Dismiss the suggestion ${d.title}`}
            >
              Dismiss
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/*
 * The generated documents linked to one evidence item, each with its
 * lifecycle status as it is now. Any document of any type in any status can
 * be linked; one not yet approved or published says so on its row rather
 * than being kept out.
 */
export default function LinkedDocumentsCard({ organizationId, evidenceId, disabled }: Props): JSX.Element {
  const { allowed: canEdit } = useOrgRoleState(organizationId, 'editor')
  const linked = useEvidenceDocuments(disabled ? null : organizationId, evidenceId)
  const save = useSetEvidenceDocuments(organizationId, evidenceId)
  const [editing, setEditing] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | LifecycleStatus>('')
  const allDocs = useOrgDocuments(organizationId, editing)

  const documents = linked.data?.documents ?? []
  const linkedIds = useMemo(() => new Set(documents.map(d => d.document_id)), [documents])
  const notSignedOff = documents.filter(d => !signedOff(d.lifecycle_status)).length

  const startEditing = () => {
    setSelected(new Set(linkedIds))
    setSearch('')
    setStatusFilter('')
    setEditing(true)
  }

  const commit = (ids: string[], done?: () => void) => {
    save.mutate(ids, {
      onSuccess: () => done?.(),
      onError: (e: unknown) =>
        toast.error(e instanceof Error ? e.message : 'Could not save the linked documents'),
    })
  }

  const unlink = (doc: LinkedDocument) =>
    commit(documents.filter(d => d.document_id !== doc.document_id).map(d => d.document_id))

  const groups = useMemo(() => {
    const term = search.trim().toLowerCase()
    const shown = (allDocs.data ?? []).filter(
      (d: DocumentSummary) =>
        (!statusFilter || d.lifecycle_status === statusFilter) &&
        (!term || d.title.toLowerCase().includes(term) || (d.domain_id ?? '').toLowerCase().includes(term)),
    )
    const known = new Set(DOCUMENT_TYPE_GROUPS.map(([key]) => key))
    const ordered: Array<[string, string, DocumentSummary[]]> = DOCUMENT_TYPE_GROUPS.map(
      ([key, label]) => [key, label, shown.filter(d => d.document_type === key)],
    )
    const other = shown.filter(d => !known.has(d.document_type))
    if (other.length) ordered.push(['other', 'Other', other])
    return ordered
      .filter(([, , docs]) => docs.length > 0)
      .map(([key, label, docs]) => [key, label, [...docs].sort((a, b) => a.title.localeCompare(b.title))] as const)
  }, [allDocs.data, search, statusFilter])

  const added = [...selected].filter(id => !linkedIds.has(id)).length
  const removed = [...linkedIds].filter(id => !selected.has(id)).length

  const toggle = (id: string) =>
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div
      className={`detail-section-container evidence-task-list linked-docs-card ${disabled ? 'evidence-task-list-disabled' : ''}`}
      data-testid="evidence-linked-documents"
    >
      <div className="container-header">
        <span className="container-icon">{'📄'}</span>
        <span className="container-title">Linked Documents</span>
        <span className="container-count">{documents.length}</span>
        {canEdit && !editing && (
          <button className="linked-docs-edit-btn" onClick={startEditing} disabled={disabled || linked.isLoading}>
            + Link documents
          </button>
        )}
      </div>

      <div className="container-content">
        {disabled ? (
          <p className="evidence-task-empty">
            Save this evidence tracking to link documents.
          </p>
        ) : linked.isLoading ? (
          <div className="evidence-task-loading">Loading documents...</div>
        ) : linked.isError ? (
          <p className="evidence-task-empty">Could not load the linked documents.</p>
        ) : editing ? (
          <div className="linked-docs-picker">
            <div className="linked-docs-picker-filters">
              <input
                type="search"
                className="form-control linked-docs-search"
                placeholder="Search documents"
                aria-label="Search documents"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
              <div className="linked-docs-status-filter" role="group" aria-label="Status">
                {STATUS_FILTERS.map(([value, label]) => (
                  <button
                    key={value || 'all'}
                    type="button"
                    className={`linked-docs-filter-pill ${statusFilter === value ? 'is-active' : ''}`}
                    aria-pressed={statusFilter === value}
                    onClick={() => setStatusFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="linked-docs-picker-list">
              {allDocs.isLoading ? (
                <div className="evidence-task-loading">Loading documents...</div>
              ) : groups.length === 0 ? (
                <p className="evidence-task-empty">
                  {(allDocs.data ?? []).length === 0
                    ? 'No documents have been generated yet.'
                    : 'No document matches.'}
                </p>
              ) : (
                groups.map(([key, label, docs]) => (
                  <div key={key} className="linked-docs-group">
                    <h5 className="evidence-task-section-title">{label}</h5>
                    {docs.map(d => (
                      <label key={d.id} className="linked-docs-option">
                        <input
                          type="checkbox"
                          checked={selected.has(d.id)}
                          onChange={() => toggle(d.id)}
                        />
                        <span className="linked-docs-option-text">
                          <span className="linked-docs-title">{d.title}</span>
                          {d.domain_id && <span className="linked-docs-sub">{d.domain_id}</span>}
                        </span>
                        <StatusPill status={d.lifecycle_status} />
                      </label>
                    ))}
                  </div>
                ))
              )}
            </div>

            <div className="linked-docs-picker-foot">
              <span className="linked-docs-picker-count">
                {selected.size} selected
                {added > 0 && ` · ${added} added`}
                {removed > 0 && ` · ${removed} removed`}
              </span>
              <button
                type="button"
                className="btn-secondary btn-small"
                onClick={() => setEditing(false)}
                disabled={save.isPending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary btn-small"
                onClick={() => commit([...selected], () => setEditing(false))}
                disabled={save.isPending || (added === 0 && removed === 0)}
              >
                {save.isPending ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        ) : documents.length === 0 ? (
          <p className="evidence-task-empty">
            No documents linked yet.
            {canEdit && ' Link the procedures, policies or other generated documents this evidence relies on.'}
          </p>
        ) : (
          <>
            <ul className="linked-docs-list">
              {documents.map(d => (
                <li key={d.document_id} className="linked-docs-row">
                  <div className="linked-docs-row-text">
                    <AppLink to={{ kind: 'document', id: d.document_id }} className="linked-docs-title">
                      {d.title}
                    </AppLink>
                    <span className="linked-docs-sub">
                      {typeLabel(d.document_type)}
                      {d.generation_version > 0 && ` · v${docVersionLabel(d.generation_version)}`}
                      {` · ${LINK_SOURCE_LABELS[d.source] ?? d.source}`}
                      {!signedOff(d.lifecycle_status) && (
                        <span className="linked-docs-unsigned"> · Not signed off</span>
                      )}
                    </span>
                  </div>
                  <StatusPill status={d.lifecycle_status} />
                  {canEdit && (
                    <button
                      type="button"
                      className="linked-docs-unlink"
                      aria-label={`Unlink ${d.title}`}
                      title="Unlink"
                      onClick={() => unlink(d)}
                      disabled={save.isPending}
                    >
                      ×
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {notSignedOff > 0 && (
              <p className="linked-docs-note">
                {notSignedOff} of {documents.length} {notSignedOff === 1 ? 'is' : 'are'} not approved
                yet. They're listed with their status so nobody mistakes them for signed-off policy.
              </p>
            )}
          </>
        )}
        {canEdit && !disabled && !editing && !linked.isLoading && !linked.isError && (
          <SuggestedDocuments organizationId={organizationId} evidenceId={evidenceId} />
        )}
      </div>
    </div>
  )
}
