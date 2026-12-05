// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage → TaskDetailPage routing tests — Phase 4 Task 6
 *
 * The TasksPage now accepts taskItem + onTaskItemChange.
 * Row TITLE click → TaskDetailPage
 * The stage 1 expansion chevron is gone: the whole row opens the task's page
 *
 * Pins:
 *  - Default (taskItem null): list shows, title click calls onTaskItemChange(id)
 *  - taskItem set: TaskDetailPage shows
 *  - Title click, or a click on a plain part of the row, calls onTaskItemChange with the task id
 *  - Expansion chevron still toggles expansion (unchanged behavior)
 *  - Back in detail calls onTaskItemChange(null) → list visible
 */
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { TasksPage } from '../TasksPage'
import {
  apiClient,
  listTeamAssignments,
  listTeams,
  getOrgMemberSummaries,
} from '../../data/apiClient'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn() },
  listTeamAssignments: vi.fn(),
  listTeams: vi.fn(),
  getOrgMemberSummaries: vi.fn(),
}))

// The list asks the caller's role once, to decide whether write controls are drawn.
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: true, resolved: true }),
  useIsOrgEditor: () => true,
  useHasOrgRole: () => true,
}))

vi.mock('../ModernCommentThread', () => ({
  ModernCommentThread: ({ commentableId }: { commentableId: string }) => (
    <div data-testid={`comment-thread-${commentableId}`}>Comments</div>
  ),
}))

vi.mock('../TaskDetailPage', () => ({
  default: ({ taskId, onTaskItemChange, visibleTasks, listPosition }: {
    taskId: string
    onTaskItemChange: (id: string | null) => void
    visibleTasks: { id: string }[]
    listPosition: { index: number; total: number } | null
  }) => (
    <div data-testid={`task-detail-${taskId}`}>
      <button onClick={() => onTaskItemChange(null)}>Back to Tasks</button>
      <p data-testid="pager-position">{listPosition ? `${listPosition.index + 1} of ${listPosition.total}` : 'none'}</p>
      <p data-testid="pager-order">{visibleTasks.map(t => t.id).join(' ')}</p>
    </div>
  ),
}))

const mockApi = vi.mocked(apiClient)
const mockListTeams = vi.mocked(listTeams)
const mockListAssignments = vi.mocked(listTeamAssignments)
const mockMembers = vi.mocked(getOrgMemberSummaries)

const TASK_A = {
  id: 'task-col-1',
  evidence_tracking_id: 'tracking-a',
  evidence_id: 'EV-100',
  task_type: 'collection',
  title: 'Collect CloudTrail logs',
  description: 'Monthly export from AWS CloudTrail',
  priority: 'high',
  due_date: '2030-12-31',
  status: 'in_progress',
  assigned_user_id: 'u-1',
  owning_team_id: null,
  assigned_user: { id: 'u-1', email: 'alice@example.com', display_name: 'Alice Smith' },
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue([TASK_A])
  mockListTeams.mockResolvedValue([])
  mockListAssignments.mockResolvedValue({})
  mockMembers.mockResolvedValue([])
})

function renderPage(overrides?: Partial<Parameters<typeof TasksPage>[0]>) {
  return render(
    <TasksPage
      organizationId="org-1"
      onNavigateToEvidence={vi.fn()}
      taskItem={null}
      onTaskItemChange={vi.fn()}
      {...overrides}
    />
  )
}

describe('TasksPage — title click → detail routing', () => {
  it('list shows tasks when taskItem is null', async () => {
    await act(async () => { renderPage({ taskItem: null }) })
    expect(screen.getByText('Collect CloudTrail logs')).toBeInTheDocument()
    expect(screen.queryByTestId('task-detail-task-col-1')).not.toBeInTheDocument()
  })

  it('shows TaskDetailPage when taskItem is set', async () => {
    await act(async () => { renderPage({ taskItem: 'task-col-1' }) })
    expect(screen.getByTestId('task-detail-task-col-1')).toBeInTheDocument()
  })

  it('title click calls onTaskItemChange with the task id', async () => {
    const onTaskItemChange = vi.fn()
    await act(async () => { renderPage({ taskItem: null, onTaskItemChange }) })

    // Wait for tasks to load
    await screen.findByText('Collect CloudTrail logs')

    const titleBtn = screen.getByRole('button', { name: /collect cloudtrail logs/i })
    fireEvent.click(titleBtn)
    expect(onTaskItemChange).toHaveBeenCalledWith('task-col-1')
  })

  it('back in detail calls onTaskItemChange(null)', async () => {
    const onTaskItemChange = vi.fn()
    await act(async () => { renderPage({ taskItem: 'task-col-1', onTaskItemChange }) })

    fireEvent.click(screen.getByText('Back to Tasks'))
    expect(onTaskItemChange).toHaveBeenCalledWith(null)
  })

  it('the pager counts and steps through the tasks in the order the grouped list shows them', async () => {
    // By due date alone the closed task comes first; on screen it is last, in the Closed group.
    const at = (id: string, status: string, due: string) => ({ ...TASK_A, id, title: id, status, due_date: due })
    mockApi.get.mockResolvedValue([
      at('closed-early', 'completed', '2020-01-01'),
      at('overdue', 'not_started', '2021-01-01'),
      at('later', 'not_started', '2030-12-31'),
    ])
    await act(async () => { renderPage({ taskItem: 'overdue' }) })

    expect(screen.getByTestId('pager-position')).toHaveTextContent('1 of 3')
    expect(screen.getByTestId('pager-order')).toHaveTextContent('overdue later closed-early')
  })

  it('opened from the board, the pager steps through the board column by column', async () => {
    const at = (id: string, status: string, due: string) => ({ ...TASK_A, id, title: id, status, due_date: due })
    mockApi.get.mockResolvedValue([
      at('done', 'completed', '2020-01-01'),
      at('started-late', 'in_progress', '2021-01-01'),
      at('todo-later', 'not_started', '2030-12-31'),
    ])
    window.history.replaceState(null, '', '/?tab=tasks&view=board&task=started-late')
    try {
      await act(async () => { renderPage({ taskItem: 'started-late' }) })
      expect(screen.getByTestId('pager-position')).toHaveTextContent('2 of 3')
      expect(screen.getByTestId('pager-order')).toHaveTextContent('todo-later started-late done')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  it('a click on a plain part of the row opens the task page, not an expansion', async () => {
    const onTaskItemChange = vi.fn()
    await act(async () => { renderPage({ taskItem: null, onTaskItemChange }) })

    await screen.findByText('Collect CloudTrail logs')
    expect(screen.queryByRole('button', { name: /expand/i })).toBeNull()

    const row = screen.getByText('Collect CloudTrail logs').closest('[role="listitem"]') as HTMLElement
    await act(async () => { fireEvent.click(within(row).getByText('Dec 31, 2030')) })

    expect(onTaskItemChange).toHaveBeenCalledWith('task-col-1')
    expect(screen.queryByTestId('comment-thread-task-col-1')).not.toBeInTheDocument()
  })
})
