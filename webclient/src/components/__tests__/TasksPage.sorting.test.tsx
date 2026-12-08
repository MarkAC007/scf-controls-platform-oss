// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage — CREATED column, sortable headers, won't-do status.
 *
 * What these tests defend:
 *   - each urgency group keeps the server's order until a header is clicked;
 *   - each sortable header's button exposes aria-pressed and the direction in
 *     its name, a click sorts within each group, a second click flips
 *     direction, and the groups themselves never change places; the CREATED
 *     column defaults to newest first;
 *   - the created date renders per row (and a dash when absent);
 *   - a won't-do task is closed: not overdue, filed under Closed rather than
 *     Overdue, shown with its own status, and offered in the row's status select.
 *
 * Descriptions render links as links on the task's own page, where the
 * description now lives (TaskDetailPage.delete.test.tsx).
 */
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TasksPage, sortTasks } from '../TasksPage'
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
  ModernCommentThread: () => <div>Comments</div>,
}))

const mockApi = vi.mocked(apiClient)
const ORG = 'org-1'

const base = {
  evidence_tracking_id: 'tracking',
  task_type: 'collection',
  assigned_user_id: null,
  owning_team_id: null,
}

// Server order: A, B, C. Deliberately NOT sorted by anything.
const TASK_A = {
  ...base,
  id: 'a',
  evidence_id: 'EV-200',
  title: 'Alpha task',
  description: 'See https://docs.example.com/alpha',
  priority: 'low',
  due_date: '2030-06-01',
  created_at: '2026-09-10T10:00:00Z',
  status: 'not_started',
}
const TASK_B = {
  ...base,
  id: 'b',
  evidence_id: 'EV-100',
  title: 'Bravo task',
  description: null,
  priority: 'critical',
  due_date: '2030-01-01',
  created_at: '2026-09-20T10:00:00Z',
  status: 'in_progress',
}
const TASK_C = {
  ...base,
  id: 'c',
  evidence_id: 'EV-300',
  title: 'Charlie task',
  description: null,
  priority: 'high',
  due_date: '2020-01-01', // past, but won't do → not overdue
  created_at: null,
  status: 'wont_do',
}

// Open, due later than this week, like A and B: the three share the Later group.
const TASK_D = {
  ...base,
  id: 'd',
  evidence_id: 'EV-400',
  title: 'Delta task',
  description: null,
  priority: 'medium',
  due_date: '2030-03-01',
  created_at: '2026-09-15T10:00:00Z',
  status: 'not_started',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue([TASK_A, TASK_B, TASK_C, TASK_D])
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockResolvedValue({} as never)
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

function renderPage() {
  return render(<TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} />)
}

/** The group section a heading names ("Later", "Closed"). */
function group(name: string): HTMLElement {
  return screen.getByRole('region', { name }) as HTMLElement
}

function rowTitles(name = 'Later'): string[] {
  return within(group(name)).getAllByRole('listitem').map(row => within(row).getByText(/task$/).textContent ?? '')
}

function groupOrder(): string[] {
  return [...document.querySelectorAll('[data-group]')].map(el => el.getAttribute('data-group') ?? '')
}

async function openClosed() {
  await userEvent.click(screen.getByRole('button', { name: 'Closed' }))
}

/** The sortable header cell for a column, found via its sort button. */
function header(label: string): HTMLElement {
  const prefix = `Sort by ${label}`
  return screen.getByRole('button', { name: n => n === prefix || n.startsWith(`${prefix},`) }).closest('[data-sort]') as HTMLElement
}

describe('sortTasks', () => {
  const rows = [TASK_A, TASK_B, TASK_C] as never[]

  it('sorts by due date with missing values last', () => {
    const withMissing = [...rows, { ...TASK_A, id: 'd', due_date: undefined }] as never[]
    const ids = sortTasks(withMissing, 'due', 'asc').map((t: { id: string }) => t.id)
    expect(ids).toEqual(['c', 'b', 'a', 'd'])
    const desc = sortTasks(withMissing, 'due', 'desc').map((t: { id: string }) => t.id)
    expect(desc).toEqual(['a', 'b', 'c', 'd'])
  })

  it('sorts by priority rank, not alphabetically', () => {
    expect(sortTasks(rows, 'priority', 'desc').map((t: { id: string }) => t.id)).toEqual(['b', 'c', 'a'])
  })

  it('sorts by created with missing values last', () => {
    expect(sortTasks(rows, 'created', 'desc').map((t: { id: string }) => t.id)).toEqual(['b', 'a', 'c'])
  })

  it('keeps two rows with missing dates in their original order', () => {
    const twoMissing = [{ ...TASK_C, id: 'x' }, { ...TASK_C, id: 'y' }, TASK_A] as never[]
    expect(sortTasks(twoMissing, 'created', 'asc').map((t: { id: string }) => t.id)).toEqual(['a', 'x', 'y'])
    expect(sortTasks(twoMissing, 'created', 'desc').map((t: { id: string }) => t.id)).toEqual(['a', 'x', 'y'])
  })

  it('sorts by team through the resolved team name, unowned last', () => {
    const teamOf = (t: { id: string }) => ({ a: 'Security', b: '', c: 'Engineering' }[t.id] ?? '')
    expect(sortTasks(rows, 'team', 'asc', teamOf as never).map((t: { id: string }) => t.id)).toEqual(['b', 'c', 'a'])
  })
})

describe('TasksPage — created column and sorting', () => {
  it('keeps server order until a header is clicked, then sorts and flips within each group', async () => {
    renderPage()
    await screen.findByText('Alpha task')
    expect(groupOrder()).toEqual(['later', 'closed'])
    expect(rowTitles()).toEqual(['Alpha task', 'Bravo task', 'Delta task'])

    const dueHeader = header('due')
    expect(dueHeader).toHaveAttribute('data-sort', 'none')

    await userEvent.click(within(dueHeader).getByRole('button'))
    expect(dueHeader).toHaveAttribute('data-sort', 'ascending')
    expect(within(dueHeader).getByRole('button', { name: 'Sort by due, ascending' })).toHaveAttribute('aria-pressed', 'true')
    expect(rowTitles()).toEqual(['Bravo task', 'Delta task', 'Alpha task'])

    await userEvent.click(within(dueHeader).getByRole('button'))
    expect(dueHeader).toHaveAttribute('data-sort', 'descending')
    expect(rowTitles()).toEqual(['Alpha task', 'Delta task', 'Bravo task'])
    // Charlie (due 2020, won't do) sorts first ascending, but a closed task never leaves Closed.
    expect(groupOrder()).toEqual(['later', 'closed'])
    await openClosed()
    expect(rowTitles('Closed')).toEqual(['Charlie task'])
  })

  it('CREATED sorts newest first on the first click and shows the date per row', async () => {
    renderPage()
    await screen.findByText('Alpha task')

    const created = header('created')
    await userEvent.click(within(created).getByRole('button'))
    expect(created).toHaveAttribute('data-sort', 'descending')
    expect(rowTitles()).toEqual(['Bravo task', 'Delta task', 'Alpha task'])

    const rows = within(group('Later')).getAllByRole('listitem')
    expect(within(rows[0]).getByText('Sep 20, 2026')).toBeInTheDocument()
    expect(within(rows[1]).getByText('Sep 15, 2026')).toBeInTheDocument()
    expect(within(rows[2]).getByText('Sep 10, 2026')).toBeInTheDocument()
    await openClosed()
    const [charlie] = within(group('Closed')).getAllByRole('listitem')
    expect(within(charlie).getByText('—')).toBeInTheDocument()
  })

  it('exposes a sort button on the TEAM header too', async () => {
    renderPage()
    await screen.findByText('Alpha task')
    const team = header('team')
    expect(team).toHaveAttribute('data-sort', 'none')
    await userEvent.click(within(team).getByRole('button'))
    expect(team).toHaveAttribute('data-sort', 'ascending')
  })

  it('sorts by title alphabetically', async () => {
    renderPage()
    await screen.findByText('Alpha task')
    const task = header('task')
    await userEvent.click(within(task).getByRole('button'))
    expect(rowTitles()).toEqual(['Alpha task', 'Bravo task', 'Delta task'])
    await userEvent.click(within(task).getByRole('button'))
    expect(rowTitles()).toEqual(['Delta task', 'Bravo task', 'Alpha task'])
  })
})

describe("TasksPage — won't do", () => {
  it('is not counted as overdue, is filed under Closed, and shows its own status', async () => {
    renderPage()
    await screen.findByText('Alpha task')

    expect(screen.getByTestId('task-stat-overdue')).toHaveTextContent('0')
    // Due in 2020, so it would be overdue if it were open: there is no Overdue group at all.
    expect(screen.queryByRole('region', { name: 'Overdue' })).toBeNull()
    await openClosed()
    const [row] = within(group('Closed')).getAllByRole('listitem')
    expect(within(row).getByText('Charlie task')).toBeInTheDocument()
    expect(within(row).getByRole('combobox', { name: 'Status of Charlie task' })).toHaveValue('wont_do')
    expect(within(row).queryByText(/overdue/i)).toBeNull()
    expect(row).not.toHaveClass('work-list-row--overdue')
  })

  it("offers Won't do in the row's status select", async () => {
    renderPage()
    await screen.findByText('Alpha task')
    const select = screen.getByRole('combobox', { name: 'Status of Alpha task' })
    expect(within(select).getByRole('option', { name: /won.t do/i })).toBeInTheDocument()
  })
})
