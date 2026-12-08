// SPDX-License-Identifier: AGPL-3.0-only
/**
 * deficiencyHistory — a deficiency's audit rows read back as the lines its Activity shows.
 *
 * The API audits a deficiency field by field: raising one writes a `create` row per tracked
 * field, all with one timestamp, and each later save writes an `update` row per field that
 * changed. The raise is read as one line, and of the changes only status, priority, due date,
 * owner and title are told; closing also writes the completion date, who closed it and the
 * retest note, which the status line already covers.
 */
import { formatAuditDate } from '../../utils/auditValue'
import type { AuditLogEntry } from '../../types'
import type { ThreadEvent } from '../ModernCommentThread'
import { PRIORITY_LABELS, STATUS_LABELS } from './deficiencyText'

export const DEFICIENCY_AUDIT_ENTITY_TYPE = 'deficiency'

/** The audit log stores values JSON-encoded. A value that is not JSON is kept as it came. */
function decode(raw: string | undefined | null): string {
  if (raw === undefined || raw === null) return ''
  try {
    const value = JSON.parse(raw)
    return value === null || value === undefined ? '' : String(value)
  } catch {
    return raw
  }
}

const label = (labels: Record<string, string>, value: string) => labels[value] ?? value

function actor(entry: AuditLogEntry, userName: (id: string) => string | undefined): string {
  if (entry.changed_by_user_id) return userName(entry.changed_by_user_id) || entry.changed_by_email || 'Someone'
  if (entry.action_source === 'api_key') return 'An API key'
  if (entry.action_source === 'system') return 'The system'
  return 'Someone'
}

function statusLine(from: string, to: string): string {
  if (to === 'completed') return 'completed this deficiency'
  if (to === 'cancelled') return 'cancelled this deficiency'
  if (from === 'completed' || from === 'cancelled') return `reopened this deficiency as ${label(STATUS_LABELS, to)}`
  return `moved this deficiency from ${label(STATUS_LABELS, from)} to ${label(STATUS_LABELS, to)}`
}

function changeLine(field: string, from: string, to: string, userName: (id: string) => string | undefined): string | null {
  const person = (id: string) => userName(id) || 'someone no longer listed'
  switch (field) {
    case 'status':
      return statusLine(from, to)
    case 'priority':
      return `changed priority from ${label(PRIORITY_LABELS, from)} to ${label(PRIORITY_LABELS, to)}`
    case 'due_date':
      if (!to) return `cleared the due date (was ${formatAuditDate(from)})`
      return from ? `moved the due date from ${formatAuditDate(from)} to ${formatAuditDate(to)}` : `set the due date to ${formatAuditDate(to)}`
    case 'owner_user_id':
      if (!to) return `removed ${person(from)} as owner`
      return from ? `changed the owner from ${person(from)} to ${person(to)}` : `made ${person(to)} the owner`
    case 'title':
      return from ? `renamed this deficiency from “${from}” to “${to}”` : null
    default:
      return null
  }
}

/** A deficiency's history as Activity lines, newest first. */
export function deficiencyHistory(
  entries: AuditLogEntry[],
  userName: (id: string) => string | undefined = () => undefined,
): ThreadEvent[] {
  const events: ThreadEvent[] = []
  const raised = new Set<string>()
  for (const entry of entries) {
    if (entry.entity_type !== DEFICIENCY_AUDIT_ENTITY_TYPE) continue
    const base = {
      at: entry.changed_at,
      who: actor(entry, userName),
      actorId: entry.changed_by_user_id,
      ...(entry.action_source === 'mcp' ? { via: 'MCP' } : {}),
    }
    if (entry.action === 'create') {
      // One line for the whole raise, however many fields it wrote.
      const key = entry.request_id || entry.changed_at
      if (raised.has(key)) continue
      raised.add(key)
      events.push({ ...base, id: `raised-${entry.id}`, what: 'raised this deficiency' })
      continue
    }
    if (entry.action !== 'update' || !entry.field_name) continue
    const what = changeLine(entry.field_name, decode(entry.old_value), decode(entry.new_value), userName)
    if (what) events.push({ ...base, id: entry.id, what })
  }
  return events.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
}
