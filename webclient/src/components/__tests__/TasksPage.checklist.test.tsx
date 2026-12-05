// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage: checklist steps as the list and the board show them, and the question asked
 * before completing a task with steps unticked.
 *
 * What these tests defend:
 *   - a task with steps carries "2/5" under its title in the list and on its board card,
 *     read as "2 of 5 steps done"; a task with no steps carries nothing;
 *   - completing a task with a step unticked asks first, from the list's status control, the
 *     board's Move menu and a drag; Cancel leaves the task where it was, with no PATCH;
 *     "Complete anyway" sends the one PATCH it always did;
 *   - a task with every step ticked, or none, completes with no question; Won't do never asks;
 *   - bulk complete asks once, naming how many of the selected tasks have steps unticked,
 *     and Cancel changes none of them.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

const objectivesApi = vi.hoisted(() => ({ listMeasurementTasks: vi.fn(), getIsmsMetrics: vi.fn() }))
vi.mock('../../data/securityObjectivesApi', () => objectivesApi)

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

const role = vi.hoisted(() => ({ editor: true }))
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: role.editor, resolved: true }),
  useIsOrgEditor: () => role.editor,
  useHasOrgRole: () => role.editor,
}))

vi.mock('../ModernCommentThread', () => ({ ModernCommentThread: () => <div>Comments</div> }))

/** jsdom has no PointerEvent; a MouseEvent with the pointer fields is what the board reads. */
class FakePointerEvent extends MouseEvent {
  pointerId: number
  pointerType: string
  isPrimary: boolean
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 1
    this.pointerType = init.pointerType ?? 'mouse'
    this.isPrimary = init.isPrimary ?? true
  }
}

beforeAll(() => {
  Object.defineProperty(window, 'PointerEvent', { value: FakePointerEvent, configurable: true, writable: true })
})

const mockApi = vi.mocked(apiClient)

function inDays(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const task = (id: string, title: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  evidence_tracking_id: `tracking-${id}`,
  evidence_id: `EV-${id}`,
  task_type: 'collection',
  title,
  description: null,
  priority: 'high',
  due_date: inDays(5),
  status,
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  ...extra,
})

const ROWS = [
  task('1', 'Vendor report review', 'in_progress', { checklist_total: 5, checklist_done: 2 }),
  task('2', 'Access review', 'not_started', { checklist_total: 3, checklist_done: 3 }),
  task('3', 'Restore test', 'not_started'),
  task('4', 'Firewall rule review', 'not_started', { checklist_total: 2, checklist_done: 0 }),
]

let rows: unknown[] = ROWS

function renderPage(query = '/?tab=tasks') {
  window.history.replaceState(null, '', query)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <TasksPage organizationId="org-1" onNavigateToEvidence={vi.fn()} onTaskItemChange={vi.fn()} />
    </QueryClientProvider>,
  )
}

const asking = () => screen.queryByRole('dialog', { name: 'Complete with steps unticked?' })
const row = (title: string) =>
  screen.getByRole('checkbox', { name: `Select ${title}` }).closest('[role="listitem"]') as HTMLElement
const card = (title: string) => screen.getByRole('article', { name: title })
const column = (name: string) => screen.getByRole('region', { name })

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  rows = ROWS
  mockApi.get.mockImplementation((url: string) =>
    Promise.resolve(String(url).startsWith('/evidence-tasks?') ? rows : []))
  mockApi.patch.mockResolvedValue({})
  objectivesApi.listMeasurementTasks.mockResolvedValue([])
  objectivesApi.getIsmsMetrics.mockResolvedValue({ items: [], summary: {}, measured_at: null })
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockRejectedValue(new Error('not used'))
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('TasksPage checklist — the "2/5" mark', () => {
  it('marks a list row with its steps, and a row with none not at all', async () => {
    renderPage()
    await screen.findByText('Vendor report review')
    expect(within(row('Vendor report review')).getByRole('img', { name: '2 of 5 steps done' })).toHaveTextContent('2/5')
    expect(within(row('Access review')).getByRole('img', { name: '3 of 3 steps done' })).toHaveClass('tasks-checklist-mark--complete')
    expect(row('Restore test').querySelector('.tasks-checklist-mark')).toBeNull()
  })

  it('marks a board card with its steps, and a card with none not at all', async () => {
    renderPage('/?tab=tasks&view=board')
    await screen.findByRole('article', { name: 'Vendor report review' })
    expect(within(card('Vendor report review')).getByRole('img', { name: '2 of 5 steps done' })).toHaveTextContent('2/5')
    expect(card('Restore test').querySelector('.tasks-checklist-mark')).toBeNull()
  })
})

describe('TasksPage checklist — completing from the list', () => {
  it('asks before completing a task with steps unticked; Cancel leaves it as it was', async () => {
    const user = userEvent.setup()
    renderPage()
    const select = await screen.findByRole('combobox', { name: 'Status of Vendor report review' })
    await user.selectOptions(select, 'completed')
    expect(asking()).toHaveTextContent('Vendor report review has 3 checklist steps not ticked. Complete it anyway?')
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.click(within(asking()!).getByRole('button', { name: 'Cancel' }))
    expect(asking()).toBeNull()
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(select).toHaveValue('in_progress')
  })

  it('completes on "Complete anyway", with the one PATCH it always sent', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Status of Vendor report review' }), 'completed')
    await user.click(within(asking()!).getByRole('button', { name: 'Complete anyway' }))
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'completed' })
    await waitFor(() => expect(asking()).toBeNull())
  })

  it('asks nothing of a task with every step ticked, or with none', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Status of Access review' }), 'completed')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Status of Restore test' }), 'completed')
    expect(asking()).toBeNull()
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(2))
  })

  it('does not ask before Won’t do', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Status of Vendor report review' }), 'wont_do')
    expect(screen.getByRole('dialog', { name: /won.t do/i })).toBeInTheDocument()
    expect(asking()).toBeNull()
  })
})

describe('TasksPage checklist — completing from the board', () => {
  it('asks before the Move menu completes it; Cancel leaves the card in its column', async () => {
    const user = userEvent.setup()
    renderPage('/?tab=tasks&view=board')
    await screen.findByRole('article', { name: 'Vendor report review' })
    await user.click(within(card('Vendor report review')).getByRole('button', { name: 'Move Vendor report review' }))
    await user.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: 'Completed' }))
    expect(asking()).toBeInTheDocument()
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.click(within(asking()!).getByRole('button', { name: 'Cancel' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(within(column('In progress')).getByRole('article', { name: 'Vendor report review' })).toBeInTheDocument()
  })

  it('asks before a drop on Completed, and moves the card on "Complete anyway"', async () => {
    const user = userEvent.setup()
    renderPage('/?tab=tasks&view=board')
    await screen.findByRole('article', { name: 'Vendor report review' })
    fireEvent.pointerDown(card('Vendor report review'), { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    document.elementFromPoint = vi.fn(() => column('Completed')) as typeof document.elementFromPoint
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 600, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 5, clientX: 600, clientY: 60 })
    expect(asking()).toBeInTheDocument()
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.click(within(asking()!).getByRole('button', { name: 'Complete anyway' }))
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'completed' })
    await waitFor(() =>
      expect(within(column('Completed')).getByRole('article', { name: 'Vendor report review' })).toBeInTheDocument())
  })
})

describe('TasksPage checklist — completing several at once', () => {
  const select = async (user: ReturnType<typeof userEvent.setup>, ...titles: string[]) => {
    for (const title of titles) await user.click(screen.getByRole('checkbox', { name: `Select ${title}` }))
  }
  const bar = () => screen.getByRole('region', { name: 'Change the selected tasks' })

  it('asks once, naming how many have steps unticked; Cancel changes none of them', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Vendor report review')
    await select(user, 'Vendor report review', 'Access review', 'Restore test', 'Firewall rule review')
    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'completed')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(asking()).toHaveTextContent('2 of the selected tasks have checklist steps not ticked. Complete 4 tasks anyway?')

    await user.click(within(asking()!).getByRole('button', { name: 'Cancel' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(bar()).toHaveTextContent('4 selected')
  })

  it('completes every selected task on "Complete anyway"', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Vendor report review')
    await select(user, 'Vendor report review', 'Restore test', 'Firewall rule review')
    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'completed')
    await user.click(within(asking()!).getByRole('button', { name: 'Complete anyway' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(3))
    for (const id of ['1', '3', '4']) expect(mockApi.patch).toHaveBeenCalledWith(`/evidence-tasks/${id}`, { status: 'completed' })
  })

  it('asks nothing when no selected task has a step unticked', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Access review')
    await select(user, 'Access review', 'Restore test')
    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'completed')
    expect(asking()).toBeNull()
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(2))
  })
})
