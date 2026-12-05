// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The task vocabulary and the rules every task screen shares.
 *
 * The list, the task page and the two task forms each used to carry their own
 * labels and their own "days until due" sum, and the two sums disagreed: the
 * list counted calendar days, the task page rounded hours up. One rule lives
 * here so a task cannot be overdue on one screen and due today on the other.
 */

export const TASK_STATUSES = ['not_started', 'in_progress', 'completed', 'wont_do'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const TASK_TYPES = ['feasibility', 'setup', 'collection', 'review', 'documentation', 'issue'] as const
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const

/**
 * "Measurement" is a client-side type: the rows come from the ISMS metrics
 * measurement-tasks call, and the evidence-tasks endpoint rejects it as `task_type`.
 */
export const MEASUREMENT_TYPE = 'measurement'

export const STATUS_LABELS: Record<string, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  completed: 'Completed',
  wont_do: "Won't do",
}

export const TASK_TYPE_LABELS: Record<string, string> = {
  feasibility: 'Feasibility',
  setup: 'Setup',
  collection: 'Collection',
  review: 'Review',
  documentation: 'Documentation',
  issue: 'Issue',
  [MEASUREMENT_TYPE]: 'Measurement',
}

export const PRIORITY_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  critical: 'Critical',
}

/** The API refuses a longer title (`max_length=255`); the forms stop the user there. */
export const TASK_TITLE_MAX = 255

/** Done, or deliberately not going to be done: nobody needs to act on it. */
export const CLOSED_TASK_STATUSES = ['completed', 'wont_do'] as const
export const isClosedStatus = (status: string): boolean =>
  (CLOSED_TASK_STATUSES as readonly string[]).includes(status)

/** Where "Reopen" puts a closed task: finished work resumes, work never begun starts over. */
export const reopenedStatus = (status: string): TaskStatus =>
  status === 'completed' ? 'in_progress' : 'not_started'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Whole calendar days from today to the due date: 0 today, negative once the day is over.
 * The due date is a calendar date, not an instant: only its YYYY-MM-DD part is read, and it is
 * counted against today's date on the viewer's calendar, so no time zone moves it a day.
 */
export function getDaysUntilDue(dueDate: string | null | undefined): number {
  if (!dueDate) return Number.NaN
  const [year, month, day] = dueDate.slice(0, 10).split('-').map(Number)
  const now = new Date()
  // Both dates as UTC midnights, so a daylight-saving change cannot make a day 23 or 25 hours.
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((Date.UTC(year, month - 1, day) - today) / DAY_MS)
}

/**
 * The one overdue rule, shared by the "Overdue" tile, the row flags and the task page: still
 * open and due strictly before today. A task due today is not overdue; the API filter says the same.
 */
export function isTaskOverdue(task: { due_date?: string | null; status: string }): boolean {
  return !isClosedStatus(task.status) && getDaysUntilDue(task.due_date) < 0
}

export type DueTone = 'overdue' | 'soon' | 'later' | 'none'

/**
 * How far off the due date is, in words: "3 days overdue", "Due today", "Due in 5 days".
 * Nothing for a closed task (it is no longer due) or a task with no date.
 */
export function dueText(daysUntilDue: number, closed: boolean): { text: string; tone: DueTone } {
  if (closed || Number.isNaN(daysUntilDue)) return { text: '', tone: 'none' }
  if (daysUntilDue < 0) {
    const late = Math.abs(daysUntilDue)
    return { text: `${late} ${late === 1 ? 'day' : 'days'} overdue`, tone: 'overdue' }
  }
  if (daysUntilDue === 0) return { text: 'Due today', tone: 'soon' }
  if (daysUntilDue === 1) return { text: 'Due tomorrow', tone: 'soon' }
  return { text: `Due in ${daysUntilDue} days`, tone: daysUntilDue <= 7 ? 'soon' : 'later' }
}

/**
 * A calendar date as the task screens print it (Dec 4, 2026, the style the rest of the app uses).
 * Only the YYYY-MM-DD part is read, so a date-only value is not shifted a day by the time zone.
 */
export function formatTaskDate(value: string | null | undefined): string {
  if (!value) return '—'
  const [year, month, day] = value.slice(0, 10).split('-').map(Number)
  if (!year || !month || !day) return value
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  })
}

/**
 * The day a moment (a timestamp such as created_at) fell on where the reader is, printed like
 * formatTaskDate. A moment has a time zone and a calendar date has none, so the two are read differently.
 */
export function formatTaskMoment(value: string | null | undefined): string {
  if (!value) return '—'
  const moment = new Date(value)
  if (Number.isNaN(moment.getTime())) return value
  return moment.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** A person as the API names them on a task. */
export interface TaskPerson {
  id?: string | null
  email?: string | null
  display_name?: string | null
}

/** The name a person is shown by: their display name, else their email. Empty when there is nobody. */
export function personName(person: TaskPerson | null | undefined): string {
  return (person?.display_name || person?.email || '').trim()
}

/** Up to two initials for a person's mark: "Ada Lovelace" is AL, "ada@example.org" is A. */
export function initialsOf(name: string): string {
  const words = name.split('@')[0].split(/[\s._-]+/).filter(Boolean)
  if (words.length === 0) return '?'
  const letters = words.length === 1 ? words[0].slice(0, 1) : words[0].slice(0, 1) + words[words.length - 1].slice(0, 1)
  return letters.toUpperCase()
}

export interface SearchableTask {
  /** The task's short id as it is shown, e.g. TSK-0142. */
  display_id?: string | null
  /** The person doing the task, when one is named. */
  assigned_user?: TaskPerson | null
  title?: string | null
  description?: string | null
  evidence_id?: string | null
  status: string
  priority?: string | null
  task_type: string
}

/**
 * True when every word of the query appears somewhere a person would look for it: the task's
 * short id, title, description, evidence id, and the status, priority, type, owning team and
 * assignee as they are shown.
 */
export function taskMatchesSearch(task: SearchableTask, query: string, teamName = ''): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [
    task.display_id,
    task.title,
    task.description,
    task.evidence_id,
    STATUS_LABELS[task.status] ?? task.status,
    task.priority ? PRIORITY_LABELS[task.priority] ?? task.priority : '',
    TASK_TYPE_LABELS[task.task_type] ?? task.task_type,
    teamName,
    personName(task.assigned_user),
  ].filter(Boolean).join(' \n ').toLowerCase()
  return words.every(word => haystack.includes(word))
}

export interface TaskStatusCounts {
  total: number
  not_started: number
  in_progress: number
  completed: number
  wont_do: number
  overdue: number
}

/** The tiles above the list. The four status counts always sum to `total`; `overdue` is a subset of the open ones. */
export function countTasksByStatus(rows: { status: string; due_date?: string | null }[]): TaskStatusCounts {
  const counts: TaskStatusCounts = { total: rows.length, not_started: 0, in_progress: 0, completed: 0, wont_do: 0, overdue: 0 }
  for (const row of rows) {
    if (row.status === 'not_started' || row.status === 'in_progress' || row.status === 'completed' || row.status === 'wont_do') {
      counts[row.status] += 1
    }
    if (isTaskOverdue(row)) counts.overdue += 1
  }
  return counts
}

// ─── Checklist steps ─────────────────────────────────────────────────────────

/** The most steps a task may have; the API refuses the next one. */
export const TASK_CHECKLIST_MAX = 50
/** The longest a step's text may be. Longer text is refused with a message, never cut. */
export const TASK_CHECKLIST_TEXT_MAX = 255

/** A task's step counts, as the list and the task page read them. Absent means none. */
export interface ChecklistCounts {
  checklist_total?: number | null
  checklist_done?: number | null
}

/** The steps not yet ticked. Never negative, whatever the counts say. */
export function uncheckedSteps(task: ChecklistCounts): number {
  const total = Number(task.checklist_total) || 0
  const done = Number(task.checklist_done) || 0
  return Math.max(0, total - done)
}

/** "2/5" for a row or a card; null when the task has no steps, so nothing is shown. */
export function checklistMark(task: ChecklistCounts): string | null {
  const total = Number(task.checklist_total) || 0
  if (total <= 0) return null
  return `${Math.min(Number(task.checklist_done) || 0, total)}/${total}`
}

/** "2 of 5 steps done", what the mark means, for its title and for a screen reader. */
export function checklistMarkLabel(task: ChecklistCounts): string {
  const total = Number(task.checklist_total) || 0
  const done = Math.min(Number(task.checklist_done) || 0, total)
  return `${done} of ${total} ${total === 1 ? 'step' : 'steps'} done`
}

/**
 * Whether moving a task to `status` should first ask "complete anyway?": only a
 * move to completed, from a task not already completed, with a step unticked.
 * Completing is never refused; this is the question before it.
 */
export function asksBeforeCompleting(task: ChecklistCounts & { status: string }, status: string): boolean {
  return status === 'completed' && task.status !== 'completed' && uncheckedSteps(task) > 0
}

/** Of the tasks about to be completed together, how many have a step unticked. */
export function countTasksWithUncheckedSteps(tasks: (ChecklistCounts & { status: string })[]): number {
  return tasks.filter(task => asksBeforeCompleting(task, 'completed')).length
}

/** The message to show a person when a task call fails: the API's own words when it sent any. */
export function taskErrorMessage(error: unknown, fallback: string): string {
  const status = (error as { status?: number } | null)?.status
  if (status === 403) return 'You do not have permission to change tasks in this organisation.'
  const message = error instanceof Error ? error.message.trim() : ''
  return message && !/^API Error: \d+/.test(message) ? message : fallback
}
