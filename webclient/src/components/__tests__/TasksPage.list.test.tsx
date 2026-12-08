// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage: the list view of stage 2.
 *
 * What these tests defend:
 *   - rows are grouped Overdue / Due this week / Later / Closed, in that order, each with its
 *     count; an empty group is not drawn; Closed is folded away unless it is all there is;
 *   - each group shows 25 rows at a time, with "Show 25 more" and "Show all", so a list of
 *     200+ does not draw every row at once;
 *   - a group's box selects only the rows it shows;
 *   - the bulk bar sets a status on every selected task, one PATCH each, skips those already
 *     there, and names each task the API refused with its reason, keeping those selected;
 *   - bulk won't do asks for one reason and keeps it with each task;
 *   - a status change is said in the page's live region as well as shown.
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

// Callable as toast(), with .success and .error, as react-hot-toast is.
const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

const role = vi.hoisted(() => ({ editor: true, resolved: true }))
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: role.editor, resolved: role.resolved }),
  useIsOrgEditor: () => role.editor,
  useHasOrgRole: () => role.editor,
}))

vi.mock('../ModernCommentThread', () => ({ ModernCommentThread: () => <div>Comments</div> }))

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
  priority: 'medium',
  due_date: due,
  status,
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  ...extra,
})

const MIXED = [
  task('1', 'Late firewall review', 'not_started', inDays(-3)),
  task('2', 'Late access review', 'in_progress', inDays(-1)),
  task('3', 'Backup check this week', 'not_started', inDays(3)),
  task('4', 'Quarterly policy review', 'not_started', inDays(40)),
  task('5', 'Undated inventory', 'not_started', null),
  task('6', 'Done restore test', 'completed', inDays(-10)),
  task('7', 'Retired system audit', 'wont_do', inDays(-20), { completion_notes: 'Retired.' }),
]

let rows: unknown[] = MIXED

function renderPage() {
  return render(<TasksPage organizationId={ORG} onNavigateToEvidence={vi.fn()} />)
}

const groupOrder = () =>
  [...document.querySelectorAll('[data-group]')].map(el => el.getAttribute('data-group'))

const group = (name: string) => screen.getByRole('region', { name })

const titlesIn = (name: string) =>
  within(group(name)).getAllByRole('listitem').map(r => r.querySelector('.tasks-row-title-text')?.textContent)

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  role.resolved = true
  rows = MIXED
  window.history.replaceState(null, '', '/?tab=tasks')
  mockApi.get.mockImplementation((url: string) =>
    Promise.resolve(String(url).startsWith('/evidence-tasks?') ? rows : []))
  mockApi.patch.mockResolvedValue({})
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockRejectedValue(new Error('not used'))
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('TasksPage list — grouped by how soon the work is due', () => {
  it('draws Overdue, Due this week, Later and Closed in that order, each with its count', async () => {
    renderPage()
    await screen.findByText('Late firewall review')

    expect(groupOrder()).toEqual(['overdue', 'week', 'later', 'closed'])
    expect(titlesIn('Overdue')).toEqual(['Late firewall review', 'Late access review'])
    expect(titlesIn('Due this week')).toEqual(['Backup check this week'])
    // No due date is not urgent: it waits with Later.
    expect(titlesIn('Later')).toEqual(['Quarterly policy review', 'Undated inventory'])

    const counts = [...document.querySelectorAll('.work-list-group-count')].map(el => el.textContent)
    expect(counts).toEqual(['2', '1', '2', '2'])
  })

  it('folds Closed away, says how many it holds, and opens it when asked', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')

    const toggle = screen.getByRole('button', { name: 'Closed' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Done restore test')).toBeNull()
    expect(screen.getByText(/7 tasks/)).toHaveTextContent('7 tasks · 2 closed hidden')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(titlesIn('Closed')).toEqual(['Done restore test', 'Retired system audit'])
    expect(screen.getByText('7 tasks')).not.toHaveTextContent('hidden')
  })

  it('draws no heading for a group with nothing in it', async () => {
    rows = [MIXED[3], MIXED[4]]
    renderPage()
    await screen.findByText('Quarterly policy review')
    expect(groupOrder()).toEqual(['later'])
    expect(screen.queryByRole('region', { name: 'Overdue' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Closed' })).toBeNull()
  })

  it('opens Closed by itself when closed tasks are all the list holds', async () => {
    rows = [MIXED[5], MIXED[6]]
    renderPage()
    await screen.findByText('Done restore test')
    expect(screen.getByRole('button', { name: 'Closed' })).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('TasksPage list — 25 rows at a time', () => {
  const many = (n: number, prefix: string, due: string) =>
    Array.from({ length: n }, (_, i) => task(`${prefix}${i}`, `${prefix} task ${String(i).padStart(3, '0')}`, 'not_started', due))

  it('shows 25 of a long group, then 25 more, then all of them', async () => {
    rows = many(60, 'Later', inDays(30))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Later task 000')

    const later = group('Later')
    expect(within(later).getAllByRole('listitem')).toHaveLength(25)
    expect(within(later).getByText('Showing 25 of 60')).toBeInTheDocument()
    // The count in the heading and above the list is the whole group, not the page.
    expect(within(later).getByText('60')).toBeInTheDocument()
    expect(screen.getByText('60 tasks')).toBeInTheDocument()

    await user.click(within(later).getByRole('button', { name: 'Show 25 more' }))
    expect(within(later).getAllByRole('listitem')).toHaveLength(50)
    expect(within(later).getByRole('button', { name: 'Show 10 more' })).toBeInTheDocument()

    await user.click(within(later).getByRole('button', { name: 'Show all 60' }))
    expect(within(later).getAllByRole('listitem')).toHaveLength(60)
    expect(within(later).queryByText(/^Showing/)).toBeNull()
  })

  it('pages each group on its own', async () => {
    rows = [...many(30, 'Overdue', inDays(-2)), ...many(5, 'Later', inDays(30))]
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Overdue task 000')

    expect(within(group('Overdue')).getAllByRole('listitem')).toHaveLength(25)
    expect(within(group('Later')).getAllByRole('listitem')).toHaveLength(5)
    expect(within(group('Later')).queryByText(/^Showing/)).toBeNull()

    await user.click(within(group('Overdue')).getByRole('button', { name: 'Show all 30' }))
    expect(within(group('Overdue')).getAllByRole('listitem')).toHaveLength(30)
  })

  it("selects with a group's box only the rows that group shows", async () => {
    rows = many(30, 'Later', inDays(30))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Later task 000')

    await user.click(screen.getByRole('checkbox', { name: 'Select the 25 shown in Later' }))
    expect(screen.getByRole('region', { name: 'Change the selected tasks' })).toHaveTextContent('25 selected')
  })
})

describe('TasksPage list — changing several tasks at once', () => {
  const select = async (user: ReturnType<typeof userEvent.setup>, ...titles: string[]) => {
    for (const title of titles) await user.click(screen.getByRole('checkbox', { name: `Select ${title}` }))
  }
  const bar = () => screen.getByRole('region', { name: 'Change the selected tasks' })

  it('has no bulk bar until something is selected', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    expect(screen.queryByRole('region', { name: 'Change the selected tasks' })).toBeNull()
    await select(user, 'Late firewall review')
    expect(bar()).toHaveTextContent('1 selected')
  })

  it('sets a status on each selected task, one PATCH each, and clears the selection', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await select(user, 'Late firewall review', 'Backup check this week', 'Quarterly policy review')

    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'in_progress')

    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(3))
    for (const id of ['1', '3', '4']) expect(mockApi.patch).toHaveBeenCalledWith(`/evidence-tasks/${id}`, { status: 'in_progress' })
    expect(toastMock.success).toHaveBeenCalledWith('3 tasks marked in progress.')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Change the selected tasks' })).toBeNull())
    expect(screen.getByRole('combobox', { name: 'Status of Late firewall review' })).toHaveValue('in_progress')
  })

  it('skips a selected task that already has that status', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    // Late access review is already in progress.
    await select(user, 'Late firewall review', 'Late access review')
    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'in_progress')
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('1 task marked in progress.'))
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/1', { status: 'in_progress' })
  })

  it('names each task the API refused, with its reason, and keeps only those selected', async () => {
    mockApi.patch.mockImplementation((url: string) =>
      url === '/evidence-tasks/3'
        ? Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
        : Promise.resolve({}))
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await select(user, 'Late firewall review', 'Backup check this week', 'Quarterly policy review')

    await user.selectOptions(within(bar()).getByLabelText('Set status of the selected tasks'), 'completed')

    const failures = await screen.findByText('1 task was not changed')
    const panel = failures.closest('[role="alert"]') as HTMLElement
    expect(within(panel).getByRole('listitem')).toHaveTextContent(
      'Backup check this week: You do not have permission to change tasks in this organisation.')
    expect(toastMock.error).toHaveBeenCalledWith('2 of 3 tasks marked completed. 1 could not be changed.')
    expect(bar()).toHaveTextContent('1 selected')
    expect(screen.getByRole('checkbox', { name: 'Select Backup check this week' })).toBeChecked()
    // The two that changed are closed now; the refused one is still where it was.
    expect(screen.getByRole('combobox', { name: 'Status of Backup check this week' })).toHaveValue('not_started')
    expect(within(group('Closed')).getByText('4')).toBeInTheDocument()
  })

  it("asks one reason for a bulk won't do and keeps it with each task", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await select(user, 'Late firewall review', 'Late access review')

    await user.click(within(bar()).getByRole('button', { name: 'Won’t do…' }))
    const dialog = screen.getByRole('dialog', { name: 'Mark as won’t do' })
    expect(dialog).toHaveTextContent('This closes 2 tasks without the work being done. They stop counting')

    await user.click(within(dialog).getByRole('button', { name: "Mark won't do" }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent("Say why these tasks won't be done.")
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.type(within(dialog).getByRole('textbox', { name: /reason/i }), 'Replaced by the new audit')
    await user.click(within(dialog).getByRole('button', { name: "Mark won't do" }))

    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(2))
    for (const id of ['1', '2']) {
      expect(mockApi.patch).toHaveBeenCalledWith(`/evidence-tasks/${id}`, {
        status: 'wont_do',
        completion_notes: 'Replaced by the new audit',
      })
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toastMock.success).toHaveBeenCalledWith("2 tasks marked won't do.")
    expect(screen.queryByRole('region', { name: 'Overdue' })).toBeNull()
  })

  it('clears the selection on request', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await select(user, 'Late firewall review')
    await user.click(within(bar()).getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByRole('region', { name: 'Change the selected tasks' })).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Select Late firewall review' })).not.toBeChecked()
  })

  it('lets go of a selected row that a search hides', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await select(user, 'Late firewall review', 'Backup check this week')
    await user.type(screen.getByRole('searchbox'), 'backup')
    await waitFor(() => expect(bar()).toHaveTextContent('1 selected'))
  })
})

describe('TasksPage list — said as well as shown', () => {
  it('announces a status change in the live region', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Late firewall review')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Status of Late firewall review' }), 'completed')
    const live = document.querySelector('[aria-live="polite"].tasks-sr-only') as HTMLElement
    await waitFor(() => expect(live).toHaveTextContent('Late firewall review moved to completed.'))
  })
})

describe('TasksPage list — the status control while it saves', () => {
  it('stays focusable while it saves, and takes no second change until then', async () => {
    const user = userEvent.setup()
    let finish: (value: unknown) => void = () => {}
    mockApi.patch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderPage()
    const select = await screen.findByRole('combobox', { name: 'Status of Late firewall review' })
    await user.selectOptions(select, 'in_progress')
    // A disabled control drops keyboard focus; this one only says it is busy.
    expect(select).not.toBeDisabled()
    expect(select).toHaveAttribute('aria-disabled', 'true')
    await user.selectOptions(select, 'completed')
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(select).toHaveValue('in_progress')
    finish({})
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled'))
  })
})

describe("TasksPage list — the won't do reason", () => {
  it('keeps Tab inside the dialog, and gives focus back to the status control when it closes', async () => {
    const user = userEvent.setup()
    renderPage()
    const select = await screen.findByRole('combobox', { name: 'Status of Late firewall review' })
    await user.selectOptions(select, 'wont_do')
    const dialog = screen.getByRole('dialog', { name: /won.t do/i })
    expect(document.activeElement).toBe(within(dialog).getByRole('textbox'))
    // Round the dialog's controls and back, never out to the page behind it.
    for (let i = 0; i < 6; i += 1) {
      await user.tab()
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(select)
  })
})

describe('TasksPage list — the Created column', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('prints the day a task was created where the reader is, not the UTC day', async () => {
    // 02:00 UTC on 5 December is still the evening of 4 December in New York.
    vi.stubEnv('TZ', 'America/New_York')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
    // The zone must really have changed, or this test proves nothing on a machine in UTC.
    const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date())
    expect(new Date().getHours()).toBe(Number(hour))
    rows = [task('1', 'Created late in the evening', 'not_started', inDays(30), { created_at: '2026-12-05T02:00:00Z' })]

    renderPage()
    const row = (await screen.findByText('Created late in the evening')).closest('.work-list-row') as HTMLElement
    expect(row.querySelector('.tasks-created-date')).toHaveTextContent('Dec 4, 2026')
  })
})
