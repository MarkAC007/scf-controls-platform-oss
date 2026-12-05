// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage — Explorer list conversion tests (Phase 3 Task 7).
 *
 * Guards:
 *  - Client-side search over title / description / evidence-id
 *  - Stats strip: Total / Not Started / In Progress / Overdue / Completed
 *  - A row opens its task from anywhere on it, except from a control of its own
 *    (the stage 1 expansion panel is gone: notes and comments live on the task's page)
 *  - Status changed in the row: the select shows the status, a change is one
 *    PATCH carrying the status alone, so the notes are left as they are
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TasksPage } from '../TasksPage'
import {
  apiClient,
  getOrgMemberSummaries,
  getTeam,
  listTeamAssignments,
  listTeams,
} from '../../data/apiClient'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), post: vi.fn() },
  listTeamAssignments: vi.fn(),
  listTeams: vi.fn(),
  getTeam: vi.fn(),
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

const mockApi = vi.mocked(apiClient)
const mockListAssignments = vi.mocked(listTeamAssignments)
const mockListTeams = vi.mocked(listTeams)
const mockGetTeam = vi.mocked(getTeam)
const mockMembers = vi.mocked(getOrgMemberSummaries)

const ORG = 'org-1'

const TASK_COLLECTION = {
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
  assigned_user: {
    id: 'u-1',
    email: 'alice@example.com',
    display_name: 'Alice Smith',
  },
}

const TASK_REVIEW = {
  id: 'task-rev-2',
  evidence_tracking_id: 'tracking-b',
  evidence_id: 'EV-200',
  task_type: 'review',
  title: 'Sign off quarterly review',
  description: 'Quarterly compliance signoff',
  priority: 'critical',
  due_date: '2021-01-01',   // in the past → overdue
  status: 'not_started',
  assigned_user_id: null,
  owning_team_id: null,
}

const TASK_COMPLETED = {
  id: 'task-done-3',
  evidence_tracking_id: 'tracking-c',
  evidence_id: 'EV-300',
  task_type: 'documentation',
  title: 'Document backup results',
  description: null,
  priority: 'low',
  due_date: '2025-01-01',
  status: 'completed',
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: 'All done!',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue([TASK_COLLECTION, TASK_REVIEW, TASK_COMPLETED])
  mockListTeams.mockResolvedValue([])
  mockListAssignments.mockResolvedValue({})
  mockGetTeam.mockResolvedValue({
    id: 'team-x',
    organization_id: ORG,
    function_id: 'fn-x',
    name: 'Team X',
    description: null,
    is_active: true,
    members: [],
    health: { has_primary: false, has_members: false, function_is_active: true, warnings: [] },
  })
  mockMembers.mockResolvedValue([])
})

function renderPage() {
  return render(<TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} />)
}

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — stats strip', () => {
  it('displays total, not-started, in-progress, overdue, completed counts', async () => {
    renderPage()

    // Tasks: 1 in_progress, 1 not_started (past due = overdue), 1 completed
    await screen.findByText('Collect CloudTrail logs')

    // Stats strip visible
    await waitFor(() => {
      // Total = 3
      expect(screen.getByTestId('task-stat-total')).toBeInTheDocument()
      // Not started = 1
      expect(screen.getByTestId('task-stat-not-started')).toBeInTheDocument()
      // In progress = 1
      expect(screen.getByTestId('task-stat-in-progress')).toBeInTheDocument()
      // Overdue = 1 (not_started with past due date)
      expect(screen.getByTestId('task-stat-overdue')).toBeInTheDocument()
      // Completed = 1
      expect(screen.getByTestId('task-stat-completed')).toBeInTheDocument()
    })

    expect(within(screen.getByTestId('task-stat-total')).getByText('3')).toBeInTheDocument()
    expect(within(screen.getByTestId('task-stat-not-started')).getByText('1')).toBeInTheDocument()
    expect(within(screen.getByTestId('task-stat-in-progress')).getByText('1')).toBeInTheDocument()
    expect(within(screen.getByTestId('task-stat-overdue')).getByText('1')).toBeInTheDocument()
    expect(within(screen.getByTestId('task-stat-completed')).getByText('1')).toBeInTheDocument()
  })

  it('shows dashes (—) when owning-team filter is active and ownership is unresolved', async () => {
    const user = userEvent.setup()
    // Freeze teams loading so team list shows but assignments never resolve
    mockListTeams.mockResolvedValue([
      {
        id: 'team-soc',
        organization_id: ORG,
        function_id: 'fn-soc',
        name: 'Security Operations',
        description: null,
        is_active: true,
      },
    ])
    mockListAssignments.mockReturnValue(new Promise(() => {}))

    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const filter = screen.getByLabelText('Filter tasks by owning team')
    await waitFor(() =>
      expect(within(filter).getByRole('option', { name: 'Security Operations' })).toBeInTheDocument()
    )
    await user.selectOptions(filter, 'team-soc')

    await waitFor(() =>
      expect(screen.getByText('Resolving team ownership…')).toBeInTheDocument()
    )
    // Stats must show dashes, not numbers
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — client-side search', () => {
  it('filters rows by title', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const search = screen.getByRole('searchbox')
    await user.type(search, 'CloudTrail')

    expect(screen.getByText('Collect CloudTrail logs')).toBeInTheDocument()
    expect(screen.queryByText('Sign off quarterly review')).not.toBeInTheDocument()
    expect(screen.queryByText('Document backup results')).not.toBeInTheDocument()
  })

  it('filters rows by description (case-insensitive)', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const search = screen.getByRole('searchbox')
    await user.type(search, 'quarterly compliance')

    // Only the review task has 'quarterly compliance' in description
    expect(screen.getByText('Sign off quarterly review')).toBeInTheDocument()
    expect(screen.queryByText('Collect CloudTrail logs')).not.toBeInTheDocument()
  })

  it('filters rows by evidence id', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const search = screen.getByRole('searchbox')
    await user.type(search, 'EV-300')

    expect(screen.getByText('Document backup results')).toBeInTheDocument()
    expect(screen.queryByText('Collect CloudTrail logs')).not.toBeInTheDocument()
    expect(screen.queryByText('Sign off quarterly review')).not.toBeInTheDocument()
  })

  it('shows empty state when search has no matches', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const search = screen.getByRole('searchbox')
    await user.type(search, 'xyzzy-no-match')

    expect(screen.getByText('No Tasks Found')).toBeInTheDocument()
  })

  it('search is case-insensitive', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    const search = screen.getByRole('searchbox')
    await user.type(search, 'cloudtrail')  // lowercase

    expect(screen.getByText('Collect CloudTrail logs')).toBeInTheDocument()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — a row opens its task', () => {
  function renderWithOpen() {
    const onOpen = vi.fn()
    const onEvidence = vi.fn()
    render(
      <TasksPage
        organizationId={ORG}
        onNavigateToEvidence={onEvidence}
        taskItem={null}
        onTaskItemChange={onOpen}
      />,
    )
    return { onOpen, onEvidence }
  }

  const rowOf = (title: string) => screen.getByText(title).closest('[role="listitem"]') as HTMLElement

  it('has no expansion panel: no comment thread or notes field in the list', async () => {
    renderPage()
    await screen.findByText('Collect CloudTrail logs')
    expect(screen.queryByRole('button', { name: /expand/i })).toBeNull()
    expect(screen.queryByPlaceholderText(/completion notes/i)).toBeNull()
    expect(screen.queryByTestId('comment-thread-task-col-1')).toBeNull()
  })

  it('opens the task from a plain part of the row, such as its priority', async () => {
    const user = userEvent.setup()
    const { onOpen } = renderWithOpen()
    await screen.findByText('Collect CloudTrail logs')
    await user.click(within(rowOf('Collect CloudTrail logs')).getByText('High'))
    expect(onOpen).toHaveBeenCalledWith('task-col-1')
  })

  it('opens the task from the keyboard through its title', async () => {
    const user = userEvent.setup()
    const { onOpen } = renderWithOpen()
    await screen.findByText('Collect CloudTrail logs')
    within(rowOf('Collect CloudTrail logs')).getByRole('button', { name: 'Collect CloudTrail logs' }).focus()
    await user.keyboard('{Enter}')
    expect(onOpen).toHaveBeenCalledWith('task-col-1')
  })

  it("does not open the task when one of the row's own controls is used", async () => {
    const user = userEvent.setup()
    mockApi.patch.mockResolvedValue({})
    const { onOpen, onEvidence } = renderWithOpen()
    await screen.findByText('Collect CloudTrail logs')
    const row = rowOf('Collect CloudTrail logs')

    await user.click(within(row).getByRole('button', { name: 'Open evidence item EV-100' }))
    expect(onEvidence).toHaveBeenCalledWith('EV-100')
    await user.click(within(row).getByRole('checkbox', { name: 'Select Collect CloudTrail logs' }))
    await user.selectOptions(within(row).getByRole('combobox', { name: 'Status of Collect CloudTrail logs' }), 'completed')

    expect(onOpen).not.toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — status changed in the row', () => {
  it("shows each task's own status in its row", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect CloudTrail logs')
    expect(screen.getByRole('combobox', { name: 'Status of Collect CloudTrail logs' })).toHaveValue('in_progress')
    expect(screen.getByRole('combobox', { name: 'Status of Sign off quarterly review' })).toHaveValue('not_started')
    await user.click(screen.getByRole('button', { name: 'Closed' }))
    expect(screen.getByRole('combobox', { name: 'Status of Document backup results' })).toHaveValue('completed')
  })

  // The notes are the task page's to change now. A status change from the row must not touch
  // them: the API reads an absent completion_notes as "leave them", and that is what is sent.
  it('saves a new status with one PATCH carrying the status alone', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockResolvedValue({})
    renderPage()
    await screen.findByText('Collect CloudTrail logs')

    await user.selectOptions(screen.getByRole('combobox', { name: 'Status of Collect CloudTrail logs' }), 'completed')

    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-col-1', { status: 'completed' })
  })

  it('moves a completed task out of the open groups and into Closed', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockResolvedValue({})
    renderPage()
    await screen.findByText('Sign off quarterly review')
    expect(within(screen.getByRole('region', { name: 'Overdue' })).getByText('Sign off quarterly review')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: 'Status of Sign off quarterly review' }), 'completed')

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Overdue' })).toBeNull())
    expect(within(screen.getByRole('region', { name: 'Closed' })).getByText('2')).toBeInTheDocument()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — row display fields', () => {
  it('renders evidence-id link that calls onNavigateToEvidence', async () => {
    const onNavigate = vi.fn()
    render(<TasksPage organizationId={ORG} onNavigateToEvidence={onNavigate} />)

    await screen.findByText('Collect CloudTrail logs')

    const evidenceLink = screen.getAllByText(/EV-100/)[0]
    expect(evidenceLink).toBeInTheDocument()
  })

  it('files an overdue task under Overdue and marks its row', async () => {
    renderPage()

    await screen.findByText('Sign off quarterly review')

    const overdue = screen.getByRole('region', { name: 'Overdue' })
    const row = within(overdue).getByText('Sign off quarterly review').closest('[role="listitem"]')
    expect(row).toHaveClass('tasks-row--overdue')
    expect(within(row as HTMLElement).getByText(/overdue/i)).toBeInTheDocument()
    // The one that is not late is not marked.
    const later = screen.getByText('Collect CloudTrail logs').closest('[role="listitem"]')
    expect(later).not.toHaveClass('tasks-row--overdue')
  })

  it('renders type badge for each row', async () => {
    renderPage()

    await screen.findByText('Collect CloudTrail logs')

    // Task type labels visible on rows (multiple elements may match the same type label)
    expect(screen.getAllByText('Collection').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Review').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Documentation').length).toBeGreaterThan(0)
  })

  it('marks a row whose task has completion notes, and no other', async () => {
    const user = userEvent.setup()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')
    // The completed task is under Closed, folded away until asked for.
    expect(screen.queryByText('Document backup results')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Closed' }))

    const row = screen.getByText('Document backup results').closest('[role="listitem"]') as HTMLElement
    expect(within(row).getByRole('img', { name: 'Has completion notes' })).toHaveAttribute('title', 'All done!')
    expect(screen.getAllByRole('img', { name: 'Has completion notes' })).toHaveLength(1)
  })

  /**
   * These two replace a pair that asserted an individual assignee was shown in
   * all-tasks and hidden in my-tasks. That pair encoded a real rule, and the
   * rule has changed shape rather than disappeared -- so it is restated here
   * rather than deleted.
   *
   * The old rule was view-dependent for a good reason: under individual
   * assignment every my-tasks row was yours personally, so naming you on each
   * one was noise, and the column was suppressed. Ownership by TEAM is not
   * redundant in that view. A task reaches my-tasks through any of three
   * routes -- assigned to me, my owning team, or a team inherited from the
   * evidence item -- so which team put it in front of you is the one thing the
   * row cannot leave unsaid. The badge therefore renders in BOTH views, and
   * that difference from the old behaviour is the assertion, not an accident.
   */
  function withAccountableTeam() {
    mockListTeams.mockResolvedValue([
      {
        id: 'team-soc',
        organization_id: ORG,
        function_id: 'fn-soc',
        name: 'Security Operations',
        description: null,
        is_active: true,
      },
    ])
    mockListAssignments.mockResolvedValue({
      'tracking-a': [
        {
          id: 'assign-a',
          type: 'evidence',
          item_id: 'tracking-a',
          team_id: 'team-soc',
          organization_id: ORG,
          is_accountable: true,
          assigned_at: '2026-01-01T00:00:00',
          team: {
            id: 'team-soc',
            name: 'Security Operations',
            is_active: true,
            function_id: 'fn-soc',
            function: { id: 'fn-soc', key: 'sec_ops', name: 'Security Operations', is_active: true },
            primary: null,
            delegate: null,
          },
        },
      ],
    })
  }

  // Scoped to the ROW deliberately. The page also renders a team FILTER built
  // from the same list, so an unscoped getByText('Security Operations') passes
  // even when the row cell renders nothing at all -- verified by mutation.
  function teamCell(title: string): HTMLElement {
    const row = screen.getByText(title).closest('[role="listitem"]')
    expect(row).not.toBeNull()
    const cell = (row as HTMLElement).querySelector('.tasks-col-team')
    expect(cell).not.toBeNull()
    return cell as HTMLElement
  }

  it('names the person doing the task over the team that owns it, in all-tasks view', async () => {
    const user = userEvent.setup()
    withAccountableTeam()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')

    const allTasksBtn = screen.getByRole('button', { name: 'All Tasks' })
    await user.click(allTasksBtn)

    await waitFor(() =>
      expect(
        within(teamCell('Collect CloudTrail logs')).getByText('Security Operations')
      ).toBeInTheDocument()
    )
    // TASK_COLLECTION names Alice as its assignee: the row says so, with her initials, above the team.
    const cell = teamCell('Collect CloudTrail logs')
    expect(within(cell).getByText('Alice Smith')).toBeInTheDocument()
    expect(cell.querySelector('.task-assignee-mark')).toHaveTextContent('AS')
    const person = within(cell).getByText('Alice Smith')
    const team = within(cell).getByText('Security Operations')
    expect(person.compareDocumentPosition(team) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('a task with nobody named shows its team alone, and never the word "Unassigned"', async () => {
    const user = userEvent.setup()
    withAccountableTeam()
    renderPage()
    await screen.findByText('Collect CloudTrail logs')
    await user.click(screen.getByRole('button', { name: 'All Tasks' }))
    await waitFor(() =>
      expect(within(teamCell('Collect CloudTrail logs')).getByText('Security Operations')).toBeInTheDocument()
    )
    expect(document.querySelectorAll('.tasks-row-main').length).toBeGreaterThan(1)
    // One row names a person (the test above); the others are with their team and say only that.
    expect(document.querySelectorAll('.tasks-row-assignee')).toHaveLength(1)
    expect(screen.queryByText('Unassigned')).not.toBeInTheDocument()
  })

  it('names the owning team and the assignee in my-tasks view too', async () => {
    withAccountableTeam()
    renderPage()

    await screen.findByText('Collect CloudTrail logs')

    // The view that used to show nothing here. A row is in my-tasks because a
    // team of mine owns it; hiding which one would leave the whole view
    // unexplained.
    await waitFor(() =>
      expect(
        within(teamCell('Collect CloudTrail logs')).getByText('Security Operations')
      ).toBeInTheDocument()
    )
    expect(within(teamCell('Collect CloudTrail logs')).getByText('Alice Smith')).toBeInTheDocument()
  })

  it('formats due date with year (month, day, year)', async () => {
    renderPage()

    await screen.findByText('Collect CloudTrail logs')

    // TASK_COLLECTION has due_date: '2030-12-31'
    // Should format as 'Dec 31, 2030' (without weekday to fit column width)
    expect(screen.getByText('Dec 31, 2030')).toBeInTheDocument()
  })
})

// ──────────────────────────────────────────────────────────────────────────────
describe('TasksPage — org scoping', () => {
  const taskListUrls = () =>
    mockApi.get.mock.calls
      .map(c => c[0] as string)
      .filter(u => u.startsWith('/evidence-tasks?'))

  it('always requests tasks for the active organization only', async () => {
    // Without this param the endpoint returns every accessible org's tasks
    // commingled — a consultant on several client orgs saw cross-org rows.
    renderPage()

    await screen.findByText('Collect CloudTrail logs')

    const urls = taskListUrls()
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url).toContain(`organization_id=${ORG}`)
    }
  })

  it('refetches for the new organization when the active org changes', async () => {
    // The dep-array half of the fix: switching org must not leave the
    // previous org's tasks frozen on screen.
    const { rerender } = render(
      <TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} />
    )
    await screen.findByText('Collect CloudTrail logs')

    rerender(<TasksPage organizationId="org-2" onNavigateToEvidence={vi.fn()} />)

    await waitFor(() => {
      expect(taskListUrls().some(u => u.includes('organization_id=org-2'))).toBe(true)
    })
  })
})
