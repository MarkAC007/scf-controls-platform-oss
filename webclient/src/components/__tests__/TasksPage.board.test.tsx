// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage: the board view of stage 2.
 *
 * What these tests defend:
 *   - Board and List are a switch in the title bar, kept in the address (`view=board`), so a
 *     reload or a shared link opens the same view;
 *   - one column per status, with its count; Won't do is a folded rail that opens into a column;
 *   - an overdue card is marked as overdue;
 *   - a card moves by its "Move" menu (any keyboard, a screen reader, a phone) or by dragging it:
 *     one PATCH with the new status, said in the live region, focus kept on the moved card;
 *     Won't do asks for its reason first; a refused move goes back and says why on the card;
 *   - a drag that ends where it began changes nothing and does not open the task; on a touch
 *     screen only the handle drags, so the board still scrolls under a finger;
 *   - a viewer gets no handle and cannot drag; a measurement task cannot be moved, and keeps
 *     its "Log value";
 *   - a long column shows 10 cards at a time, and keeps a card moved into it in sight.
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
import type { MeasurementTask } from '../../data/securityObjectivesApi'
import { formatTaskDate } from '../../data/taskModel'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), post: vi.fn() },
  listTeamAssignments: vi.fn(),
  listTeams: vi.fn(),
  getTeam: vi.fn(),
  getOrgMemberSummaries: vi.fn(),
}))

const objectivesApi = vi.hoisted(() => ({ listMeasurementTasks: vi.fn(), getIsmsMetrics: vi.fn() }))
vi.mock('../../data/securityObjectivesApi', () => objectivesApi)

// Callable as toast(), with .success and .error, as react-hot-toast is.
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
const ORG = 'org-1'

/** A date `days` from today, as the API writes due dates. */
function inDays(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const task = (id: string, title: string, status: string, due: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  evidence_tracking_id: `tracking-${id}`,
  evidence_id: `EV-${id}`,
  task_type: 'collection',
  title,
  description: null,
  priority: 'high',
  due_date: due,
  status,
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  ...extra,
})

const ROWS = [
  task('1', 'Late firewall review', 'not_started', inDays(-3)),
  task('2', 'Access review', 'in_progress', inDays(5)),
  task('3', 'Restore test', 'completed', inDays(-10)),
  task('4', 'Retired system audit', 'wont_do', inDays(-20), { completion_notes: 'Retired.' }),
]

function measurement(over: Partial<MeasurementTask> = {}): MeasurementTask {
  return {
    id: 'measure-obj-1', objective_id: 'obj-1', ref: 'OBJ-09', title: 'Log patching within SLA',
    metric_name: 'Patching within SLA', unit: 'percent', frequency: 'quarterly', period_start: '2026-10-01',
    due_date: inDays(20), status: 'not_started', first: false, mine: true,
    owning_team_id: 'team-1', owning_team_name: 'IT Operations', owner_name: null,
    completed_date: null, value_text: null,
    ...over,
  }
}

let rows: unknown[] = ROWS
let measurements: MeasurementTask[] = []
const onTaskItemChange = vi.fn()

function renderPage(query = '/?tab=tasks&view=board') {
  window.history.replaceState(null, '', query)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  return render(
    <QueryClientProvider client={client}>
      <TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} onTaskItemChange={onTaskItemChange} />
    </QueryClientProvider>,
  )
}

const column = (name: string) => screen.getByRole('region', { name })
const cardTitles = (name: string) =>
  [...column(name).querySelectorAll('.tasks-card-title')].map(el => el.textContent)
const card = (title: string) => screen.getByRole('article', { name: title })
const live = () => document.querySelector('.tasks-sr-only[aria-live]') as HTMLElement

/** Says where a drag is over: the board asks the browser which column is under the pointer. */
function pointerOver(el: Element | null) {
  document.elementFromPoint = vi.fn(() => el) as typeof document.elementFromPoint
}

async function boardLoaded() {
  await screen.findByRole('region', { name: 'Not started' })
  await waitFor(() => expect(cardTitles('Not started')).toContain('Late firewall review'))
}

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  rows = ROWS
  measurements = []
  mockApi.get.mockImplementation((url: string) =>
    Promise.resolve(String(url).startsWith('/evidence-tasks?') ? rows : []))
  mockApi.patch.mockResolvedValue({})
  objectivesApi.listMeasurementTasks.mockImplementation(() => Promise.resolve(measurements))
  objectivesApi.getIsmsMetrics.mockResolvedValue({ items: [], summary: {}, measured_at: null })
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockRejectedValue(new Error('not used'))
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('TasksPage board — the view switch', () => {
  it('opens the board from the address, and the switch says so', async () => {
    renderPage()
    await boardLoaded()
    const views = screen.getByRole('group', { name: 'View' })
    expect(within(views).getByRole('button', { name: 'Board' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(views).getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'false')
    expect(document.querySelector('.tasks-row')).toBeNull()
  })

  it('switches between list and board, and keeps the choice in the address', async () => {
    const user = userEvent.setup()
    renderPage('/?tab=tasks&scope=all')
    await screen.findByText('Late firewall review')
    expect(screen.queryByRole('region', { name: 'Not started' })).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Board' }))
    await boardLoaded()
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('view')).toBe('board'))
    expect(new URLSearchParams(window.location.search).get('scope')).toBe('all')

    await user.click(screen.getByRole('button', { name: 'List' }))
    await waitFor(() => expect(new URLSearchParams(window.location.search).get('view')).toBeNull())
    expect(screen.queryByRole('region', { name: 'Not started' })).toBeNull()
    expect(document.querySelectorAll('.tasks-row').length).toBeGreaterThan(0)
  })
})

describe('TasksPage board — columns and cards', () => {
  it('has a column per open status with its count, and Won’t do folded into a rail', async () => {
    renderPage()
    await boardLoaded()
    expect(cardTitles('Not started')).toEqual(['Late firewall review'])
    expect(cardTitles('In progress')).toEqual(['Access review'])
    expect(cardTitles('Completed')).toEqual(['Restore test'])
    expect(within(column('In progress')).getByText('1', { selector: '.tasks-board-count' })).toBeInTheDocument()

    const rail = screen.getByRole('button', { name: /Won’t do, 1 task/ })
    expect(rail).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Retired system audit')).toBeNull()
  })

  it('opens the Won’t do rail into a column, and folds it again', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    await user.click(screen.getByRole('button', { name: /Won’t do, 1 task/ }))
    expect(cardTitles('Won’t do')).toEqual(['Retired system audit'])
    const fold = within(column('Won’t do')).getByRole('button', { name: /Won’t do/ })
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    // The rail that had focus is gone; focus goes to what stands in its place, and back.
    await waitFor(() => expect(document.activeElement).toBe(fold))
    await user.click(fold)
    expect(screen.queryByText('Retired system audit')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Won’t do, 1 task/ })))
  })

  it('marks an overdue card, and says how late it is', async () => {
    renderPage()
    await boardLoaded()
    expect(card('Late firewall review')).toHaveClass('tasks-card--overdue')
    expect(within(card('Late firewall review')).getByText('3 days overdue')).toBeInTheDocument()
    expect(card('Access review')).not.toHaveClass('tasks-card--overdue')
    // A completed task is not overdue, whatever its date.
    expect(card('Restore test')).not.toHaveClass('tasks-card--overdue')
  })

  it('names the person doing the task on its card, and nobody on a card with no assignee', async () => {
    rows = [
      task('1', 'Late firewall review', 'not_started', inDays(-3), {
        assigned_user_id: 'u-7', assigned_user: { id: 'u-7', email: 'grace@example.invalid', display_name: 'Grace Hopper' },
      }),
      task('2', 'Access review', 'in_progress', inDays(5)),
    ]
    renderPage()
    await boardLoaded()
    const named = card('Late firewall review').querySelector('.tasks-card-assignee') as HTMLElement
    expect(named).toHaveTextContent('Grace Hopper')
    expect(named.querySelector('.task-assignee-mark')).toHaveTextContent('GH')
    expect(card('Access review').querySelector('.tasks-card-assignee')).toBeNull()
    expect(within(card('Access review')).queryByText('Unassigned')).toBeNull()
  })

  it('finds a card by the name of the person doing it', async () => {
    const user = userEvent.setup()
    rows = [
      task('1', 'Late firewall review', 'not_started', inDays(-3), {
        assigned_user_id: 'u-7', assigned_user: { id: 'u-7', email: 'grace@example.invalid', display_name: 'Grace Hopper' },
      }),
      task('2', 'Access review', 'in_progress', inDays(5)),
    ]
    renderPage()
    await boardLoaded()
    await user.type(screen.getByRole('searchbox'), 'hopper')
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Access review' })).toBeNull())
    expect(card('Late firewall review')).toBeInTheDocument()
  })

  it('opens the task from anywhere on its card', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    await user.click(card('Access review').querySelector('.tasks-card-top')!)
    expect(onTaskItemChange).toHaveBeenCalledWith('2')
  })

  it('shows 10 cards a column and the rest on request', async () => {
    const user = userEvent.setup()
    rows = Array.from({ length: 23 }, (_, i) => task(`n${i}`, `Backlog item ${i + 1}`, 'not_started', inDays(10 + i)))
    renderPage()
    await screen.findByRole('region', { name: 'Not started' })
    await waitFor(() => expect(cardTitles('Not started')).toHaveLength(10))
    await user.click(within(column('Not started')).getByRole('button', { name: 'Show 10 more' }))
    expect(cardTitles('Not started')).toHaveLength(20)
    await user.click(within(column('Not started')).getByRole('button', { name: 'Show 3 more' }))
    expect(cardTitles('Not started')).toHaveLength(23)
    expect(within(column('Not started')).queryByRole('button', { name: /^Show/ })).toBeNull()
  })

  it('says when a closed card was completed, rather than when it was due', async () => {
    rows = [
      task('1', 'Late firewall review', 'not_started', inDays(-3)),
      task('3', 'Restore test', 'completed', inDays(-10), { completed_date: '2026-11-28' }),
      task('5', 'Old restore test', 'completed', '2026-06-30'),
    ]
    renderPage()
    await boardLoaded()
    expect(within(card('Restore test')).getByText(`Completed ${formatTaskDate('2026-11-28')}`)).toBeInTheDocument()
    // No completion date kept: its due date is still worth saying.
    expect(within(card('Old restore test')).getByText(`Due ${formatTaskDate('2026-06-30')}`)).toBeInTheDocument()
  })
})

describe('TasksPage board — moving a card with its menu', () => {
  it('moves a card to the chosen column with one PATCH, says so, and keeps focus on it', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    const handle = within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' })
    expect(handle).toHaveAttribute('aria-haspopup', 'menu')
    await user.click(handle)
    const menu = screen.getByRole('menu', { name: 'Move Late firewall review to' })
    expect(within(menu).getByRole('menuitemradio', { name: 'Not started' })).toHaveAttribute('aria-checked', 'true')

    await user.click(within(menu).getByRole('menuitemradio', { name: 'In progress' }))
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'in_progress' })
    await waitFor(() => expect(cardTitles('In progress')).toContain('Late firewall review'))
    expect(cardTitles('Not started')).toEqual([])
    await waitFor(() => expect(live()).toHaveTextContent('Late firewall review moved to in progress.'))
    await waitFor(() => expect(document.activeElement).toBe(
      within(column('In progress')).getByRole('button', { name: 'Move Late firewall review' })))
  })

  it('works from the keyboard: arrows choose, Escape closes without a change', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    const handle = within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' })
    handle.focus()
    await user.keyboard('{Enter}')
    const menu = screen.getByRole('menu')
    // Focus starts on the first column the card is not in.
    expect(document.activeElement).toBe(within(menu).getByRole('menuitemradio', { name: 'In progress' }))
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(within(menu).getByRole('menuitemradio', { name: 'Completed' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(handle)
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.keyboard('{Enter}')
    await user.keyboard('{ArrowDown}{Enter}')
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'completed' })
  })

  it('asks for a reason before Won’t do, and keeps it with the task', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    await user.click(within(card('Access review')).getByRole('button', { name: 'Move Access review' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Won’t do…' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: /won.t do/i })
    await user.type(within(dialog).getByRole('textbox'), 'System retired.')
    await user.click(within(dialog).getByRole('button', { name: /won.t do/i }))
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/2', { status: 'wont_do', completion_notes: 'System retired.' })
    await waitFor(() => expect(screen.getByRole('button', { name: /Won’t do, 2 tasks/ })).toBeInTheDocument())
    // The card went into the folded rail, so focus goes to the rail rather than to nowhere.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Won’t do, 2 tasks/ })))
  })

  it('gives focus back to the Move button when the reason is not given', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    await user.click(within(card('Access review')).getByRole('button', { name: 'Move Access review' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Won’t do…' }))
    await user.click(within(screen.getByRole('dialog', { name: /won.t do/i })).getByRole('button', { name: 'Cancel' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(cardTitles('In progress')).toEqual(['Access review'])
    await waitFor(() => expect(document.activeElement).toBe(
      within(card('Access review')).getByRole('button', { name: 'Move Access review' })))
  })

  it('changes nothing when the column the card is in is chosen', async () => {
    const user = userEvent.setup()
    renderPage()
    await boardLoaded()
    const handle = within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' })
    await user.click(handle)
    await user.click(screen.getByRole('menuitemradio', { name: 'Not started' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(handle)
  })

  it('keeps a moved card in sight when its new column is longer than a page', async () => {
    const user = userEvent.setup()
    rows = [
      ...Array.from({ length: 30 }, (_, i) => task(`p${i}`, `Ongoing item ${i + 1}`, 'in_progress', inDays(10 + i))),
      task('1', 'Late firewall review', 'not_started', inDays(-3)),
    ]
    renderPage()
    await boardLoaded()
    await waitFor(() => expect(cardTitles('In progress')).toHaveLength(10))
    await user.click(within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'In progress' }))
    // 31st in its new column, past the first page, and still shown there with focus on it.
    await waitFor(() => expect(cardTitles('In progress')).toContain('Late firewall review'))
    expect(cardTitles('In progress')).toHaveLength(11)
    expect(within(column('In progress')).getByRole('button', { name: 'Show 10 more' })).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement).toBe(
      within(column('In progress')).getByRole('button', { name: 'Move Late firewall review' })))
  })

  it('takes no second move of a card until the first is saved', async () => {
    const user = userEvent.setup()
    let finish: (value: unknown) => void = () => {}
    mockApi.patch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()
    await boardLoaded()
    await user.click(within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'In progress' }))
    const handle = within(column('In progress')).getByRole('button', { name: 'Move Late firewall review' })
    // Still focusable (focus is on it), but busy: no menu, and no drag.
    expect(handle).toHaveAttribute('aria-disabled', 'true')
    await user.click(handle)
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.pointerDown(card('Late firewall review'), { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('Completed'))
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 400, clientY: 40 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 400, clientY: 40 })
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    finish({})
    await waitFor(() => expect(handle).not.toHaveAttribute('aria-disabled'))
  })

  it('puts a refused move back, and says why on the card', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('You do not have permission to change this task'), { status: 403 }))
    renderPage()
    await boardLoaded()
    await user.click(within(card('Late firewall review')).getByRole('button', { name: 'Move Late firewall review' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Completed' }))
    await waitFor(() => expect(cardTitles('Not started')).toContain('Late firewall review'))
    expect(cardTitles('Completed')).toEqual(['Restore test'])
    expect(within(card('Late firewall review')).getByRole('alert')).toHaveTextContent(/permission/)
    expect(toastMock.error).toHaveBeenCalled()
    // Back in its first column, and focus with it.
    await waitFor(() => expect(document.activeElement).toBe(
      within(column('Not started')).getByRole('button', { name: 'Move Late firewall review' })))
  })
})

describe('TasksPage board — dragging a card', () => {
  it('drops a card on another column with one PATCH', async () => {
    renderPage()
    await boardLoaded()
    const from = card('Late firewall review')
    fireEvent.pointerDown(from, { pointerId: 7, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('In progress'))
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 300, clientY: 60 })
    expect(column('In progress')).toHaveClass('tasks-board-col--drop')
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 300, clientY: 60 })
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'in_progress' })
    await waitFor(() => expect(cardTitles('In progress')).toContain('Late firewall review'))
  })

  it('drops on the folded Won’t do rail by asking for the reason', async () => {
    renderPage()
    await boardLoaded()
    fireEvent.pointerDown(card('Access review'), { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(document.querySelector('[data-board-column="wont_do"]'))
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 900, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 900, clientY: 60 })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: /won.t do/i })).toBeInTheDocument()
  })

  it('changes nothing, and opens nothing, when a drag ends on its own column', async () => {
    renderPage()
    await boardLoaded()
    const from = card('Late firewall review')
    fireEvent.pointerDown(from, { pointerId: 3, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('Not started'))
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 40, clientY: 90 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 40, clientY: 90 })
    fireEvent.click(from.querySelector('.tasks-card-top')!)
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(onTaskItemChange).not.toHaveBeenCalled()
  })

  it('does not start a drag for a small slip of the pointer: that is a click', async () => {
    renderPage()
    await boardLoaded()
    const from = card('Late firewall review')
    fireEvent.pointerDown(from, { pointerId: 4, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('In progress'))
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 43, clientY: 41 })
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 43, clientY: 41 })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(column('In progress')).not.toHaveClass('tasks-board-col--drop')
  })

  it('cancels a drag on Escape', async () => {
    renderPage()
    await boardLoaded()
    fireEvent.pointerDown(card('Late firewall review'), { pointerId: 5, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('Completed'))
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 600, clientY: 60 })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.pointerUp(window, { pointerId: 5, clientX: 600, clientY: 60 })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(column('Completed')).not.toHaveClass('tasks-board-col--drop')
  })

  it('on a touch screen drags only from the handle, so a finger on a card still scrolls', async () => {
    renderPage()
    await boardLoaded()
    const from = card('Late firewall review')
    pointerOver(column('In progress'))
    // A finger on the card itself (not on any of its controls) scrolls; it does not drag.
    fireEvent.pointerDown(from.querySelector('.tasks-card-top')!, { pointerId: 6, pointerType: 'touch', clientX: 40, clientY: 40 })
    fireEvent.pointerMove(window, { pointerId: 6, clientX: 300, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 6, clientX: 300, clientY: 60 })
    expect(from).not.toHaveClass('tasks-card--lifted')
    expect(mockApi.patch).not.toHaveBeenCalled()

    const handle = within(from).getByRole('button', { name: 'Move Late firewall review' })
    fireEvent.pointerDown(handle, { pointerId: 8, pointerType: 'touch', clientX: 40, clientY: 40 })
    fireEvent.pointerMove(window, { pointerId: 8, clientX: 300, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 8, clientX: 300, clientY: 60 })
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'in_progress' })
  })
})

describe('TasksPage board — who may move what', () => {
  it('gives a viewer no handle, and a drag does nothing', async () => {
    role.editor = false
    renderPage()
    await boardLoaded()
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull()
    fireEvent.pointerDown(card('Late firewall review'), { pointerId: 9, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('In progress'))
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 300, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 9, clientX: 300, clientY: 60 })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(column('In progress')).not.toHaveClass('tasks-board-col--drop')
  })

  it('never moves a measurement task, and keeps its Log value', async () => {
    measurements = [measurement()]
    renderPage()
    await boardLoaded()
    const measure = await screen.findByRole('article', { name: 'Log patching within SLA' })
    expect(within(column('Not started')).getByRole('article', { name: 'Log patching within SLA' })).toBe(measure)
    expect(within(measure).queryByRole('button', { name: /^Move / })).toBeNull()
    expect(within(measure).getByRole('button', { name: 'Log value' })).toBeInTheDocument()
    fireEvent.pointerDown(measure, { pointerId: 10, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40 })
    pointerOver(column('Completed'))
    fireEvent.pointerMove(window, { pointerId: 10, clientX: 600, clientY: 60 })
    fireEvent.pointerUp(window, { pointerId: 10, clientX: 600, clientY: 60 })
    expect(mockApi.patch).not.toHaveBeenCalled()
  })
})
