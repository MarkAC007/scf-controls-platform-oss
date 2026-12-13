// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Document reader — the default view of a generated document.
 *
 * A policy is written once and read many times: by a reviewer deciding whether
 * to approve it, by an auditor asking who approved it and against which
 * catalog version, by whoever has to live with it. Until now the only way to
 * see one in the app was the section editor, which shows a single section at a
 * time inside a code editor. That serves the author and nobody else — a
 * thirty-section policy could not be *read* in the tool that produced it.
 *
 * So reading is the default and editing is a mode you enter deliberately.
 *
 * Two things the reader must not lose from the editor:
 *
 *   - The merge state. The generator's changes, your preserved edits and the
 *     sections whose controls have left scope are the whole point of the
 *     three-layer merge. The backend wraps each section with its status, so
 *     here they appear in the document flow rather than only in an outline.
 *   - The lifecycle. For a compliance artifact the provenance *is* the
 *     credibility, so the stepper and the approval facts sit in the header
 *     rather than behind a History toggle.
 *
 * The merge state being *visible* was never enough on its own, though. A
 * conflict and a pending retirement each need an answer, and the reader now
 * carries the controls that give one — in the document flow, against the prose
 * they are about, and in a side-by-side diff for the reader who wants to see
 * both texts before choosing.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import DOMPurify from 'dompurify'
import { toast } from 'react-hot-toast'
import {
  LIFECYCLE_LABELS,
  SECTION_STATUS_LABELS,
  downloadDocument,
  getDocument,
  getDocumentHistory,
  previewDocument,
  type DocumentHistory,
  previewPublication,
  type DocumentSection,
  type ExportFormat,
  type LifecycleStatus,
} from '../../data/documentsApi'
import ExportMenu from './ExportMenu'
import LifecycleActions, {
  ReviewBanner,
  SignoffBlock,
  VersionSwitch,
  type ReaderView,
} from './LifecycleActions'
import LinkedEvidenceList from './LinkedEvidenceList'
import OutlineCount from './OutlineCount'
import SectionDecision from './SectionDecision'
import SectionDiff from './SectionDiff'
import { useResolveSection } from './useResolveSection'
import { docVersionLabel } from './docVersion'
import { DERIVATIVE_NOTE } from './libraryCatalogue'
import { keyEventBelongsToModal } from '../../hooks/useModalDismiss'

export interface DocumentReaderProps {
  organizationId: string
  documentId: string
  /**
   * Document title shown in the breadcrumb before the query resolves.
   * Falls back to the fetched doc.title once available.
   */
  documentTitle?: string
  /**
   * Pager position in the generated-docs list.
   *
   * null → total unknown (pager hidden, both buttons disabled)
   * { index: null, total } → doc not in current filter set, "— of N", both disabled
   * { index: number, total } → normal pager
   */
  position?: { index: number | null; total: number } | null
  /** Navigate to the previous document in the list. */
  onPrev?: () => void
  /** Navigate to the next document in the list. */
  onNext?: () => void
  onBack: () => void
  /** Enter the editor. The section id anchors it to what was being read. */
  onEdit: (sectionId: string | null) => void
}

/** @deprecated Use DocumentReaderProps */
type Props = DocumentReaderProps

/**
 * What the reader is allowed to render.
 *
 * The backend already refuses to emit raw HTML from document content — see
 * `_neutralise_raw_html` in renderer.py — and this is the second layer, because
 * one regression in a Markdown extension should not become a stored XSS in an
 * authenticated page. The list is exactly what our own fragment builder emits
 * plus what Markdown itself produces; anything else is a bug or an attack.
 *
 * `data-section-id` and `data-level` are not decoration: the scroll-spy and the
 * contents rail both query for them, so stripping data attributes wholesale —
 * as the two sibling sinks in this app do — would silently kill navigation.
 *
 * Nothing was added here for the decision controls or the table wrappers. Both
 * are built with `document.createElement` from this file and appended to the
 * already-sanitised tree, so they never pass through DOMPurify and must not be
 * allowed through it either: widening the allowlist to admit markup we generate
 * ourselves would widen it for the document content too.
 */
const READER_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    'section', 'div', 'p', 'span', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'strong', 'em', 'b', 'i', 'code', 'pre', 'blockquote', 'a',
  ],
  ALLOWED_ATTR: ['class', 'id', 'href', 'title', 'data-section-id', 'data-level'],
  ALLOW_DATA_ATTR: false,
}

/** The lifecycle in order. The stepper needs the sequence, not just the state. */
const LIFECYCLE_ORDER: LifecycleStatus[] = [
  'draft',
  'in_review',
  'approved',
  'published',
]

/** Statuses that always earn their chrome, however uniform the document is. */
const ALWAYS_FLAGGED = new Set(['conflict', 'pending_retirement'])

/**
 * The sign-off stages and what each is called on the page. "Prepared" is the
 * move into review: whoever sent the document for review prepared it.
 */
const SIGNOFF_STAGES: Array<{ status: LifecycleStatus; label: string }> = [
  { status: 'in_review', label: 'Prepared' },
  { status: 'approved', label: 'Approved' },
  { status: 'published', label: 'Published' },
]

interface SignoffRow {
  status: LifecycleStatus
  label: string
  actor: string | null
  at: string | null
}

/**
 * Who moved the document into each stage it has reached, and when.
 *
 * Only stages at or before the current one count: a document returned to draft
 * after an approval is no longer approved, and showing that old approval would
 * state something false about it. Within a stage the latest transition wins
 * (the history is oldest first), because a document can go round the cycle
 * more than once.
 */
function signoffRows(
  transitions: DocumentHistory['transitions'] | undefined,
  current: LifecycleStatus
): SignoffRow[] {
  if (!transitions?.length) return []
  const reached = LIFECYCLE_ORDER.indexOf(current)
  const rows: SignoffRow[] = []
  for (const stage of SIGNOFF_STAGES) {
    if (LIFECYCLE_ORDER.indexOf(stage.status) > reached) continue
    const latest = [...transitions].reverse().find((t) => t.to_status === stage.status)
    if (!latest) continue
    rows.push({
      status: stage.status,
      label: stage.label,
      actor: latest.actor_email,
      at: latest.created_at,
    })
  }
  return rows
}

/** "5 Dec", or "5 Dec 2025" when it was not this year. */
function shortDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

/**
 * The one-line sign-off summary for the masthead: "Approved by X, 5 Dec ·
 * Published 7 Dec". The publisher is named only when it is somebody other than
 * the approver. A document in review says who sent it there.
 */
function signoffSummary(rows: SignoffRow[], current: LifecycleStatus): string[] {
  const by = (status: LifecycleStatus) => rows.find((r) => r.status === status)
  const parts: string[] = []
  const prepared = by('in_review')
  const approved = by('approved')
  const published = by('published')
  if (current === 'in_review' && prepared) {
    parts.push(
      [`Sent for review${prepared.actor ? ` by ${prepared.actor}` : ''}`, shortDate(prepared.at)]
        .filter(Boolean)
        .join(', ')
    )
  }
  if (approved) {
    parts.push(
      [`Approved${approved.actor ? ` by ${approved.actor}` : ''}`, shortDate(approved.at)]
        .filter(Boolean)
        .join(', ')
    )
  }
  if (published) {
    const named = published.actor && published.actor !== approved?.actor
    parts.push(
      named
        ? [`Published by ${published.actor}`, shortDate(published.at)].filter(Boolean).join(', ')
        : `Published ${shortDate(published.at)}`.trim()
    )
  }
  return parts
}

/** True when the keyboard event target should suppress pager shortcuts. */
function isSuppressed(e: KeyboardEvent): boolean {
  // A key pressed in an open dialog is the dialog's, not the pager's.
  if (keyEventBelongsToModal(e)) return true
  const t = e.target
  if (!t || !(t instanceof Element)) return false
  const tag = (t as HTMLElement).tagName?.toLowerCase()
  if (!tag) return false
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if ((t as HTMLElement).isContentEditable) return true
  return false
}

export default function DocumentReader({
  organizationId,
  documentId,
  documentTitle,
  position = null,
  onPrev,
  onNext,
  onBack,
  onEdit,
}: Props) {
  const [activeSection, setActiveSection] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [showStaleReason, setShowStaleReason] = useState(false)
  const [diffSectionId, setDiffSectionId] = useState<string | null>(null)
  const [diffVersion, setDiffVersion] = useState<number | undefined>(undefined)
  /** Published | Draft while a published document is being reworked (#1404). */
  const [view, setView] = useState<ReaderView>('draft')
  /**
   * Where each in-flow decision control is portalled to. The document body is
   * server-rendered HTML injected as a string, so React cannot render into it
   * directly — but it can render *through* a node we append to it ourselves.
   * That keeps the buttons as ordinary React (state, mutation, disabled while
   * pending) instead of hand-wired DOM listeners, and leaves the sanitised
   * markup untouched.
   */
  const [decisionMounts, setDecisionMounts] = useState<Record<string, HTMLElement>>({})
  const bodyRef = useRef<HTMLDivElement>(null)
  const tocRef = useRef<HTMLUListElement>(null)

  // ── Pager keyboard shortcuts ─────────────────────────────────────────────
  // ArrowLeft/ArrowRight walk the document list; Esc closes the reader.
  // Suppressed when focus is in an interactive element (input/textarea/select/
  // contentEditable) and when a dropdown is open — same pattern as
  // ControlDetailPage.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent): void {
      // A popover in the masthead (Export, linked evidence) that has already
      // answered the key owns it.
      if (e.defaultPrevented) return
      if (isSuppressed(e)) return
      if (
        e.key === 'Escape' &&
        document.querySelector('.theme-menu-panel, .user-dropdown-menu')
      ) return

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        onPrev?.()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        onNext?.()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onBack()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onPrev, onNext, onBack])

  const { data: doc } = useQuery({
    queryKey: ['document', organizationId, documentId],
    queryFn: () => getDocument(organizationId, documentId),
  })

  // Only offer the published copy while there is one and a draft is open.
  const viewingPublication =
    view === 'published' &&
    !!doc?.live_publication &&
    doc.lifecycle_status !== 'published' &&
    !doc.showing_publication

  const { data: draftPreview, isLoading: draftLoading } = useQuery({
    queryKey: ['document-preview', organizationId, documentId],
    queryFn: () => previewDocument(organizationId, documentId),
    enabled: !viewingPublication,
  })
  const { data: pubPreview, isLoading: pubLoading } = useQuery({
    queryKey: ['publication-preview', organizationId, documentId],
    queryFn: () => previewPublication(organizationId, documentId, 'live'),
    enabled: viewingPublication,
  })
  const preview = viewingPublication ? pubPreview : draftPreview
  const previewLoading = viewingPublication ? pubLoading : draftLoading

  const { data: history } = useQuery({
    queryKey: ['document-history', organizationId, documentId],
    queryFn: () => getDocumentHistory(organizationId, documentId),
    // Always fetched: the masthead's sign-off line and the rail's Sign-off
    // block are built from the transitions, and the diff's version picker
    // from the versions. It is a small list.
  })

  const resolve = useResolveSection(organizationId, documentId)

  const ordered = useMemo(
    () => (doc ? [...doc.sections].sort((a, b) => a.ordinal - b.ordinal) : []),
    [doc]
  )

  /** The sections that need an answer, in document order. None on a published copy. */
  const actionable = useMemo(
    () =>
      viewingPublication
        ? []
        : ordered.filter(
            (s) => s.status === 'conflict' || s.status === 'pending_retirement'
          ),
    [ordered, viewingPublication]
  )

  // Scroll-spy. The rail is the only navigation for a document this long, so
  // it has to say where you are, not just where you could go. rootMargin
  // pulls the trigger line to the upper third: a heading counts as "current"
  // once it reaches reading position, not when it first peeks into view.
  useEffect(() => {
    const root = bodyRef.current
    if (!root || !preview) return
    const nodes = root.querySelectorAll<HTMLElement>('[data-section-id]')
    if (!nodes.length) return

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
        if (visible) {
          setActiveSection(visible.target.getAttribute('data-section-id'))
        }
      },
      // The page pane is the scroller, not the window — see the reader's
      // layout note in styles.css. Observing against the window here would
      // report every section as permanently visible.
      { root, rootMargin: '-12% 0px -72% 0px', threshold: 0 }
    )
    nodes.forEach((n) => observer.observe(n))
    return () => observer.disconnect()
  }, [preview])

  /**
   * Seed the anchor.
   *
   * `activeSection` used to stay null until the scroll-spy first fired, which
   * it does not do on a document short enough to fit without scrolling, or
   * before the observer's first callback. Pressing Edit in that window handed
   * the editor no anchor at all and it fell back to an ordinal, which is how a
   * blank editor happened. The top of the document is the honest answer to
   * "what am I reading" before anything has scrolled.
   */
  useEffect(() => {
    if (activeSection || !ordered.length) return
    setActiveSection(ordered[0].section_id)
  }, [ordered, activeSection])

  /**
   * Keep the active item in the contents rail visible.
   *
   * With seventy-one sections the rail is a scroll box several screens long, so
   * `is-active` was usually applied to something off-screen — correct and
   * useless. Only `scrollTop` on the rail itself is touched: `scrollIntoView`
   * would walk every scrollable ancestor including the reading pane, which is
   * what drives the scroll-spy, and the two would fight.
   */
  useEffect(() => {
    const list = tocRef.current
    if (!list || !activeSection) return
    const item = list.querySelector<HTMLElement>(
      `[data-toc-id="${CSS.escape(activeSection)}"]`
    )
    if (!item) return
    const listBox = list.getBoundingClientRect()
    const itemBox = item.getBoundingClientRect()
    if (itemBox.top < listBox.top) {
      list.scrollTop += itemBox.top - listBox.top
    } else if (itemBox.bottom > listBox.bottom) {
      list.scrollTop += itemBox.bottom - listBox.bottom
    }
  }, [activeSection])

  /**
   * Give wide tables their own scroll box.
   *
   * `markdown_to_reader_fragment` emits a bare `<table>` as a direct child of
   * the section — there is no wrapper to hang `overflow-x` on, and the SoA is
   * mostly six-column control tables. Without this the table either crams into
   * the prose measure or pushes the whole page sideways. The wrapper is created
   * here rather than in the renderer because the fragment is also what the PDF
   * export path renders, where a scroll box means nothing.
   */
  useEffect(() => {
    const root = bodyRef.current
    if (!root || !preview) return
    root.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
      if (table.parentElement?.classList.contains('doc-table-scroll')) return
      const wrap = document.createElement('div')
      wrap.className = 'doc-table-scroll'
      table.replaceWith(wrap)
      wrap.appendChild(table)
    })
  }, [preview])

  /**
   * Attach a portal host to every section that needs a decision.
   *
   * Re-runs whenever the preview HTML or the set of actionable sections
   * changes, which is exactly when the injected markup has been replaced and
   * the previous hosts are gone.
   */
  useEffect(() => {
    const root = bodyRef.current
    if (!root || !preview) {
      setDecisionMounts({})
      return
    }
    const next: Record<string, HTMLElement> = {}
    for (const section of actionable) {
      const host = root.querySelector<HTMLElement>(
        `[data-section-id="${CSS.escape(section.section_id)}"]`
      )
      if (!host) continue
      const mount = document.createElement('div')
      mount.className = 'doc-decision-mount'
      host.appendChild(mount)
      next[section.section_id] = mount
    }
    setDecisionMounts(next)
    return () => {
      Object.values(next).forEach((mount) => mount.remove())
    }
  }, [preview, actionable])

  function jumpTo(section: DocumentSection) {
    const target = bodyRef.current?.querySelector<HTMLElement>(
      `[data-section-id="${CSS.escape(section.section_id)}"]`
    )
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    setActiveSection(section.section_id)
  }

  function download(format: ExportFormat) {
    // The published copy when that is what is on screen (#1404).
    const name = doc?.title ?? 'document'
    const pending = viewingPublication
      ? downloadDocument(organizationId, documentId, format, name, 'live')
      : downloadDocument(organizationId, documentId, format, name)
    pending.catch((e: Error) => toast.error(e.message))
  }

  // ── Pager derived values (computed before the !doc guard so breadcrumb
  //    renders immediately, giving users context while the doc loads) ────────
  const isFirst = position === null || position.index === null || position.index === 0
  const isLast =
    position === null ||
    position.index === null ||
    position.index === position.total - 1
  // null → hidden; index null → "— of N documents"; normal → "k of N documents"
  const positionText =
    position === null
      ? null
      : position.index === null
        ? `— of ${position.total} documents`
        : `${position.index + 1} of ${position.total} documents`
  // Use the fetched title once available; fall back to the prop so the
  // masthead has a name while the query is in flight.
  const breadcrumbTitle = doc?.title ?? documentTitle

  // ── Back control and pager (rendered while loading too) ──────────────────
  // The breadcrumb bar used to be a row of its own above the masthead. It is
  // folded into the masthead now (#1401): the back control leads the title row
  // and the pager closes it, so the document keeps the 45px the bar cost.
  const backButton = (
    <button
      type="button"
      className="doc-reader-back-btn"
      onClick={onBack}
      aria-label="Back to Generated Documents"
      title="Back to Generated Documents (Esc)"
    >
      <svg
        className="doc-reader-back-icon"
        width="14"
        height="14"
        viewBox="0 0 14 14"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M9 2L4 7l5 5"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  )

  const pager = (
    <div className="doc-reader-pager">
      {positionText && <span className="doc-reader-position">{positionText}</span>}
      <div className="doc-reader-pager-buttons">
        <button
          type="button"
          className="doc-reader-pager-btn"
          onClick={onPrev}
          disabled={isFirst}
          aria-label="Previous document"
          title="Previous document (←)"
        >
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path
              d="M9 2L4 7l5 5"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          type="button"
          className="doc-reader-pager-btn"
          onClick={onNext}
          disabled={isLast}
          aria-label="Next document"
          title="Next document (→)"
        >
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path
              d="M5 2l5 5-5 5"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      </div>
    </div>
  )

  if (!doc) {
    return (
      <div className="doc-reader">
        <header className="doc-reader-head">
          <div className="doc-reader-head-top">
            {backButton}
            <div className="doc-reader-titleblock">
              <h1 className="doc-reader-title">{breadcrumbTitle}</h1>
            </div>
            {pager}
          </div>
        </header>
        <div className="doc-editor-loading-page">Loading document…</div>
      </div>
    )
  }

  const stageIndex = LIFECYCLE_ORDER.indexOf(doc.lifecycle_status)
  // Decisions write to the document, so they follow Edit: locked while an
  // approval request is open, and never offered on the published copy. A
  // published document is changed through Edit, which asks first (#1404).
  const decisionsLocked =
    viewingPublication ||
    doc.lifecycle_status === 'published' ||
    doc.available_actions?.can_edit === false
  const conflicts = ordered.filter((s) => s.status === 'conflict')
  // The backend counts these now. Prefer its number: it counts against the
  // stored rows, whereas filtering here counts whatever this client happens to
  // have cached. Fall back while an older backend is deployed.
  const retiringCount = doc.pending_retirement_count ?? ordered.filter(
    (s) => s.status === 'pending_retirement'
  ).length
  const retiring = ordered.filter((s) => s.status === 'pending_retirement')
  // Who signed it off and when -- exactly the question an auditor opens with.
  // Stated twice: as one line in the masthead and stage by stage at the foot
  // of the contents rail.
  const signoff = signoffRows(history?.transitions, doc.lifecycle_status)
  const signoffLine = signoffSummary(signoff, doc.lifecycle_status)
  const diffSection = ordered.find((s) => s.section_id === diffSectionId) ?? null

  /**
   * On a first generation every section is `new`, so forty "New" callouts and
   * forty badges say nothing that the version number in the masthead does not.
   * Status chrome is worth its space only when it distinguishes one section
   * from another — except for the two statuses that are a request for a
   * decision, which are never suppressed.
   */
  const uniformStatus =
    ordered.length > 1 && ordered.every((s) => s.status === ordered[0].status)
  const quietChrome = doc.generation_version === 1 || uniformStatus

  return (
    <div className="doc-reader">
      {/* Said before anything else: a superseded document reads like a current
          one, and an auditor or an approver must not mistake it for one. */}
      {doc.superseded && (
        <div className="doc-superseded-banner" role="status">
          <span className="doc-section-badge status-superseded">Superseded</span>
          <p>
            <strong>This document is no longer current.</strong>{' '}
            {doc.superseded_under && doc.superseded_by?.length ? (
              <>
                Superseded under the {doc.superseded_under} shape; now covered by{' '}
                {doc.superseded_by.map((s, i) => (
                  <span key={s.key}>
                    {i > 0 && (i === doc.superseded_by!.length - 1 ? ' and ' : ', ')}
                    <strong className="doc-superseded-successor">{s.title}</strong>
                  </span>
                ))}
                .
              </>
            ) : (
              <>It was produced under a document structure your organisation no longer uses.</>
            )}{' '}
            It is kept so you can read and export it, but it will not be
            regenerated.
          </p>
        </div>
      )}

      {doc.is_derivative && (
        <div className="doc-notice doc-notice-warning" role="status">
          {DERIVATIVE_NOTE}
        </div>
      )}

      {/* ── Masthead ─────────────────────────────────────────────────── */}
      {/* One compact block (#1401). Row one: back, title and status, actions,
          pager. Row two: the facts on one line and the lifecycle stepper.
          The provenance stays — for a compliance artefact it *is* the
          credibility — but it no longer costs the document half the screen. */}
      <header className="doc-reader-head">
        <div className="doc-reader-head-top">
          {backButton}
          <div className="doc-reader-titleblock">
            <h1 className="doc-reader-title">{doc.title}</h1>
            <span className={`doc-lifecycle-pill status-${doc.lifecycle_status}`}>
              {LIFECYCLE_LABELS[doc.lifecycle_status]}
            </span>
            {doc.superseded && (
              <span className="doc-section-badge status-superseded doc-reader-title-badge">
                Superseded
              </span>
            )}
          </div>
          <div className="doc-reader-actions">
            <LifecycleActions
              organizationId={organizationId}
              doc={doc}
              onEdit={() => onEdit(activeSection)}
            />
            <button
              type="button"
              className="btn-secondary"
              aria-expanded={showHistory}
              onClick={() => setShowHistory((v) => !v)}
            >
              History
            </button>
            <ExportMenu onExport={download} />
          </div>
          {pager}
        </div>

        <div className="doc-reader-meta">
          <div className="doc-reader-facts">
            <VersionSwitch doc={doc} view={view} onChange={setView} />
            <span>Version {docVersionLabel(doc.generation_version)}</span>
            {doc.catalog_version && <span>SCF {doc.catalog_version}</span>}
            <span>
              {doc.section_count} section{doc.section_count === 1 ? '' : 's'}
            </span>
            {signoffLine.map((part) => (
              <span key={part}>{part}</span>
            ))}
          </div>

          {/* The lifecycle, stated rather than hidden. */}
          <ol className="doc-lifecycle-steps" aria-label="Lifecycle">
            {LIFECYCLE_ORDER.map((stage, i) => (
              <li
                key={stage}
                className={`doc-lifecycle-step ${
                  i < stageIndex ? 'is-done' : ''
                } ${i === stageIndex ? 'is-current' : ''}`}
                aria-current={i === stageIndex ? 'step' : undefined}
              >
                <span className="doc-lifecycle-dot" aria-hidden="true" />
                <span className="doc-lifecycle-label">{LIFECYCLE_LABELS[stage]}</span>
              </li>
            ))}
          </ol>
        </div>
      </header>

      <ReviewBanner organizationId={organizationId} doc={doc} />

      {/* ── Status row ───────────────────────────────────────────────── */}
      {/* One slim row of chips where three stacked notices and the full
          linked-evidence list used to sit (#1401). Each chip states one thing;
          where there is something to do about it, the chip does it — the
          decision and retirement chips jump to the first section concerned,
          the evidence chip opens its panel. The long explanations moved to
          each chip's tooltip. The row is the evidence panel's positioning
          context, so the panel opens at its left edge. */}
      <div className="doc-reader-status" role="group" aria-label="Document status">
        {doc.is_stale &&
          (doc.stale_reason ? (
            <button
              type="button"
              className="doc-status-chip is-warning"
              title={doc.stale_reason}
              aria-expanded={showStaleReason}
              aria-controls="doc-stale-reason"
              onClick={() => setShowStaleReason((v) => !v)}
            >
              <span className="doc-status-dot" aria-hidden="true" />
              May be out of date
              <span className="doc-status-chip-caret" aria-hidden="true">▾</span>
            </button>
          ) : (
            <span className="doc-status-chip is-warning">
              <span className="doc-status-dot" aria-hidden="true" />
              May be out of date
            </span>
          ))}

        {conflicts.length > 0 && (
          <button
            type="button"
            className="doc-status-chip is-warning"
            title="Your text was kept, but it was written against an earlier scope, so it can contradict the rest of the document. Click to go to the first one."
            onClick={() => jumpTo(conflicts[0])}
          >
            <span className="doc-status-dot" aria-hidden="true" />
            {conflicts.length} section{conflicts.length === 1 ? '' : 's'}{' '}
            {conflicts.length === 1 ? 'needs' : 'need'} your decision
          </button>
        )}

        {retiringCount > 0 &&
          (retiring.length > 0 ? (
            <button
              type="button"
              className="doc-status-chip"
              title="The controls behind them have left scope. Nothing has been deleted. Click to go to the first one."
              onClick={() => jumpTo(retiring[0])}
            >
              <span className="doc-status-dot" aria-hidden="true" />
              {retiringCount} section{retiringCount === 1 ? '' : 's'} pending retirement
            </button>
          ) : (
            <span
              className="doc-status-chip"
              title="The controls behind them have left scope. Nothing has been deleted."
            >
              <span className="doc-status-dot" aria-hidden="true" />
              {retiringCount} section{retiringCount === 1 ? '' : 's'} pending retirement
            </span>
          ))}

        <LinkedEvidenceList organizationId={organizationId} documentId={documentId} />

        {doc.is_stale && doc.stale_reason && showStaleReason && (
          <p className="doc-reader-status-note" id="doc-stale-reason">
            {doc.stale_reason}
          </p>
        )}
      </div>

      {diffSection && (
        <SectionDiff
          organizationId={organizationId}
          documentId={documentId}
          section={diffSection}
          versions={history?.versions}
          version={diffVersion}
          onVersionChange={setDiffVersion}
          onClose={() => setDiffSectionId(null)}
          onResolve={(choice) => {
            resolve.mutate(
              { sectionId: diffSection.section_id, choice },
              { onSuccess: () => setDiffSectionId(null) }
            )
          }}
          pending={resolve.isPending}
          disabled={decisionsLocked}
        />
      )}

      {showHistory && history && (
        <div className="doc-history-panel">
          <h3>Lifecycle</h3>
          <ul className="doc-history-list">
            {history.transitions.map((t, i) => (
              <li key={i}>
                <span className="doc-history-when">
                  {t.created_at ? new Date(t.created_at).toLocaleString('en-GB') : '—'}
                </span>
                <span>
                  {t.from_status ? `${t.from_status} → ` : ''}
                  <strong>{t.to_status}</strong>
                  {t.actor_email && ` by ${t.actor_email}`}
                  {t.trigger !== 'manual' && ` (${t.trigger})`}
                </span>
                {t.reason && <em>{t.reason}</em>}
              </li>
            ))}
          </ul>
          <h3>Generated versions</h3>
          <ul className="doc-history-list">
            {history.versions.map((v) => (
              <li key={v.version}>
                <span className="doc-history-when">
                  {v.created_at ? new Date(v.created_at).toLocaleString('en-GB') : '—'}
                </span>
                <span>
                  v{docVersionLabel(v.version)}
                  {v.is_current && ' · current'}
                  {v.model_id && ` · ${v.model_id}`}
                </span>
                {/* What the generation changed, in the same slot the
                    transition list uses for its reason. Versions predating the
                    stored summary render nothing at all rather than a
                    reassuring "no changes" nobody measured. */}
                {v.change_description && <em>{v.change_description}</em>}
                {/* A version number is only useful if you can see what it
                    holds. With a section open for comparison this switches
                    which snapshot the diff is against. */}
                {diffSection && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setDiffVersion(v.version)}
                  >
                    Diff against v{docVersionLabel(v.version)}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="doc-reader-body">
        {/* ── Contents rail ───────────────────────────────────────────── */}
        <aside className="doc-reader-toc">
          <div className="doc-outline-head">
            <h3>Contents</h3>
            {/* Not `ordered.length`: that counts the rows the rail renders,
                retiring ghosts included, and so contradicted the masthead the
                moment `section_count` became operative-only. See OutlineCount. */}
            <OutlineCount
              sectionCount={doc.section_count}
              retiringCount={doc.pending_retirement_count}
            />
          </div>
          <ul className="doc-outline-list" ref={tocRef}>
            {ordered.map((s) => (
              <li key={s.section_id}>
                <button
                  type="button"
                  data-toc-id={s.section_id}
                  className={`doc-outline-item level-${s.heading_level} ${
                    s.section_id === activeSection ? 'is-active' : ''
                  } status-${s.status}`}
                  onClick={() => jumpTo(s)}
                >
                  <span className="doc-outline-label">{s.heading_text}</span>
                  {s.status !== 'unchanged' &&
                    (!quietChrome || ALWAYS_FLAGGED.has(s.status)) && (
                      <span className={`doc-section-badge status-${s.status}`}>
                        {SECTION_STATUS_LABELS[s.status]}
                      </span>
                    )}
                </button>
              </li>
            ))}
          </ul>
          <SignoffBlock doc={doc} view={viewingPublication ? 'published' : 'draft'} />
        </aside>

        {/* ── The document ────────────────────────────────────────────── */}
        <main className="doc-reader-page" ref={bodyRef}>
          {previewLoading && <p className="doc-empty">Rendering document…</p>}
          {preview && (
            <article
              className={`doc-reader-prose ${quietChrome ? 'is-quiet' : ''}`}
              dangerouslySetInnerHTML={{
                // Document content is Markdown written by a generator and then
                // edited by people, so it is untrusted on both counts. The
                // backend neutralises raw HTML at the Markdown boundary; this
                // allowlist is the second layer. See READER_SANITIZE_CONFIG.
                __html: DOMPurify.sanitize(preview.html, READER_SANITIZE_CONFIG),
              }}
            />
          )}
          {/* Decision controls, rendered through hosts appended to the
              sanitised markup above. Nothing here reaches DOMPurify. */}
          {actionable.map((section) =>
            decisionMounts[section.section_id]
              ? createPortal(
                  <SectionDecision
                    section={section}
                    pending={resolve.isPending}
                    disabled={decisionsLocked}
                    onResolve={(choice) =>
                      resolve.mutate({ sectionId: section.section_id, choice })
                    }
                    onCompare={() => {
                      setDiffSectionId(section.section_id)
                      setDiffVersion(undefined)
                    }}
                  />,
                  decisionMounts[section.section_id],
                  section.section_id
                )
              : null
          )}
        </main>
      </div>
    </div>
  )
}
