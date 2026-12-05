// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The rules behind the two ways of looking at tasks: the list grouped by how urgent each task
 * is, and the board with a column per status. Also the paging both use for a long group, and
 * the bookkeeping for a change made to several tasks at once.
 *
 * Kept apart from the screens so each rule is tested once, here, and the list and the board
 * cannot disagree about which group or column a task belongs in.
 */
import {
  TASK_STATUSES,
  getDaysUntilDue,
  isClosedStatus,
  taskErrorMessage,
  type TaskStatus,
} from './taskModel'

/* ── Grouping the list by urgency ─────────────────────────────────────────── */

export const URGENCY_GROUPS = ['overdue', 'week', 'later', 'closed'] as const
export type UrgencyGroup = (typeof URGENCY_GROUPS)[number]

export const URGENCY_LABELS: Record<UrgencyGroup, string> = {
  overdue: 'Overdue',
  week: 'Due this week',
  later: 'Later',
  closed: 'Closed',
}

/**
 * "This week" is today and the seven days after it: the same window in which the due text
 * turns amber ("Due in 5 days"), so a task in this group is always one that reads as soon.
 */
export const DUE_SOON_DAYS = 7

/**
 * The one group a task belongs to. Closed (completed or won't do) comes first: a closed task
 * is no longer due, however late it was. Otherwise the same overdue rule as the tiles.
 */
export function urgencyOf(task: { status: string; due_date?: string | null }): UrgencyGroup {
  if (isClosedStatus(task.status)) return 'closed'
  const days = getDaysUntilDue(task.due_date)
  if (days < 0) return 'overdue'
  if (days <= DUE_SOON_DAYS) return 'week'
  return 'later'
}

/** The four groups in reading order, each keeping the order its rows were given in. */
export function groupByUrgency<T extends { status: string; due_date?: string | null }>(
  rows: T[],
): { group: UrgencyGroup; rows: T[] }[] {
  const buckets: Record<UrgencyGroup, T[]> = { overdue: [], week: [], later: [], closed: [] }
  for (const row of rows) buckets[urgencyOf(row)].push(row)
  return URGENCY_GROUPS.map(group => ({ group, rows: buckets[group] }))
}

/* ── The board ────────────────────────────────────────────────────────────── */

/** One column per status the API knows, in the order work moves through them. */
export const BOARD_COLUMNS: readonly TaskStatus[] = TASK_STATUSES

/**
 * The board's columns. A status the board has no column for (an older or newer server) is shown
 * under Not started rather than dropped: a task that vanishes from the board is worse than one
 * in the wrong place, and its own page still says what the status is.
 */
export function groupByBoardColumn<T extends { status: string }>(rows: T[]): Record<TaskStatus, T[]> {
  const columns = Object.fromEntries(BOARD_COLUMNS.map(status => [status, [] as T[]])) as Record<TaskStatus, T[]>
  for (const row of rows) {
    const column = (BOARD_COLUMNS as readonly string[]).includes(row.status) ? (row.status as TaskStatus) : 'not_started'
    columns[column].push(row)
  }
  return columns
}

/**
 * Whether a card may be moved. A viewer's PATCH is refused by the API, so the board does not offer
 * it; a measurement task has no evidence-task status at all (it is done by logging a value).
 */
export function canMoveOnBoard(row: { measurement?: unknown }, canEdit: boolean): boolean {
  return canEdit && !row.measurement
}

/* ── Paging a long group ──────────────────────────────────────────────────── */

/**
 * How many rows a list group shows before "Show more". Paging, not windowing: the rows keep
 * their natural height (a phone row stacks, an opened row grows), and the browser's find, a screen
 * reader and print all see real rows. Twenty-five keeps the first screen of a 210-task organisation
 * to the urgent groups instead of one long scroll.
 */
export const LIST_PAGE_SIZE = 25

/**
 * How many cards a board column shows before "Show more". A card is about two and a half list rows
 * tall, so ten cards is a column of about one and a half screens: the board stays a view of the
 * flow across columns, not three long lists side by side.
 */
export const BOARD_PAGE_SIZE = 10

/**
 * The rows a group or column shows. `keep` names rows to show even past the page, in their place
 * in the order: a card just moved into a long column stays in sight rather than vanishing below
 * "Show more".
 */
export function pageOf<T>(rows: T[], limit: number, keep?: (row: T) => boolean): { rows: T[]; hidden: number } {
  if (rows.length <= limit) return { rows, hidden: 0 }
  const shown = keep ? rows.filter((row, i) => i < limit || keep(row)) : rows.slice(0, limit)
  return { rows: shown, hidden: rows.length - shown.length }
}

/* ── Changing several tasks at once ──────────────────────────────────────── */

export interface BulkOutcome<T> {
  item: T
  ok: boolean
  /** The reason to show a person, in the API's own words when it sent any. */
  error?: string
}

/**
 * Runs one call per item (the API has no bulk endpoint), a few at a time, and reports every item's
 * outcome in the order given. One failure does not stop the others: each task is its own change.
 */
export async function runBulk<T>(
  items: T[],
  worker: (item: T) => Promise<unknown>,
  limit = 4,
): Promise<BulkOutcome<T>[]> {
  const outcomes: BulkOutcome<T>[] = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const at = next++
      try {
        await worker(items[at])
        outcomes[at] = { item: items[at], ok: true }
      } catch (error) {
        outcomes[at] = { item: items[at], ok: false, error: taskErrorMessage(error, 'The task could not be changed.') }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane))
  return outcomes
}

/** The line that tells a person what a bulk change did. */
export function bulkSummary(done: number, failed: number, statusLabel: string): string {
  const label = statusLabel.toLowerCase()
  const total = done + failed
  const tasks = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`
  if (failed === 0) return `${tasks(done)} marked ${label}.`
  if (done === 0) return `None of the ${tasks(total)} could be changed.`
  return `${done} of ${tasks(total)} marked ${label}. ${failed} could not be changed.`
}
