// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The question asked before a task with checklist steps unticked is completed,
 * from the task page, the list row, the board (drag or Move menu) and the bulk
 * bar. Decided 2026-12-04: completing with steps unticked warns, it does not
 * block, so the answer is "Complete anyway" or "Cancel", and Cancel leaves
 * every task as it was.
 *
 * The same modal pattern as Won't do: Tab stays inside it, Escape and a click
 * outside are Cancel, and focus starts on Cancel so a stray Enter changes
 * nothing. Won't do does not ask this: a task closed undone has no steps to
 * finish.
 */
import { useRef, type ReactNode } from 'react'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import { useModalDismiss } from '../../hooks/useModalDismiss'

export interface CompleteWithOpenStepsDialogProps {
  /** One task's title, or "5 tasks" for the bulk bar. */
  subject: ReactNode
  /**
   * One task: how many of its steps are unticked. Several: how many of the
   * tasks have a step unticked.
   */
  count: number
  /** Several tasks completed together (the bulk bar). */
  bulk?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

function stepsWord(count: number): string {
  return count === 1 ? '1 checklist step' : `${count} checklist steps`
}

export default function CompleteWithOpenStepsDialog({
  subject,
  count,
  bulk = false,
  busy = false,
  onConfirm,
  onCancel,
}: CompleteWithOpenStepsDialogProps) {
  const ref = useRef<HTMLDivElement>(null)
  useModalDismiss(!busy, onCancel)
  useFocusTrap(ref, true)

  return (
    <div className="modal-overlay" onClick={busy ? undefined : onCancel}>
      <div
        ref={ref}
        tabIndex={-1}
        className="modal-content tasks-open-steps-dialog"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-open-steps-title"
        aria-describedby="task-open-steps-description"
      >
        <div className="modal-header">
          <h2 id="task-open-steps-title">Complete with steps unticked?</h2>
          <button className="modal-close" onClick={onCancel} aria-label="Close" disabled={busy} type="button">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        <div className="modal-body">
          <p className="modal-description" id="task-open-steps-description">
            {bulk ? (
              <>
                {count === 1 ? '1 of the selected tasks has' : `${count} of the selected tasks have`}{' '}
                checklist steps not ticked. Complete <strong>{subject}</strong> anyway?
              </>
            ) : (
              <>
                <strong>{subject}</strong> has {stepsWord(count)} not ticked. Complete it anyway?
              </>
            )}
          </p>
        </div>
        <div className="modal-footer">
          <button className="btn-secondary" onClick={onCancel} disabled={busy} type="button" autoFocus>
            Cancel
          </button>
          <button className="btn-primary" onClick={onConfirm} disabled={busy} type="button">
            {busy ? 'Saving…' : 'Complete anyway'}
          </button>
        </div>
      </div>
    </div>
  )
}
