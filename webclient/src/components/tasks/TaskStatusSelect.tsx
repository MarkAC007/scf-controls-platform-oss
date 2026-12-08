// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A task's status, changed where it is shown. A native select drawn as the status pill: the
 * keyboard, a screen reader and a phone's own picker all work without anything written here,
 * and the pill keeps the status tone the read-only StatusPill uses.
 *
 * While a change is saving it is marked busy rather than disabled: a disabled control drops the
 * keyboard's focus, and the person who just changed it is still on it. A change made meanwhile
 * is not taken (the select goes back to the status being saved).
 */
import { STATUS_LABELS, TASK_STATUSES } from '../../data/taskModel'
import { toneClass } from '../kit/statusTone'
import { taskStatusTone } from './taskClasses'

export interface TaskStatusSelectProps {
  title: string
  status: string
  disabled?: boolean
  onChange: (status: string) => void
}

export default function TaskStatusSelect({ title, status, disabled = false, onChange }: TaskStatusSelectProps) {
  return (
    <span className={`tasks-status-pill ${toneClass(taskStatusTone(status))}`}>
      <select
        className="tasks-status-select"
        value={status}
        aria-label={`Status of ${title}`}
        aria-disabled={disabled || undefined}
        onChange={e => { if (!disabled) onChange(e.target.value) }}
      >
        {TASK_STATUSES.map(value => (
          <option key={value} value={value}>{STATUS_LABELS[value]}</option>
        ))}
      </select>
      <svg className="tasks-status-pill-arrow" width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}
