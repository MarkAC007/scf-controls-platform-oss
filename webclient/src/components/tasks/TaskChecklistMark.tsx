// SPDX-License-Identifier: AGPL-3.0-only
/**
 * "2/5": how far a task's checklist has got, under its title in the list and on
 * its board card. Nothing at all when the task has no steps. It is read as an
 * image with a label ("2 of 5 steps done"), not as a control.
 */
import { checklistMark, checklistMarkLabel, type ChecklistCounts } from '../../data/taskModel'

export default function TaskChecklistMark({ task }: { task: ChecklistCounts }) {
  const mark = checklistMark(task)
  if (!mark) return null
  const label = checklistMarkLabel(task)
  const complete = (Number(task.checklist_done) || 0) >= (Number(task.checklist_total) || 0)
  return (
    <span
      className={`tasks-checklist-mark${complete ? ' tasks-checklist-mark--complete' : ''}`}
      role="img"
      aria-label={label}
      title={label}
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <rect x="1.5" y="1.5" width="9" height="9" rx="2" stroke="currentColor" strokeWidth="1" />
        <path d="M3.8 6.1l1.5 1.5 2.9-3.1" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {mark}
    </span>
  )
}
