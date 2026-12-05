// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The reason asked for before a task is closed as won't do, from the list row, the board or the
 * bulk bar. It is the task page's dialog in substance: the same title, field, wording and rule
 * (no reason, no change), so a task cannot be closed undone more easily from one screen than
 * another. The reason is kept with the task as its completion notes.
 *
 * It is modal: Tab stays inside it, and when it closes focus goes back to what opened it (the
 * row's status control, the card's Move button, the bulk bar's button).
 */
import { useRef, useState, type ReactNode } from 'react'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import { useModalDismiss } from '../../hooks/useModalDismiss'

export interface WontDoDialogProps {
  /** What is being closed: one task's title, or "3 tasks". */
  subject: ReactNode
  /** More than one task: the reason is kept with each of them. */
  plural?: boolean
  initialReason?: string
  busy?: boolean
  /** The API's refusal, shown in the dialog so the reason is not lost. */
  error?: string | null
  onConfirm: (reason: string) => void
  onCancel: () => void
}

export default function WontDoDialog({
  subject,
  plural = false,
  initialReason = '',
  busy = false,
  error = null,
  onConfirm,
  onCancel,
}: WontDoDialogProps) {
  const [reason, setReason] = useState(initialReason)
  const [missing, setMissing] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useModalDismiss(!busy, onCancel)
  useFocusTrap(ref, true)

  const confirm = () => {
    if (!reason.trim()) {
      setMissing(true)
      return
    }
    onConfirm(reason.trim())
  }
  const message = missing
    ? plural ? "Say why these tasks won't be done." : "Say why this task won't be done."
    : error

  return (
    <div className="modal-overlay" onClick={busy ? undefined : onCancel}>
      <div
        ref={ref}
        tabIndex={-1}
        className="modal-content tasks-wont-do-dialog"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-wont-do-title"
      >
        <div className="modal-header">
          <h2 id="task-wont-do-title">Mark as won&rsquo;t do</h2>
          <button className="modal-close" onClick={onCancel} aria-label="Close" disabled={busy} type="button">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        <div className="modal-body">
          <p className="modal-description">
            This closes <strong>{subject}</strong> without the work being done.{' '}
            {plural ? 'They stop' : 'It stops'} counting as open or overdue, and can be reopened later.
          </p>
          <label className="task-detail-prop-label" htmlFor="task-wont-do-reason">
            Reason (required)
          </label>
          <textarea
            id="task-wont-do-reason"
            className="task-detail-textarea"
            value={reason}
            onChange={e => { setReason(e.target.value); setMissing(false) }}
            placeholder={plural
              ? 'Why are these not being done? Kept with each task as its completion notes.'
              : 'Why is this not being done? Kept with the task as its completion notes.'}
            rows={4}
            autoFocus
            disabled={busy}
            aria-invalid={missing ? true : undefined}
            aria-describedby={message ? 'task-wont-do-error' : undefined}
          />
          {message && (
            <p className="task-detail-field-error" role="alert" id="task-wont-do-error">{message}</p>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn-secondary" onClick={onCancel} disabled={busy} type="button">
            Cancel
          </button>
          <button className="btn-primary" onClick={confirm} disabled={busy} type="button">
            {busy ? 'Saving…' : "Mark won't do"}
          </button>
        </div>
      </div>
    </div>
  )
}
