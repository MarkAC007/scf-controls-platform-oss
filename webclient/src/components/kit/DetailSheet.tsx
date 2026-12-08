// SPDX-License-Identifier: AGPL-3.0-only
/**
 * DetailSheet — one record, opened in a slide-over from the right, over the board or list it
 * was opened from.
 *
 * The board behind is not squeezed or reflowed: the sheet is fixed to the viewport, about
 * 720px wide (the whole width under 600px), with a scrim over the rest. Mounted only while a
 * record is open; the screen decides which record and where its address lives.
 *
 * Header: the record's id (mono), its status, "k of N in view", ‹ › through the items the
 * screen is showing (filtered and sorted), ⤢ to the record's full page, ✕ to close.
 * Body: `lead` (the title block), then a main column and a properties column side by side;
 * below 600px of sheet they stack as lead, properties, main, so status and due date come
 * straight after the title, as on the full page.
 *
 * Keyboard and focus:
 *   - Focus moves into the sheet when it opens and Tab stays inside it (useFocusTrap).
 *   - Escape closes it, except from a dialog opened inside it (which useModalDismiss closes
 *     first) or a text being typed (a draft is not thrown away by a stray key).
 *   - ArrowLeft and ArrowRight step, unless focus is in a field or an inner dialog or menu.
 *   - On close, focus returns to `returnFocusTo()` when given and still on the page (the card
 *     or row of the record last shown), otherwise to whatever opened the sheet.
 *
 * role="dialog" aria-modal, labelled by the record's title (`titleId`) once it is drawn and
 * by `label` before. The slide-in is a keyframe animation that ends with no transform, so a
 * dialog opened inside the sheet is still placed against the viewport; reduced motion turns
 * it off.
 */
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import StatusPill from './StatusPill'
import type { StatusTone } from './statusTone'

export interface DetailSheetProps {
  /** The accessible name until the title is drawn (while loading, or when it failed). */
  label: string
  /** The id of the element holding the record's title; names the dialog once present. */
  titleId?: string
  /** The record's short id, shown in mono at the head (TSK-0142, DEF-12). */
  recordId?: ReactNode
  status?: { tone: StatusTone; label: string } | null
  /** Where the record sits among the items in view; null hides the count. index -1: not among them. */
  position?: { index: number; total: number } | null
  /** Step to the previous or next item in view. Absent: that button is disabled. */
  onPrev?: () => void
  onNext?: () => void
  /** Open the record as its full page (⤢). Absent: no button. */
  onExpand?: () => void
  onClose: () => void
  /** The record's own actions (complete, reopen, more), on the header's second line. */
  actions?: ReactNode
  /** Above both columns: chips and the title. */
  lead?: ReactNode
  main?: ReactNode
  /** The properties column. */
  aside?: ReactNode
  /** A body that is not two columns (loading, an error). Replaces lead, main and aside. */
  placeholder?: ReactNode
  /** Rendered inside the sheet, outside its scrolling body: the record's dialogs. */
  children?: ReactNode
  /** Extra classes on the panel, for a screen's own scoped rules. */
  className?: string
  returnFocusTo?: () => HTMLElement | null
}

const CHEVRON_LEFT = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M9 2L4 7l5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const CHEVRON_RIGHT = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M5 2l5 5-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const EXPAND = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M8.5 1.75h3.75V5.5M5.5 12.25H1.75V8.5M12.25 1.75 8 6M1.75 12.25 6 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const CLOSE = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
)

const INNER_DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]'

/** A key pressed in an inner dialog, menu or listbox belongs to it, not to the sheet. */
function belongsToInner(target: Element, panel: HTMLElement): boolean {
  const dialog = target.closest(INNER_DIALOG)
  if (dialog && dialog !== panel) return true
  if (target.closest('[role="menu"]')) return true
  return !!panel.querySelector('[role="listbox"]')
}

function isField(target: Element): boolean {
  const tag = target.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || (target as HTMLElement).isContentEditable
}

/** Somewhere text is typed: Escape there is the field's (or nobody's), never "throw it away". */
function isTyping(target: Element): boolean {
  const tag = target.tagName.toLowerCase()
  if (tag === 'textarea' || (target as HTMLElement).isContentEditable) return true
  if (tag !== 'input') return false
  const type = (target as HTMLInputElement).type
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(type)
}

export default function DetailSheet({
  label,
  titleId,
  recordId,
  status,
  position,
  onPrev,
  onNext,
  onExpand,
  onClose,
  actions,
  lead,
  main,
  aside,
  placeholder,
  children,
  className,
  returnFocusTo,
}: DetailSheetProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, true)

  // The page behind does not scroll under the scrim. Restored as it was, so a dialog that
  // locked it first, or unlocks after, is not undone.
  useEffect(() => {
    const before = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = before }
  }, [])

  // Declared after the trap, so its clean-up runs after the trap's: the record last shown
  // gets focus back in preference to whatever first opened the sheet.
  const returnRef = useRef(returnFocusTo)
  returnRef.current = returnFocusTo
  useEffect(() => {
    const panel = panelRef.current
    return () => {
      // StrictMode's simulated unmount leaves the panel on the page; that is not a close.
      if (!panel || panel.isConnected) return
      const target = returnRef.current?.()
      if (target && target.isConnected) target.focus()
    }
  }, [])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const panel = panelRef.current
    const target = e.target
    if (!panel || !(target instanceof Element) || e.defaultPrevented) return
    if (belongsToInner(target, panel)) return
    if (e.key === 'Escape') {
      if (isTyping(target)) return
      e.preventDefault()
      onClose()
      return
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    if (isField(target) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const step = e.key === 'ArrowLeft' ? onPrev : onNext
    if (!step) return
    e.preventDefault()
    step()
  }

  const positionText = position
    ? `${position.index >= 0 ? position.index + 1 : '—'} of ${position.total} in view`
    : null

  return (
    <>
      <div className="detail-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        className={`detail-sheet${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-label={titleId ? undefined : label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="detail-sheet-head">
          {recordId && <span className="detail-sheet-id">{recordId}</span>}
          {status && <StatusPill tone={status.tone} label={status.label} />}
          {positionText && <span className="detail-sheet-position" data-testid="detail-sheet-position">{positionText}</span>}
          <div className="detail-sheet-nav">
            <button type="button" className="detail-sheet-btn" aria-label="Previous" onClick={onPrev} disabled={!onPrev}>
              {CHEVRON_LEFT}
            </button>
            <button type="button" className="detail-sheet-btn" aria-label="Next" onClick={onNext} disabled={!onNext}>
              {CHEVRON_RIGHT}
            </button>
            {onExpand && (
              <button type="button" className="detail-sheet-btn" aria-label="Expand to full page" title="Open as a full page" onClick={onExpand}>
                {EXPAND}
              </button>
            )}
            <button type="button" className="detail-sheet-btn" aria-label="Close" onClick={onClose}>
              {CLOSE}
            </button>
          </div>
          {actions && <div className="detail-sheet-actions">{actions}</div>}
        </div>

        <div className="detail-sheet-body">
          {placeholder ?? (
            <div className="detail-sheet-grid">
              {lead && <div className="detail-sheet-lead">{lead}</div>}
              {aside && <div className="detail-sheet-aside">{aside}</div>}
              <div className="detail-sheet-main">{main}</div>
            </div>
          )}
        </div>

        {children}
      </div>
    </>
  )
}
