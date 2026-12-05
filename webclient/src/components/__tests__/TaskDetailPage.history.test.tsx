// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage — the task's history in its Activity.
 *
 * What these tests defend:
 *   - the page reads the audit log for this task and shows each row as a line
 *     among the comments, with the member's name rather than an id or email;
 *   - "Created … by …" names who made the task when the history says so;
 *   - a task with no creation row still shows when it was made, and a
 *     generated task says the schedule made it;
 *   - a change saved on the page appears in the activity without a reload;
 *   - a viewer sees the history; a failed read says so and leaves the comments.
 *
 * The comment thread is the real one: the history is drawn inside it.
 */
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import TaskDetailPage from '../TaskDetailPage'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('react-hot-toast', () => {
  const toast = Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() })
  return { default: toast, toast }
})

const role = vi.hoisted(() => ({ editor: true }))
vi.mock('../../hooks/useIsOrgAdmin', () => ({ useIsOrgAdmin: () => false }))
vi.mock('../../hooks/useHasOrgRole', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useHasOrgRole')>()),
  useOrgRoleState: () => ({ allowed: role.editor, resolved: true }),
}))
vi.mock('../../hooks/useTaskTeamOwnership', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useTaskTeamOwnership')>()),
  useTaskTeamOwnership: () => ({
    ownershipFor: () => ({ team: null, source: 'none' }),
    resolved: true,
    teams: [],
    error: null,
    loading: false,
  }),
}))
vi.mock('../../hooks/useOrgMemberTypes', () => ({
  useOrgMemberTypes: () => ({ memberTypeOf: () => undefined, loaded: true }),
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => ({ members: [], loaded: true, failed: false }),
}))
vi.mock('../TaskOwningTeamField', () => ({ default: () => null }))
vi.mock('../evidence/EvidenceFileUpload', () => ({ EvidenceFileUpload: () => null }))

import { apiClient } from '../../data/apiClient'
const mockApi = vi.mocked(apiClient)

const ADA = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', email: 'ada@example.invalid', display_name: 'Ada Lovelace' }
const SEC_OPS = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
const AUDIT_URL = '/organizations/org-1/audit-log?entity_type=evidence_collection_task&entity_id=task-001&limit=200'

const TASK = {
  id: 'task-001',
  evidence_tracking_id: 'et-a',
  evidence_id: 'E-0134',
  task_type: 'collection',
  title: 'Collect device inventory',
  description: 'Export the device list',
  priority: 'high',
  due_date: '2026-11-17',
  status: 'in_progress',
  assigned_user_id: null,
  owning_team_id: null,
  created_at: '2026-10-20T09:00:00Z',
  auto_generated: false,
  assigned_user: null,
}

let serial = 0
const row = (over: Record<string, unknown>) => ({
  id: `row-${++serial}`,
  organization_id: 'org-1',
  entity_type: 'evidence_collection_task',
  entity_id: 'task-001',
  action: 'update',
  changed_by_user_id: ADA.id,
  changed_by_email: ADA.email,
  changed_at: '2026-11-09T10:00:00Z',
  ...over,
})
const change = (field: string, from: unknown, to: unknown, at: string) =>
  row({ field_name: field, old_value: JSON.stringify(from), new_value: JSON.stringify(to), changed_at: at })

const CREATED = row({ action: 'create', changed_at: '2026-10-20T09:00:00Z', new_value: JSON.stringify({ title: TASK.title }) })
const HISTORY = [
  change('owning_team_id', null, SEC_OPS, '2026-11-29T10:00:00Z'),
  change('status', 'not_started', 'in_progress', '2026-11-28T10:00:00Z'),
  change('due_date', '2026-11-10', '2026-11-17', '2026-11-09T10:00:00Z'),
  CREATED,
]

/** What the API answers; a test changes these before it renders. */
const api = {
  task: TASK as Record<string, unknown>,
  audit: (): Promise<unknown> => Promise.resolve({ entries: HISTORY, total: HISTORY.length, offset: 0, limit: 200 }),
  comments: [] as unknown[],
}

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  api.task = TASK
  api.audit = () => Promise.resolve({ entries: HISTORY, total: HISTORY.length, offset: 0, limit: 200 })
  api.comments = []
  mockApi.get.mockImplementation((url: string) => {
    if (url.startsWith('/comments')) return Promise.resolve(api.comments)
    if (url.includes('/audit-log')) return api.audit()
    if (url.includes('/teams')) return Promise.resolve([{ id: SEC_OPS, name: 'Security Operations' }])
    if (url.includes('/members')) return Promise.resolve([{ user: ADA }])
    return Promise.resolve(api.task)
  })
  mockApi.patch.mockResolvedValue({})
})

async function renderPage() {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(
      <TaskDetailPage
        organizationId="org-1"
        taskId="task-001"
        visibleTasks={[api.task] as never}
        onTaskItemChange={vi.fn()}
        onNavigateToEvidence={vi.fn()}
      />,
    )
  })
  return result
}

const activity = () => document.querySelector('.task-detail-activity-section') as HTMLElement
const eventLines = () =>
  Array.from(activity().querySelectorAll('.comment-thread-event-line')).map(line =>
    (line.textContent || '').replace(/\s*(Just now|\d+[mhd] ago|[A-Z][a-z]{2} \d{1,2}, \d{4})$/, ''),
  )

describe('TaskDetailPage — history in the activity', () => {
  it('reads the audit log for this task and no other', async () => {
    await renderPage()
    expect(mockApi.get).toHaveBeenCalledWith(AUDIT_URL)
  })

  it('shows each change as a line, oldest first, naming the member and the team', async () => {
    await renderPage()
    await waitFor(() => expect(eventLines()).toHaveLength(4))
    expect(eventLines()).toEqual([
      'Ada Lovelace created this task',
      'Ada Lovelace moved the due date from Nov 10, 2026 to Nov 17, 2026',
      'Ada Lovelace changed status from Not started to In progress',
      'Ada Lovelace set the owning team to Security Operations',
    ])
    expect(activity()).not.toHaveTextContent(ADA.id)
    expect(activity()).not.toHaveTextContent(ADA.email)
    expect(activity()).not.toHaveTextContent(SEC_OPS)
  })

  it('puts the lines among the comments by time and leaves the comment count alone', async () => {
    api.comments = [{
      id: 'c-1', content: 'Two of three vendors have replied.', mentions: [], user: ADA,
      created_at: '2026-11-20T10:00:00Z', is_edited: false, edited_at: null,
    }]
    await renderPage()
    await screen.findByText('Two of three vendors have replied.')
    await waitFor(() => expect(eventLines()).toHaveLength(4))

    const kinds = Array.from(activity().querySelectorAll('.comment-thread-list > *')).map(node =>
      node.classList.contains('comment-thread-event') ? 'event' : 'comment',
    )
    expect(kinds).toEqual(['event', 'event', 'comment', 'event', 'event'])
    expect(within(activity()).getByRole('heading', { level: 4, name: 'Comments · 1' })).toBeInTheDocument()
  })

  it('says who created the task beside when', async () => {
    await renderPage()
    await waitFor(() => expect(document.querySelector('.task-detail-props-note')).toHaveTextContent(/by Ada Lovelace/))
    expect(document.querySelector('.task-detail-props-note')!.textContent!.replace(/\s+/g, ' ').trim())
      .toBe('Created Oct 20, 2026 by Ada Lovelace.')
  })

  it('a task with no creation row still shows when it was made, with nobody named', async () => {
    api.audit = () => Promise.resolve({ entries: HISTORY.filter(entry => entry !== CREATED), total: 3, offset: 0, limit: 200 })
    await renderPage()
    await waitFor(() => expect(eventLines()).toHaveLength(4))
    expect(eventLines()[0]).toBe('Task created')
    expect(document.querySelector('.task-detail-props-note')!.textContent!.replace(/\s+/g, ' ').trim())
      .toBe('Created Oct 20, 2026.')
  })

  it('a generated task says the schedule made it', async () => {
    api.task = { ...TASK, auto_generated: true }
    api.audit = () => Promise.resolve({ entries: [], total: 0, offset: 0, limit: 200 })
    await renderPage()
    await waitFor(() => expect(eventLines()).toEqual(['Scheduler created this task from the collection schedule']))
  })

  it('a change saved on the page appears in the activity without a reload', async () => {
    await renderPage()
    await waitFor(() => expect(eventLines()).toHaveLength(4))
    const readsBefore = mockApi.get.mock.calls.filter(([url]) => url === AUDIT_URL).length

    const saved = change('priority', 'high', 'critical', '2026-12-04T10:00:00Z')
    api.audit = () => Promise.resolve({ entries: [saved, ...HISTORY], total: 5, offset: 0, limit: 200 })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'critical' } })
    })

    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { priority: 'critical' })
    await waitFor(() => expect(eventLines()).toHaveLength(5))
    expect(eventLines()[4]).toBe('Ada Lovelace changed priority from High to Critical')
    expect(mockApi.get.mock.calls.filter(([url]) => url === AUDIT_URL).length).toBe(readsBefore + 1)
  })

  it('a refused change reads nothing again and adds no line', async () => {
    await renderPage()
    await waitFor(() => expect(eventLines()).toHaveLength(4))
    const readsBefore = mockApi.get.mock.calls.filter(([url]) => url === AUDIT_URL).length

    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('Not allowed'), { status: 403 }))
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'critical' } })
    })

    expect(mockApi.get.mock.calls.filter(([url]) => url === AUDIT_URL).length).toBe(readsBefore)
    expect(eventLines()).toHaveLength(4)
  })

  it('a viewer sees the history', async () => {
    role.editor = false
    await renderPage()
    await waitFor(() => expect(eventLines()).toHaveLength(4))
    expect(screen.queryByLabelText('Priority')).toBeNull()
  })

  it('a failed read says so, keeps the comments and still shows when the task was made', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    api.audit = () => Promise.reject(new Error('boom'))
    api.comments = [{
      id: 'c-1', content: 'Still here.', mentions: [], user: ADA,
      created_at: '2026-11-20T10:00:00Z', is_edited: false, edited_at: null,
    }]
    await renderPage()

    expect(await screen.findByText(/history of changes could not be loaded/i)).toBeInTheDocument()
    expect(screen.getByText('Still here.')).toBeInTheDocument()
    expect(eventLines()).toEqual(['Task created'])
    quiet.mockRestore()
  })
})
