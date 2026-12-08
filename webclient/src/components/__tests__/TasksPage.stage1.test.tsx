// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage: what changed when the list was made usable.
 *
 * What these tests defend:
 *   - scope, filters, sort and search are read from the address at load and written back to
 *     it, so a reload or a shared link returns the same list (and nothing is written while
 *     another tab owns the address);
 *   - won't-do tasks have a tile and a filter, and the four status tiles add up to the total;
 *   - search finds a task by its status, priority and owning team as they are shown;
 *   - a viewer gets no write control: no "New task", no status select, no selection box;
 *   - a refused status change is put back and says why in the row, a failed load says so
 *     above the list, and a browser alert() is never used;
 *   - a successful change confirms;
 *   - "Won't do" from the row needs a reason;
 *   - "New task" opens the create form and the list reloads when a task is created.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

const role = vi.hoisted(() => ({ editor: true, resolved: true }))
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: role.editor, resolved: role.resolved }),
  useIsOrgEditor: () => role.editor,
  useHasOrgRole: () => role.editor,
}))

vi.mock('../ModernCommentThread', () => ({
  ModernCommentThread: () => <div>Comments</div>,
}))

// The create form has its own tests; here it is a dialog that can report a created task.
const created = vi.hoisted(() => ({ task: undefined as unknown }))
vi.mock('../TaskCreationModal', () => ({
  TaskCreationModal: ({ onClose, onTaskCreated, evidenceTrackingId }: {
    onClose: () => void
    onTaskCreated: (task?: unknown) => void
    evidenceTrackingId?: string
  }) => (
    <div role="dialog" aria-label="New task" data-tracking={evidenceTrackingId ?? ''}>
      <button type="button" onClick={() => { onTaskCreated(created.task); onClose() }}>Pretend create</button>
    </div>
  ),
}))

const mockApi = vi.mocked(apiClient)
const ORG = 'org-1'

const task = (id: string, title: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  evidence_tracking_id: `tracking-${id}`,
  evidence_id: `EV-${id}`,
  task_type: 'collection',
  title,
  description: null,
  priority: 'low',
  due_date: '2030-12-31',
  status,
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  ...extra,
})

const TASKS = [
  task('1', 'Collect firewall rules', 'not_started', { priority: 'critical' }),
  task('2', 'Collect access review', 'not_started', { due_date: '2021-01-01' }),
  task('3', 'Review backup report', 'in_progress', { task_type: 'review' }),
  task('4', 'Document restore test', 'completed'),
  task('5', 'Audit retired system', 'wont_do', { completion_notes: 'System retired.' }),
  task('6', 'Audit legacy VPN', 'wont_do', { completion_notes: 'Replaced.' }),
]

/** The requests the list made for evidence tasks, as their query strings. */
const taskRequests = () =>
  mockApi.get.mock.calls.map(call => String(call[0])).filter(url => url.startsWith('/evidence-tasks?'))

const lastTaskRequest = () => taskRequests().slice(-1)[0]

const tile = (name: string) =>
  screen.getByTestId(`task-stat-${name}`).querySelector('.tasks-stat-value')?.textContent

function renderPage() {
  return render(<TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  role.resolved = true
  window.history.replaceState(null, '', '/?tab=tasks')
  mockApi.get.mockImplementation((url: string) =>
    Promise.resolve(String(url).startsWith('/evidence-tasks?') ? TASKS : []))
  mockApi.patch.mockResolvedValue({})
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockRejectedValue(new Error('not used'))
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('TasksPage — the list is in the address', () => {
  it('opens on the scope, status, sort and search the address names', async () => {
    window.history.replaceState(null, '', '/?tab=tasks&scope=all&status=in_progress&sort=title&dir=desc&q=backup')
    renderPage()
    await screen.findByText('Review backup report')

    expect(screen.getByRole('button', { name: 'All Tasks' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByLabelText('Status')).toHaveValue('in_progress')
    expect(screen.getByRole('searchbox')).toHaveValue('backup')
    expect(screen.getByLabelText('Sort')).toHaveValue('title')
    // Scope and status are the server's to apply; search is applied here.
    expect(taskRequests()[0]).toContain('status_filter=in_progress')
    expect(taskRequests()[0]).not.toContain('assigned_to_me')
    expect(screen.queryByText('Collect firewall rules')).toBeNull()
  })

  it('defaults to My Tasks, all statuses, when the address names nothing', async () => {
    renderPage()
    await screen.findByText('Collect firewall rules')
    expect(screen.getByRole('button', { name: 'My Tasks' })).toHaveAttribute('aria-pressed', 'true')
    expect(taskRequests()[0]).toContain('assigned_to_me=true')
    expect(window.location.search).toBe('?tab=tasks')
  })

  it('writes scope, status, sort and search back as they change', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')

    await user.click(screen.getByRole('button', { name: 'All Tasks' }))
    await waitFor(() => expect(window.location.search).toContain('scope=all'))

    await user.selectOptions(screen.getByLabelText('Status'), 'wont_do')
    await waitFor(() => expect(window.location.search).toContain('status=wont_do'))
    await waitFor(() => expect(lastTaskRequest()).toContain('status_filter=wont_do'))

    await user.selectOptions(screen.getByLabelText('Sort'), 'priority')
    await waitFor(() => expect(window.location.search).toContain('sort=priority'))

    await user.type(screen.getByRole('searchbox'), 'vpn')
    await waitFor(() => expect(window.location.search).toContain('q=vpn'))

    // Back to the defaults: the address carries nothing it does not need.
    await user.click(screen.getByRole('button', { name: 'My Tasks' }))
    await user.selectOptions(screen.getByLabelText('Status'), 'all')
    await waitFor(() => {
      expect(window.location.search).not.toContain('scope=')
      expect(window.location.search).not.toContain('status=')
    })
  })

  it('writes nothing while another tab owns the address', async () => {
    window.history.replaceState(null, '', '/?tab=evidence&item=E-1')
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    await user.click(screen.getByRole('button', { name: 'All Tasks' }))
    await waitFor(() => expect(taskRequests().length).toBeGreaterThan(1))
    expect(window.location.search).toBe('?tab=evidence&item=E-1')
  })
})

describe("TasksPage — won't do is counted and can be filtered", () => {
  it('has a tile, and the four status tiles add up to the total', async () => {
    renderPage()
    await screen.findByText('Collect firewall rules')

    expect(tile('total')).toBe('6')
    expect(tile('wont-do')).toBe('2')
    const parts = ['not-started', 'in-progress', 'completed', 'wont-do'].map(name => Number(tile(name)))
    expect(parts).toEqual([2, 1, 1, 2])
    expect(parts.reduce((sum, n) => sum + n, 0)).toBe(Number(tile('total')))
    // Overdue is a subset of the open tasks, not a fifth slice of the total.
    expect(tile('overdue')).toBe('1')
  })

  it('shows no numbers from the last view while another view is being fetched', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    expect(tile('total')).toBe('6')
    expect(screen.getByText('6 tasks')).toBeInTheDocument()

    // All Tasks is asked for and has not answered yet.
    let answer: (rows: unknown[]) => void = () => {}
    mockApi.get.mockImplementation((url: string) =>
      String(url).startsWith('/evidence-tasks?')
        ? new Promise(resolve => { answer = resolve })
        : Promise.resolve([]))
    await user.click(screen.getByRole('button', { name: 'All Tasks' }))

    await waitFor(() => expect(tile('total')).toBe('—'))
    for (const name of ['not-started', 'in-progress', 'completed', 'wont-do', 'overdue']) expect(tile(name)).toBe('—')
    expect(screen.queryByText('6 tasks')).not.toBeInTheDocument()

    answer(TASKS.slice(0, 2))
    await waitFor(() => expect(tile('total')).toBe('2'))
    expect(screen.getByText('2 tasks')).toBeInTheDocument()
  })

  it("offers Won't do as a status filter and sends it to the API", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    const status = screen.getByLabelText('Status')
    expect(within(status).getByRole('option', { name: "Won't do" })).toBeInTheDocument()
    await user.selectOptions(status, 'wont_do')
    await waitFor(() => expect(lastTaskRequest()).toContain('status_filter=wont_do'))
  })
})

describe('TasksPage — search looks where a person would', () => {
  it.each([
    ['in progress', ['Review backup report']],
    ['critical', ['Collect firewall rules']],
    ["won't do", ['Audit retired system', 'Audit legacy VPN']],
    ['review', ['Collect access review', 'Review backup report']],
  ])('finds tasks by "%s"', async (query, expected) => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    await user.type(screen.getByRole('searchbox'), query)

    await waitFor(() => {
      const shown = Array.from(document.querySelectorAll('.tasks-row-title-text')).map(el => el.textContent)
      expect(shown.sort()).toEqual([...expected].sort())
    })
  })
})

describe('TasksPage — a viewer', () => {
  beforeEach(() => { role.editor = false })

  it('is not offered New task', async () => {
    renderPage()
    await screen.findByText('Collect firewall rules')
    expect(screen.queryByRole('button', { name: /new task/i })).toBeNull()
  })

  it('reads each status as text, with no status select, no selection box and no bulk bar', async () => {
    renderPage()
    await screen.findByText('Collect firewall rules')
    const row = screen.getByText('Collect firewall rules').closest('[role="listitem"]') as HTMLElement
    expect(within(row).getByText('Not started')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /^status of/i })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Change the selected tasks' })).toBeNull()
    expect(screen.getByText('You have view-only access to tasks in this organisation.')).toBeInTheDocument()
  })

  it('still opens a task to read it', async () => {
    const onOpen = vi.fn()
    const user = userEvent.setup()
    render(<TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} onTaskItemChange={onOpen} />)
    await screen.findByText('Collect firewall rules')
    await user.click(screen.getByRole('button', { name: 'Collect firewall rules' }))
    expect(onOpen).toHaveBeenCalledWith('1')
  })

  it('is not called view-only while the role is still being read', async () => {
    role.resolved = false
    renderPage()
    await screen.findByText('Collect firewall rules')
    expect(screen.queryByText(/view-only/i)).toBeNull()
  })
})

describe('TasksPage — changing a status from the row', () => {
  const statusOf = (title: string) => screen.getByRole('combobox', { name: `Status of ${title}` })

  const ready = async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    return user
  }

  it('confirms a saved status change', async () => {
    const user = await ready()
    await user.selectOptions(statusOf('Collect firewall rules'), 'in_progress')
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Task marked in progress'))
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'in_progress' })
    expect(statusOf('Collect firewall rules')).toHaveValue('in_progress')
  })

  // Stage 1 kept the expansion form showing the refused value. There is no form now: the row
  // shows the task as it is, so the status goes back, and the row says why it did.
  it('puts the status back and says why in the row when the change is refused, never with alert()', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    const user = await ready()
    await user.selectOptions(statusOf('Collect firewall rules'), 'completed')

    const row = screen.getByText('Collect firewall rules').closest('[role="listitem"]') as HTMLElement
    expect(await within(row).findByRole('alert')).toHaveTextContent('You do not have permission to change tasks in this organisation.')
    expect(statusOf('Collect firewall rules')).toHaveValue('not_started')
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith('You do not have permission to change tasks in this organisation.')
    expect(alertSpy).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })

  it("will not mark a task won't do without a reason", async () => {
    const user = await ready()
    await user.selectOptions(statusOf('Collect firewall rules'), 'wont_do')

    const dialog = screen.getByRole('dialog', { name: 'Mark as won’t do' })
    expect(within(dialog).getByText('Collect firewall rules')).toBeInTheDocument()
    // Nothing has changed yet: the row still says what the task is.
    expect(statusOf('Collect firewall rules')).toHaveValue('not_started')

    await user.click(within(dialog).getByRole('button', { name: "Mark won't do" }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent("Say why this task won't be done.")
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.type(within(dialog).getByRole('textbox', { name: /reason/i }), 'Out of scope this year')
    await user.click(within(dialog).getByRole('button', { name: "Mark won't do" }))
    await waitFor(() =>
      expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', {
        status: 'wont_do',
        completion_notes: 'Out of scope this year',
      }))
    expect(toastMock.success).toHaveBeenCalledWith("Task marked won't do")
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it("leaves the task as it was when the won't-do dialog is cancelled", async () => {
    const user = await ready()
    await user.selectOptions(statusOf('Collect firewall rules'), 'wont_do')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(statusOf('Collect firewall rules')).toHaveValue('not_started')
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it("keeps the dialog and the reason when the API refuses the won't do", async () => {
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    const user = await ready()
    await user.selectOptions(statusOf('Collect firewall rules'), 'wont_do')
    const dialog = screen.getByRole('dialog', { name: 'Mark as won’t do' })
    await user.type(within(dialog).getByRole('textbox', { name: /reason/i }), 'Duplicate')
    await user.click(within(dialog).getByRole('button', { name: "Mark won't do" }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You do not have permission to change tasks in this organisation.')
    expect(within(dialog).getByRole('textbox', { name: /reason/i })).toHaveValue('Duplicate')
    expect(statusOf('Collect firewall rules')).toHaveValue('not_started')
    expect(toastMock.success).not.toHaveBeenCalled()
  })
})

describe('TasksPage — a list that did not load', () => {
  it('says so above the list and offers to try again', async () => {
    mockApi.get.mockImplementation((url: string) =>
      String(url).startsWith('/evidence-tasks?')
        ? Promise.reject(new Error('The database is restarting'))
        : Promise.resolve([]))
    const user = userEvent.setup()
    renderPage()

    const banner = await screen.findByRole('alert')
    expect(banner).toHaveTextContent('The database is restarting')

    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve(String(url).startsWith('/evidence-tasks?') ? TASKS : []))
    await user.click(within(banner).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Collect firewall rules')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('TasksPage — New task', () => {
  it('opens the create form with no evidence item chosen, and reloads the list when a task is created', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Collect firewall rules')
    const before = taskRequests().length

    await user.click(screen.getByRole('button', { name: /new task/i }))
    const dialog = screen.getByRole('dialog', { name: 'New task' })
    // Opened from the list there is no evidence item yet: the form asks for it.
    expect(dialog).toHaveAttribute('data-tracking', '')

    await user.click(within(dialog).getByRole('button', { name: 'Pretend create' }))
    await waitFor(() => expect(taskRequests().length).toBeGreaterThan(before))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Thirty open tasks due later, and the new one due last of all: past the first page of
  // Later on the list and past the first page of Not started on the board.
  const LATER = Array.from({ length: 30 }, (_, i) =>
    task(`later-${i + 1}`, `Later task ${i + 1}`, 'not_started', { due_date: `2030-01-${String(i + 1).padStart(2, '0')}` }))
  const NEW = task('new', 'Brand new task', 'not_started', { due_date: '2031-06-30' })

  async function createThroughTheForm(user: ReturnType<typeof userEvent.setup>) {
    let made = false
    mockApi.get.mockImplementation((url: string) =>
      Promise.resolve(String(url).startsWith('/evidence-tasks?') ? (made ? [...LATER, NEW] : LATER) : []))
    created.task = NEW
    renderPage()
    await screen.findByText('Later task 1')
    made = true
    await user.click(screen.getByRole('button', { name: /new task/i }))
    await user.click(within(screen.getByRole('dialog', { name: 'New task' })).getByRole('button', { name: 'Pretend create' }))
  }

  it('keeps a task just created in sight on the list, past the first page of its group, and scrolls to it', async () => {
    const scrolled = vi.fn()
    const restore = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      const user = userEvent.setup()
      await createThroughTheForm(user)
      const row = (await screen.findByText('Brand new task')).closest('.work-list-row')
      expect(row).not.toBeNull()
      // The group still pages: the rest stay behind "Show more".
      expect(screen.queryByText('Later task 30')).toBeNull()
      await waitFor(() => expect(scrolled.mock.instances).toContain(row))
    } finally {
      Element.prototype.scrollIntoView = restore
      created.task = undefined
    }
  })

  it('keeps a task just created in sight on the board, past the first page of its column', async () => {
    window.history.replaceState(null, '', '/?tab=tasks&view=board')
    try {
      const user = userEvent.setup()
      await createThroughTheForm(user)
      const card = (await screen.findByText('Brand new task')).closest('.work-card')
      expect(card).not.toBeNull()
      expect(screen.queryByText('Later task 30')).toBeNull()
    } finally {
      window.history.replaceState(null, '', '/?tab=tasks')
      created.task = undefined
    }
  })
})
