// SPDX-License-Identifier: AGPL-3.0-only
/**
 * taskHistory — a task's audit rows read back as the lines its Activity shows.
 *
 * The API records a task's creation and each change of status, due date,
 * priority, title, owning team and assignee in the audit log, under one entity
 * type. This module turns those rows into "who, what, when" lines. It holds no
 * fetching and no markup, so the wording is tested on its own.
 */
import type { AuditLogEntry } from '../types'
import { PRIORITY_LABELS, STATUS_LABELS, formatTaskDate, isClosedStatus } from './taskModel'

/** The entity type every audit row about a task is filed under. */
export const TASK_AUDIT_ENTITY_TYPE = 'evidence_collection_task'

export type TaskHistoryKind =
  | 'created' | 'status' | 'due_date' | 'priority' | 'title' | 'owning_team' | 'assignee'

export interface TaskHistoryItem {
  id: string
  kind: TaskHistoryKind
  /** The moment it happened, as the API sent it. */
  at: string
  /** Who did it, ready to print. Empty when nobody can be named. */
  who: string
  /** The person's user id, when a person did it. */
  actorId?: string | null
  /** What happened. Reads on from `who`; stands alone when `who` is empty. */
  what: string
  /** Set when the change did not come from the web app (for now, "MCP"). */
  via?: string
}

/** Names the page already has, so ids in the rows can be printed as people and teams. */
export interface TaskHistoryNames {
  user?: (id: string) => string | undefined
  team?: (id: string) => string | undefined
}

/** The audit log stores values JSON-encoded. A value that is not JSON is kept as it came. */
function decode(raw: string | undefined | null): unknown {
  if (raw === undefined || raw === null) return null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value))

function actor(entry: AuditLogEntry, names: TaskHistoryNames): string {
  if (entry.changed_by_user_id) {
    return names.user?.(entry.changed_by_user_id) || entry.changed_by_email || 'Someone'
  }
  if (entry.action_source === 'api_key') return 'An API key'
  if (entry.action_source === 'system') return 'The system'
  return 'Someone'
}

function statusChange(from: string, to: string): string {
  if (to === 'completed') return 'marked this task completed'
  if (to === 'wont_do') return "marked this task won't do"
  if (isClosedStatus(from)) return `reopened this task as ${STATUS_LABELS[to] ?? to}`
  return `changed status from ${STATUS_LABELS[from] ?? from} to ${STATUS_LABELS[to] ?? to}`
}

function teamChange(from: string, to: string, names: TaskHistoryNames): string {
  const name = (id: string) => names.team?.(id) || 'a team no longer listed'
  if (!from) return `set the owning team to ${name(to)}`
  if (!to) return `cleared the owning team (was ${name(from)})`
  return `changed the owning team from ${name(from)} to ${name(to)}`
}

function assigneeChange(from: string, to: string, names: TaskHistoryNames, actorId?: string | null): string {
  const name = (id: string) => names.user?.(id) || 'someone no longer listed'
  // A person who names themselves is said to have taken the task, not to have assigned it to their own name.
  const self = (id: string) => !!actorId && id === String(actorId)
  if (!from) return self(to) ? 'took this task' : `assigned this task to ${name(to)}`
  if (!to) return self(from) ? 'gave this task back to its team' : `removed ${name(from)} as assignee`
  if (self(to)) return `took this task over from ${name(from)}`
  return `reassigned this task from ${name(from)} to ${name(to)}`
}

/** The creation line: who made the task and, when a person was named as it was made, for whom. */
function createdLine(entry: AuditLogEntry, names: TaskHistoryNames): string {
  const started = decode(entry.new_value)
  const assignee = started && typeof started === 'object'
    ? text((started as Record<string, unknown>).assigned_user_id)
    : ''
  if (!assignee) return 'created this task'
  if (entry.changed_by_user_id && assignee === String(entry.changed_by_user_id)) return 'created this task and took it'
  return `created this task and assigned it to ${names.user?.(assignee) || 'someone no longer listed'}`
}

/** What one changed field reads as, or null when the field is not part of the history. */
function describeChange(
  field: string, from: string, to: string, names: TaskHistoryNames, actorId?: string | null,
): { kind: TaskHistoryKind; what: string } | null {
  switch (field) {
    case 'status':
      return { kind: 'status', what: statusChange(from, to) }
    case 'due_date':
      return { kind: 'due_date', what: `moved the due date from ${formatTaskDate(from)} to ${formatTaskDate(to)}` }
    case 'priority':
      return { kind: 'priority', what: `changed priority from ${PRIORITY_LABELS[from] ?? from} to ${PRIORITY_LABELS[to] ?? to}` }
    case 'title':
      return {
        kind: 'title',
        what: from ? `renamed this task from “${from}” to “${to}”` : `named this task “${to}”`,
      }
    case 'owning_team_id':
      return { kind: 'owning_team', what: teamChange(from, to, names) }
    case 'assigned_user_id':
      return { kind: 'assignee', what: assigneeChange(from, to, names, actorId) }
    default:
      return null
  }
}

function itemFromEntry(entry: AuditLogEntry, names: TaskHistoryNames): TaskHistoryItem | null {
  if (entry.entity_type !== TASK_AUDIT_ENTITY_TYPE) return null
  const base = {
    id: entry.id,
    at: entry.changed_at,
    who: actor(entry, names),
    actorId: entry.changed_by_user_id,
    ...(entry.action_source === 'mcp' ? { via: 'MCP' } : {}),
  }
  if (entry.action === 'create') {
    return { ...base, kind: 'created', what: createdLine(entry, names) }
  }
  if (entry.action !== 'update' || !entry.field_name) return null
  const described = describeChange(
    entry.field_name, text(decode(entry.old_value)), text(decode(entry.new_value)), names,
    entry.changed_by_user_id,
  )
  return described ? { ...base, ...described } : null
}

/**
 * A task's history, newest first.
 *
 * A task with no creation row (one made before history was kept, or one the
 * nightly schedule generated) still ends with its creation, read from the task
 * itself: the schedule is named for a generated task, and nobody otherwise.
 */
export function taskHistory(
  entries: AuditLogEntry[],
  task: { created_at?: string | null; auto_generated?: boolean | null },
  names: TaskHistoryNames = {},
): TaskHistoryItem[] {
  const items = entries
    .map((entry, index) => ({ item: itemFromEntry(entry, names), index }))
    .filter((pair): pair is { item: TaskHistoryItem; index: number } => pair.item !== null)

  // Newest first. Rows written by one save share a timestamp, so they keep the order they came in.
  items.sort((a, b) => {
    const byTime = new Date(b.item.at).getTime() - new Date(a.item.at).getTime()
    return byTime !== 0 ? byTime : a.index - b.index
  })
  const history = items.map(pair => pair.item)

  if (!history.some(item => item.kind === 'created') && task.created_at) {
    history.push(task.auto_generated
      ? { id: 'created', kind: 'created', at: task.created_at, who: 'Scheduler', what: 'created this task from the collection schedule' }
      : { id: 'created', kind: 'created', at: task.created_at, who: '', what: 'Task created' })
  }
  return history
}

/** The person who made the task, when the history holds a creation row for it. */
export function taskCreatedBy(history: TaskHistoryItem[]): string | null {
  const created = history.find(item => item.kind === 'created')
  return created && created.id !== 'created' && created.who ? created.who : null
}
