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
  type DocumentSection,
  type ExportFormat,
  type LifecycleStatus,
} from '../../data/documentsApi'
import LinkedEvidenceList from './LinkedEvidenceList'
import OutlineCount from './OutlineCount'
import SectionDecision from './SectionDecision'
import SectionDiff from './SectionDiff'
import { useResolveSection } from './useResolveSection'
import { docVersionLabel } from './docVersion'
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
  const [diffSectionId, setDiffSectionId] = useState<string | null>(null)
  const [diffVersion, setDiffVersion] = useState<number | undefined>(undefined)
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

  const { data: preview, isLoading: previewLoading } = useQuery({
    queryKey: ['document-preview', organizationId, documentId],
    queryFn: () => previewDocument(organizationId, documentId),
  })

  const { data: history } = useQuery({
    queryKey: ['document-history', organizationId, documentId],
    queryFn: () => getDocumentHistory(organizationId, documentId),
    // The diff's version picker is built from the same list, so it needs
    // history whether or not the panel happens to be open.
    enabled: showHistory || diffSectionId !== null,
  })

  const resolve = useResolveSection(organizationId, documentId)

  const ordered = useMemo(
    () => (doc ? [...doc.sections].sort((a, b) => a.ordinal - b.ordinal) : []),
    [doc]
  )

  /** The sections that need an answer, in document order. */
  const actionable = useMemo(
    () =>
      ordered.filter(
        (s) => s.status === 'conflict' || s.status === 'pending_retirement'
      ),
    [ordered]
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
    downloadDocument(organizationId, documentId, format, doc?.title ?? 'document').catch(
      (e: Error) => toast.error(e.message)
    )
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
  // Use the fetched title once available; fall back to the prop for instant
  // breadcrumb while the query is in-flight.
  const breadcrumbTitle = doc?.title ?? documentTitle

  // ── Breadcrumb bar (always rendered — even while loading) ─────────────────
  const breadcrumbBar = (
    <div className="doc-reader-breadcrumb">
      <button
        type="button"
        className="doc-reader-back-btn"
        onClick={onBack}
        aria-label="Back to Generated Documents"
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
        Generated Documents
      </button>
      <span className="doc-reader-breadcrumb-sep">/</span>
      <span className="doc-reader-breadcrumb-name">{breadcrumbTitle}</span>

      <div className="doc-reader-pager">
        {positionText && (
          <span className="doc-reader-position">{positionText}</span>
        )}
        <div className="doc-reader-pager-buttons">
          <button
            type="button"
            className="doc-reader-pager-btn"
            onClick={onPrev}
            disabled={isFirst}
            aria-label="Previous document"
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
    </div>
  )

  if (!doc) {
    return (
      <div className="doc-reader">
        {breadcrumbBar}
        <div className="doc-editor-loading-page">Loading document…</div>
      </div>
    )
  }

  const stageIndex = LIFECYCLE_ORDER.indexOf(doc.lifecycle_status)
  // A published document is the organisation's live policy. The editor already
  // refuses to write to one, but offering an Edit button that leads to a
  // read-only editor is a worse answer than saying why up front.
  const published = doc.lifecycle_status === 'published'
  const conflicts = ordered.filter((s) => s.status === 'conflict')
  // The backend counts these now. Prefer its number: it counts against the
  // stored rows, whereas filtering here counts whatever this client happens to
  // have cached. Fall back while an older backend is deployed.
  const retiringCount = doc.pending_retirement_count ?? ordered.filter(
    (s) => s.status === 'pending_retirement'
  ).length
  const retiring = ordered.filter((s) => s.status === 'pending_retirement')
  // The transition that moved it to its current state — who signed it off and
  // when. Exactly the question an auditor opens with.
  const signoff = history?.transitions.find(
    (t) => t.to_status === doc.lifecycle_status
  )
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
      {/* ── Breadcrumb + pager bar ────────────────────────────────────── */}
      {breadcrumbBar}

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
            regenerated. The current documents for these controls are on the
            Document map.
          </p>
        </div>
      )}

      {/* ── Masthead ─────────────────────────────────────────────────── */}
      {/* Compact on purpose. At 1280×800 the header, stepper and stacked
          notices used to take half the window and left the document itself in
          a letterbox. The provenance stays — for a compliance artefact it *is*
          the credibility — but the title shares the action row and the
          lifecycle shares the facts row instead of each claiming a line. */}
      <header className="doc-reader-head">
        <div className="doc-reader-head-top">
          <button type="button" className="btn-secondary" onClick={onBack}>
            ← All documents
          </button>
          <h1 className="doc-reader-title">
            {doc.title}
            {doc.superseded && (
              <span className="doc-section-badge status-superseded doc-reader-title-badge">
                Superseded
              </span>
            )}
          </h1>
          <div className="doc-reader-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={published}
              title={
                published
                  ? 'Published documents are read-only. Return this one to review to edit it.'
                  : undefined
              }
              onClick={() => onEdit(activeSection)}
            >
              Edit
            </button>
            <button type="button" className="btn-secondary" onClick={() => download('pdf')}>
              PDF
            </button>
            <button type="button" className="btn-secondary" onClick={() => download('docx')}>
              Word
            </button>
            <button type="button" className="btn-secondary" onClick={() => download('md')}>
              Markdown
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setShowHistory((v) => !v)}
            >
              History
            </button>
          </div>
        </div>

        <div className="doc-reader-meta">
          <div className="doc-reader-facts">
            <span>Version {docVersionLabel(doc.generation_version)}</span>
            {doc.catalog_version && <span>SCF {doc.catalog_version}</span>}
            <span>
              {doc.section_count} section{doc.section_count === 1 ? '' : 's'}
            </span>
            {signoff?.actor_email && (
              <span>
                {LIFECYCLE_LABELS[doc.lifecycle_status]} by {signoff.actor_email}
                {signoff.created_at &&
                  ` · ${new Date(signoff.created_at).toLocaleDateString('en-GB')}`}
              </span>
            )}
            {doc.is_stale && (
              <span className="doc-stale" title={doc.stale_reason ?? undefined}>
                May be out of date
                {doc.stale_reason ? ` — ${doc.stale_reason}` : ''}
              </span>
            )}
          </div>

          {/* The lifecycle, stated rather than hidden. */}
          <ol className="doc-lifecycle-steps">
            {LIFECYCLE_ORDER.map((stage, i) => (
              <li
                key={stage}
                className={`doc-lifecycle-step ${
                  i < stageIndex ? 'is-done' : ''
                } ${i === stageIndex ? 'is-current' : ''}`}
              >
                <span className="doc-lifecycle-dot" aria-hidden="true" />
                <span className="doc-lifecycle-label">{LIFECYCLE_LABELS[stage]}</span>
              </li>
            ))}
          </ol>
        </div>
      </header>

      {/* One strip rather than three stacked blocks. Each line is a statement
          and, where there is something to do about it, the control that does
          it — the banners used to describe a problem and then point at version
          history, which had no way to show what it was pointing at. */}
      {(published || conflicts.length > 0 || retiringCount > 0) && (
        <div className="doc-alerts">
          {published && (
            <p className="doc-alert">
              Published and read-only. Return it to review to make changes.
            </p>
          )}

          {conflicts.length > 0 && (
            <p className="doc-alert is-warning">
              <strong>
                {conflicts.length} section{conflicts.length === 1 ? '' : 's'}{' '}
                {conflicts.length === 1 ? 'needs' : 'need'} your decision.
              </strong>{' '}
              Your text was kept, but it was written against an earlier scope, so
              it can contradict the rest of the document.
              <button
                type="button"
                className="btn-secondary"
                onClick={() => jumpTo(conflicts[0])}
              >
                Review {conflicts.length} decision{conflicts.length === 1 ? '' : 's'}
              </button>
            </p>
          )}

          {retiringCount > 0 && (
            <p className="doc-alert">
              <strong>
                {retiringCount} section{retiringCount === 1 ? '' : 's'}{' '}
                {retiringCount === 1 ? 'is' : 'are'} pending retirement.
              </strong>{' '}
              The controls behind them have left scope. Nothing has been deleted.
              {retiring.length > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => jumpTo(retiring[0])}
                >
                  Review
                </button>
              )}
            </p>
          )}
        </div>
      )}

      <LinkedEvidenceList organizationId={organizationId} documentId={documentId} />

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
          disabled={published}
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
                    disabled={published}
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
