// SPDX-License-Identifier: AGPL-3.0-only
/** The class names the list rows and the board cards share, so a type or a due date reads the same in both. */
import type { DueTone } from '../../data/taskModel'
import type { StatusTone } from '../kit/statusTone'

/** Colour token class for priority text. */
export function priorityClass(priority: string): string {
  return `task-priority-${priority}`
}

/** Badge classes for a task type. */
export function typeClass(taskType: string): string {
  return `task-badge task-type-badge task-type-${taskType}`
}

/** The kit tone a task status is drawn in: in progress is blue, as on every board. */
const TASK_STATUS_TONE: Record<string, StatusTone> = {
  not_started: 'open',
  in_progress: 'progress',
  completed: 'done',
  wont_do: 'closed',
}

export function taskStatusTone(status: string): StatusTone {
  return TASK_STATUS_TONE[status] ?? 'open'
}

export const DUE_TONE_CLASS: Record<DueTone, string> = {
  overdue: 'task-due-overdue',
  soon: 'task-due-warning',
  later: 'task-due-ok',
  none: '',
}
