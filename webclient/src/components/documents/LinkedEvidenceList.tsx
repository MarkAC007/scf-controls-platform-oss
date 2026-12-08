// SPDX-License-Identifier: AGPL-3.0-only
import {
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { toast } from 'react-hot-toast'
import AppLink from '../AppLink'
import type { SuggestedEvidence } from '../../data/evidenceDocumentsApi'
import { useDismissedLinkSuggestions } from '../../hooks/useDismissedLinkSuggestions'
import {
  useDocumentEvidence,
  useDocumentEvidenceSuggestions,
  useLinkDocumentEvidence,
} from '../../hooks/useEvidenceDocuments'
import { useOrgRoleState } from '../../hooks/useHasOrgRole'

interface Props {
  organizationId: string
  documentId: string
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/*
 * The tracked evidence items this document matches by the controls it was
 * written from and is not yet linked to, all ticked. One click links the
 * ticked ones (recorded as "suggested"); "Not now" sets them aside in this
 * browser. After a regeneration only items not yet linked are offered, and
 * nothing is ever unlinked here.
 */
function SuggestedEvidenceChecklist({
  organizationId,
  documentId,
  suggestions,
  linkedCount,
  onDismiss,
}: {
  organizationId: string
  documentId: string
  suggestions: SuggestedEvidence[]
  linkedCount: number
  onDismiss: (ids: string[]) => void
}): JSX.Element {
  const [unticked, setUnticked] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState(true)
  const link = useLinkDocumentEvidence(organizationId)
  const ticked = suggestions.filter(s => !unticked.has(s.evidence_id))

  const toggle = (id: string) =>
    setUnticked(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const confirm = () =>
    link.mutate(
      { documentId, evidenceIds: ticked.map(s => s.evidence_id) },
      {
        onSuccess: () => {
          toast.success(`Linked to ${plural(ticked.length, 'evidence item')}`)
          setUnticked(new Set())
        },
        onError: (e: unknown) =>
          toast.error(e instanceof Error ? e.message : 'Could not link the evidence items'),
      },
    )

  const lead =
    linkedCount > 0
      ? `Linked to ${plural(linkedCount, 'evidence item')}. ${suggestions.length} more match the controls this was written from.`
      : `${plural(suggestions.length, 'tracked evidence item')} ${suggestions.length === 1 ? 'matches' : 'match'} the controls this was written from.`

  return (
    <div className="doc-link-suggestions" data-testid="doc-link-suggestions">
      <div className="doc-link-suggestions-head">
        <p className="doc-link-suggestions-lead">
          <strong>{lead}</strong>{' '}
          {open && <span>Tick the ones it belongs to. Nothing is linked until you save.</span>}
        </p>
        <button
          type="button"
          className="btn-secondary btn-small"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
        >
          {open ? 'Hide' : 'Review links'}
        </button>
      </div>
      {open && (
        <>
          <div className="doc-link-suggestions-grid">
            {suggestions.map(s => (
              <label key={s.evidence_id} className="doc-link-suggestions-option">
                <input
                  type="checkbox"
                  checked={!unticked.has(s.evidence_id)}
                  onChange={() => toggle(s.evidence_id)}
                />
                <span className="doc-linked-evidence-id">{s.evidence_id}</span>
                <span className="doc-link-suggestions-title" title={s.title ?? undefined}>
                  {s.title ?? ''}
                </span>
              </label>
            ))}
          </div>
          <div className="doc-link-suggestions-foot">
            <button
              type="button"
              className="btn-secondary btn-small"
              onClick={() => onDismiss(suggestions.map(s => s.evidence_id))}
              disabled={link.isPending}
            >
              Not now
            </button>
            <button
              type="button"
              className="btn-primary btn-small"
              onClick={confirm}
              disabled={link.isPending || ticked.length === 0}
            >
              {link.isPending ? 'Linking...' : `Link ${plural(ticked.length, 'item')}`}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/*
 * The evidence items this document is linked to, and, for editors, the ones
 * it could be linked to. Links are removed on the evidence item; this is the
 * same relationship seen from the document's end.
 *
 * In the reader this is one chip in the status row, not a block (#1401). The
 * full chip list sat above the document and never scrolled away, so on a
 * document with fourteen links the text started two thirds of the way down
 * the screen. The chip says how many; the panel it opens holds everything the
 * block used to show -- the linked items with their links, and for an editor
 * the suggestions checklist with Link and Not now.
 *
 * The panel is a non-modal popover: Escape closes it and returns focus to the
 * chip, as does a press or a Tab anywhere outside it. It is positioned against
 * the nearest positioned ancestor (the reader's status row), so it opens at
 * the row's left edge whatever the chip's place in that row.
 */
export default function LinkedEvidenceList({ organizationId, documentId }: Props): JSX.Element | null {
  const { data, isLoading, isError } = useDocumentEvidence(organizationId, documentId)
  const { allowed: canEdit } = useOrgRoleState(organizationId, 'editor')
  const suggestions = useDocumentEvidenceSuggestions(organizationId, documentId, canEdit)
  const { dismissed, dismiss } = useDismissedLinkSuggestions(organizationId, `document:${documentId}`)
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    panelRef.current?.focus()
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])

  if (isLoading || isError || !data) return null
  const items = data.evidence
  const offered = canEdit
    ? (suggestions.data?.suggestions ?? []).filter(s => !dismissed.has(s.evidence_id))
    : []

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (!open) return
    if (event.key === 'Escape') {
      // Consumed: the reader closes itself on Escape, from `window`.
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      chipRef.current?.focus()
    }
  }

  const onBlur = (event: ReactFocusEvent) => {
    const next = event.relatedTarget as Node | null
    if (open && next && !wrapRef.current?.contains(next)) setOpen(false)
  }

  // The count is set apart (tabular figures) from the words, as in the mockup.
  const chipWords =
    items.length === 0
      ? 'No linked evidence'
      : `linked evidence item${items.length === 1 ? '' : 's'}`

  return (
    <span className="doc-evidence-pop" ref={wrapRef} onKeyDown={onKeyDown} onBlur={onBlur}>
      <button
        ref={chipRef}
        type="button"
        className={`doc-status-chip is-evidence${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-controls={open ? 'doc-linked-evidence-panel' : undefined}
        onClick={() => setOpen(v => !v)}
        data-testid="doc-linked-evidence-chip"
      >
        {items.length > 0 && (
          <>
            <span className="doc-status-chip-count">{items.length}</span>{' '}
          </>
        )}
        {chipWords}
        {offered.length > 0 && (
          <span className="doc-status-chip-extra"> · {offered.length} suggested</span>
        )}
        <span className="doc-status-chip-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          ref={panelRef}
          id="doc-linked-evidence-panel"
          className="doc-evidence-panel"
          role="dialog"
          aria-label="Linked evidence"
          tabIndex={-1}
        >
          <section className="doc-linked-evidence" aria-label="Linked evidence" data-testid="doc-linked-evidence">
            {offered.length > 0 ? (
              <SuggestedEvidenceChecklist
                // A fresh checklist (everything ticked) whenever the offered set changes.
                key={offered.map(s => s.evidence_id).join(',')}
                organizationId={organizationId}
                documentId={documentId}
                suggestions={offered}
                linkedCount={items.length}
                onDismiss={dismiss}
              />
            ) : (
              <p className="doc-linked-evidence-lead">
                {items.length === 0
                  ? 'Not linked to any evidence item. Link it from an evidence item’s Linked Documents card.'
                  : `Linked to ${plural(items.length, 'evidence item')}.`}
              </p>
            )}
            {items.length > 0 && (
              <ul className="doc-linked-evidence-list">
                {items.map(item => (
                  <li key={item.tracking_id}>
                    <AppLink to={{ kind: 'evidence', id: item.evidence_id }} className="doc-linked-evidence-chip">
                      <span className="doc-linked-evidence-id">{item.evidence_id}</span>
                      {item.title && <span className="doc-linked-evidence-title">{item.title}</span>}
                    </AppLink>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </span>
  )
}
