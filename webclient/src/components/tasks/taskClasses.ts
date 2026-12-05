// SPDX-License-Identifier: AGPL-3.0-only
/** The class names the list rows and the board cards share, so a type or a due date reads the same in both. */
import type { DueTone } from '../../data/taskModel'

/** Colour token class for priority text. */
export function priorityClass(priority: string): string {
  return `task-priority-${priority}`
}

/** Badge classes for a task type. */
export function typeClass(taskType: string): string {
  return `task-badge task-type-badge task-type-${taskType}`
}

/** Badge classes for a status shown read-only. */
export function statusBadgeClass(status: string): string {
  return `task-badge task-status-badge task-status-${status}`
}

export const DUE_TONE_CLASS: Record<DueTone, string> = {
  overdue: 'task-due-overdue',
  soon: 'task-due-warning',
  later: 'task-due-ok',
  none: '',
}
