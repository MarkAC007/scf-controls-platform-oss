// SPDX-License-Identifier: AGPL-3.0-only
/**
 * taskHistory — a task's audit rows read back as the lines its Activity shows.
 *
 * The API stores each value JSON-encoded (a status as `"completed"`, a missing
 * team as `null`), so every case here feeds the encoded form the server writes.
 */
import { describe, expect, it } from 'vitest'

import type { AuditLogEntry } from '../../types'
import { TASK_AUDIT_ENTITY_TYPE, taskCreatedBy, taskHistory } from '../taskHistory'

const TASK_ID = '11111111-1111-1111-1111-111111111111'
const ADA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const SEC_OPS = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const IT_OPS = 'cccccccc-cccc-cccc-cccc-cccccccccccc'

const GRACE = '99999999-9999-9999-9999-999999999999'

const names = {
  user: (id: string) => ({ [ADA]: 'Ada Lovelace', [GRACE]: 'Grace Hopper' } as Record<string, string>)[id],
  team: (id: string) => ({ [SEC_OPS]: 'Security Operations', [IT_OPS]: 'IT Operations' } as Record<string, string>)[id],
}

let serial = 0
function row(over: Partial<AuditLogEntry>): AuditLogEntry {
  serial += 1
  return {
    id: `row-${serial}`,
    organization_id: 'org',
    entity_type: TASK_AUDIT_ENTITY_TYPE,
    entity_id: TASK_ID,
    action: 'update',
    changed_by_user_id: ADA,
    changed_by_email: 'ada@example.invalid',
    changed_at: '2026-12-04T10:00:00Z',
    ...over,
  }
}

const change = (field: string, from: unknown, to: unknown, over: Partial<AuditLogEntry> = {}) =>
  row({ field_name: field, old_value: JSON.stringify(from), new_value: JSON.stringify(to), ...over })

const task = { created_at: '2026-11-20T09:00:00Z', auto_generated: false }

const lines = (entries: AuditLogEntry[], t = task) =>
  taskHistory(entries, t, names).map(item => `${item.who} ${item.what}`)

describe('what each change reads as', () => {
  it('a status change names both statuses', () => {
    expect(lines([change('status', 'not_started', 'in_progress')])).toContain(
      'Ada Lovelace changed status from Not started to In progress',
    )
  })

  it('closing and reopening say so in plain words', () => {
    expect(lines([change('status', 'in_progress', 'completed')])).toContain('Ada Lovelace marked this task completed')
    expect(lines([change('status', 'in_progress', 'wont_do')])).toContain("Ada Lovelace marked this task won't do")
    expect(lines([change('status', 'completed', 'in_progress')])).toContain('Ada Lovelace reopened this task as In progress')
    expect(lines([change('status', 'wont_do', 'not_started')])).toContain('Ada Lovelace reopened this task as Not started')
  })

  it('a due date is printed as a calendar date, not shifted by the time zone', () => {
    expect(lines([change('due_date', '2026-11-10', '2026-11-17')])).toContain(
      'Ada Lovelace moved the due date from Nov 10, 2026 to Nov 17, 2026',
    )
  })

  it('a priority change names both priorities', () => {
    expect(lines([change('priority', 'medium', 'critical')])).toContain(
      'Ada Lovelace changed priority from Medium to Critical',
    )
  })

  it('a rename quotes both titles', () => {
    expect(lines([change('title', 'Collect logs', 'Collect firewall logs')])).toContain(
      'Ada Lovelace renamed this task from “Collect logs” to “Collect firewall logs”',
    )
  })

  it('a first title, where there was none, is not printed as a rename from nothing', () => {
    expect(lines([change('title', null, 'Collect firewall logs')])).toContain(
      'Ada Lovelace named this task “Collect firewall logs”',
    )
  })

  it('the owning team is named, set, changed and cleared', () => {
    expect(lines([change('owning_team_id', null, SEC_OPS)])).toContain(
      'Ada Lovelace set the owning team to Security Operations',
    )
    expect(lines([change('owning_team_id', SEC_OPS, IT_OPS)])).toContain(
      'Ada Lovelace changed the owning team from Security Operations to IT Operations',
    )
    expect(lines([change('owning_team_id', SEC_OPS, null)])).toContain(
      'Ada Lovelace cleared the owning team (was Security Operations)',
    )
  })

  it('a team that can no longer be named is still a readable line', () => {
    expect(lines([change('owning_team_id', null, 'dddddddd-dddd-dddd-dddd-dddddddddddd')])).toContain(
      'Ada Lovelace set the owning team to a team no longer listed',
    )
  })

  it('an assignee is assigned, changed and removed', () => {
    expect(lines([change('assigned_user_id', null, GRACE)])).toContain('Ada Lovelace assigned this task to Grace Hopper')
    expect(lines([change('assigned_user_id', GRACE, null)])).toContain('Ada Lovelace removed Grace Hopper as assignee')
    expect(lines([change('assigned_user_id', 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', GRACE)])).toContain(
      'Ada Lovelace reassigned this task from someone no longer listed to Grace Hopper',
    )
  })

  it('a person who names themselves took the task; nobody is said to assign a task to their own name', () => {
    expect(lines([change('assigned_user_id', null, ADA)])).toContain('Ada Lovelace took this task')
    expect(lines([change('assigned_user_id', GRACE, ADA)])).toContain('Ada Lovelace took this task over from Grace Hopper')
    expect(lines([change('assigned_user_id', ADA, null)])).toContain('Ada Lovelace gave this task back to its team')
  })

  it('a change by an API key is never read as the key taking the task', () => {
    const viaKey = change('assigned_user_id', null, ADA, { changed_by_user_id: null, changed_by_email: undefined, action_source: 'api_key' })
    expect(lines([viaKey])).toContain('An API key assigned this task to Ada Lovelace')
  })
})

describe('who', () => {
  it('prefers the member name, then the email the API sent', () => {
    const stranger = change('priority', 'low', 'high', {
      changed_by_user_id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', changed_by_email: 'grace@example.invalid',
    })
    expect(lines([stranger])).toContain('grace@example.invalid changed priority from Low to High')
  })

  it('a change with nobody named says what made it', () => {
    const viaKey = change('priority', 'low', 'high', { changed_by_user_id: null, changed_by_email: undefined, action_source: 'api_key' })
    const bySystem = change('priority', 'low', 'high', { changed_by_user_id: null, changed_by_email: undefined, action_source: 'system' })
    const unknown = change('priority', 'low', 'high', { changed_by_user_id: null, changed_by_email: undefined })
    expect(lines([viaKey])).toContain('An API key changed priority from Low to High')
    expect(lines([bySystem])).toContain('The system changed priority from Low to High')
    expect(lines([unknown])).toContain('Someone changed priority from Low to High')
  })

  it('a change made through the MCP server is marked', () => {
    const [item] = taskHistory([change('status', 'not_started', 'in_progress', { action_source: 'mcp' })], task, names)
    expect(item.via).toBe('MCP')
    const [plain] = taskHistory([change('status', 'not_started', 'in_progress', { action_source: 'ui' })], task, names)
    expect(plain.via).toBeUndefined()
  })
})

describe('creation', () => {
  const created = row({
    action: 'create', field_name: undefined, changed_at: '2026-11-20T09:00:01Z',
    new_value: JSON.stringify({ title: 'Collect logs', status: 'not_started' }),
  })

  it('the create row is the first event and names who made the task', () => {
    const items = taskHistory([created], task, names)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'created', who: 'Ada Lovelace', actorId: ADA, what: 'created this task', at: '2026-11-20T09:00:01Z',
    })
    expect(taskCreatedBy(items)).toBe('Ada Lovelace')
  })

  const createdFor = (assignee: string | null) => row({
    action: 'create', field_name: undefined, changed_at: '2026-11-20T09:00:01Z',
    new_value: JSON.stringify({ title: 'Collect logs', status: 'not_started', assigned_user_id: assignee }),
  })

  it('a task made for someone says who, in the creation line', () => {
    const [item] = taskHistory([createdFor(GRACE)], task, names)
    expect(item).toMatchObject({ kind: 'created', who: 'Ada Lovelace', what: 'created this task and assigned it to Grace Hopper' })
  })

  it('a task its maker kept says they took it', () => {
    const [item] = taskHistory([createdFor(ADA)], task, names)
    expect(item.what).toBe('created this task and took it')
  })

  it('a task made with nobody named, or for someone who can no longer be named, still reads', () => {
    expect(taskHistory([createdFor(null)], task, names)[0].what).toBe('created this task')
    expect(taskHistory([createdFor('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee')], task, names)[0].what)
      .toBe('created this task and assigned it to someone no longer listed')
  })

  it('a task with no create row (made before history was kept) still starts with its creation, with nobody named', () => {
    const items = taskHistory([change('status', 'not_started', 'in_progress')], task, names)
    const first = items[items.length - 1]
    expect(first).toMatchObject({ kind: 'created', who: '', what: 'Task created', at: '2026-11-20T09:00:00Z' })
    expect(taskCreatedBy(items)).toBeNull()
  })

  it('a generated task says the schedule made it', () => {
    const items = taskHistory([], { created_at: '2026-10-20T01:00:00Z', auto_generated: true }, names)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'created', who: 'Scheduler', what: 'created this task from the collection schedule' })
    expect(taskCreatedBy(items)).toBeNull()
  })

  it('a task with no creation time and no create row has no creation line', () => {
    expect(taskHistory([], { created_at: null, auto_generated: false }, names)).toEqual([])
  })
})

describe('what is left out, and the order', () => {
  it('rows that are not part of the history are dropped', () => {
    const entries = [
      row({ action: 'delete', field_name: undefined, old_value: '{}' }),
      change('description', 'a', 'b'),
      row({ action: 'update', field_name: undefined }),
      row({ entity_type: 'vendor', field_name: 'status', old_value: '"a"', new_value: '"b"' }),
    ]
    expect(taskHistory(entries, { created_at: null, auto_generated: false }, names)).toEqual([])
  })

  it('a value that is not valid JSON is shown as it came rather than dropped', () => {
    const odd = row({ field_name: 'status', old_value: 'not_started', new_value: 'in_progress' })
    expect(lines([odd])).toContain('Ada Lovelace changed status from Not started to In progress')
  })

  it('newest first; rows of one save keep a steady order', () => {
    const items = taskHistory([
      change('status', 'not_started', 'in_progress', { changed_at: '2026-11-28T10:00:00Z' }),
      change('due_date', '2026-11-10', '2026-11-17', { changed_at: '2026-11-09T10:00:00Z' }),
      change('priority', 'low', 'high', { changed_at: '2026-12-01T10:00:00Z' }),
      change('title', 'A', 'B', { changed_at: '2026-12-01T10:00:00Z' }),
    ], task, names)
    expect(items.map(item => item.kind)).toEqual(['priority', 'title', 'status', 'due_date', 'created'])
  })

  it('every item has an id that is its own', () => {
    const items = taskHistory([
      change('status', 'not_started', 'in_progress'), change('priority', 'low', 'high'),
    ], task, names)
    expect(new Set(items.map(item => item.id)).size).toBe(items.length)
  })
})
