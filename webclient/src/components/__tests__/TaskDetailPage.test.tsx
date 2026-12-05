// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage: one task, read and changed in place.
 *
 * What these tests defend:
 *   - the breadcrumb names the task by its short id (its title when it has none) and the
 *     database id is shown nowhere;
 *   - the pager's "of N" is the list's own row count when the list hands it over;
 *   - there is no page-wide "Save changes": each field sends a PATCH carrying only itself,
 *     answers "Saved" beside the field, and shows the API's reason when it is refused;
 *   - a headline action (complete, won't do, reopen) confirms with a toast and, when the
 *     API refuses, says so in the page; nothing fails quietly;
 *   - "Won't do" asks for a reason and keeps it as the completion notes;
 *   - a closed task can be reopened;
 *   - completion notes are shown, wherever they were typed;
 *   - a viewer is given no control that would only answer 403;
 *   - due wording is what a person would say ("1 day overdue", "Due today");
 *   - the owning team comes from the same resolution as the list;
 *   - the developer note about a missing status-history endpoint is gone;
 *   - the properties panel names the evidence owner and says when (and by what) the task was made;
 *   - evidence can be added from the task by editors, with the evidence item's own upload, and not by viewers.
 */
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import TaskDetailPage from '../TaskDetailPage'

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))
// The page's actions sit in its top bar, under the app's top-right toasts: a confirmation
// raised while the page stays open goes to the bottom right, so it never covers the next action.
const BELOW_THE_ACTIONS = { position: 'bottom-right' }

// Both role hooks read AuthContext; without these the render dies with
// "useAuth must be used within AuthProvider" rather than testing anything.
const role = vi.hoisted(() => ({ editor: true, resolved: true, admin: false }))
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: role.editor, resolved: role.resolved }),
}))
vi.mock('../../hooks/useIsOrgAdmin', () => ({
  useIsOrgAdmin: () => role.admin,
}))

// Ownership is resolved by a hook the list shares; here it is a fixed answer.
const ownership = vi.hoisted(() => ({
  value: {
    team: { id: 'team-soc', name: 'Security Operations', person_name: null, person_user_id: null, has_owner: true },
    source: 'evidence',
  } as unknown,
}))
vi.mock('../../hooks/useTaskTeamOwnership', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useTaskTeamOwnership')>()),
  useTaskTeamOwnership: () => ({
    ownershipFor: () => ownership.value,
    resolved: true,
    teams: [],
    error: null,
    loading: false,
  }),
}))
vi.mock('../../hooks/useOrgMemberTypes', () => ({
  useOrgMemberTypes: () => ({ memberTypeOf: () => undefined, loaded: true }),
}))
// The people who can be given a task: a fixed answer here; the hook has its own test.
const assignable = vi.hoisted(() => ({
  members: [] as { id: string; name: string }[], loaded: true, failed: false,
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => assignable,
}))

// The team field is tested in its own file; here it is a select that reports the choice.
vi.mock('../TaskOwningTeamField', () => ({
  default: ({ value, onChange, disabled }: {
    value: string | null
    onChange: (teamId: string | null) => void
    disabled?: boolean
  }) => (
    <select
      aria-label="Owning team for this task"
      value={value ?? ''}
      disabled={disabled}
      onChange={e => onChange(e.target.value || null)}
    >
      <option value="">Inherit from the evidence item</option>
      <option value="team-grc">GRC</option>
    </select>
  ),
}))

vi.mock('../ModernCommentThread', () => ({
  ModernCommentThread: ({ commentableId }: { commentableId: string }) => (
    <div data-testid={`comment-thread-${commentableId}`}>Comments</div>
  ),
}))

// The evidence item's own upload is tested with the evidence page; here it shows which item it would add to.
vi.mock('../evidence/EvidenceFileUpload', () => ({
  EvidenceFileUpload: ({ evidenceId, onUploadComplete }: { evidenceId: string; onUploadComplete?: () => void }) => (
    <div data-testid="evidence-upload">
      Upload to {evidenceId}
      <button type="button" onClick={() => onUploadComplete?.()}>Finish upload</button>
    </div>
  ),
}))

import { apiClient } from '../../data/apiClient'
const mockApi = vi.mocked(apiClient)

// ── Fixtures ─────────────────────────────────────────────────────────────────

const TASK_A = {
  id: 'task-001',
  evidence_tracking_id: 'et-a',
  evidence_id: 'E-0134',
  task_type: 'collection',
  title: 'Collect JumpCloud MDM evidence',
  description: 'Export device inventory from JumpCloud admin console.',
  priority: 'high',
  due_date: '2026-08-28',
  status: 'in_progress',
  assigned_user_id: 'u-1',
  owning_team_id: null,
  completion_notes: null as string | null,
  created_at: '2026-07-01T09:00:00Z',
  frequency: 'quarterly',
  method_of_collection: 'API export',
  assigned_user: { id: 'u-1', email: 'neve@example.com', display_name: 'Neve' },
}

const TASK_B = {
  id: 'task-002',
  evidence_tracking_id: 'et-b',
  evidence_id: 'E-0199',
  task_type: 'review',
  title: 'Review security posture',
  description: null,
  priority: 'low',
  due_date: '2026-09-15',
  status: 'not_started',
  assigned_user_id: null,
  owning_team_id: null,
  frequency: null,
  method_of_collection: null,
  assigned_user: null,
}

const TASKS = [TASK_A, TASK_B]

function makeProps(overrides?: Partial<Parameters<typeof TaskDetailPage>[0]>) {
  return {
    organizationId: 'org-1',
    taskId: 'task-001',
    visibleTasks: TASKS,
    onTaskItemChange: vi.fn(),
    onNavigateToEvidence: vi.fn(),
    ...overrides,
  }
}

async function renderPage(overrides?: Partial<Parameters<typeof TaskDetailPage>[0]>) {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(<TaskDetailPage {...makeProps(overrides)} />)
  })
  return result
}

/** The task the page will load, with the fields a test cares about changed. */
function loads(task: Record<string, unknown>) {
  mockApi.get.mockResolvedValue(task)
}

const apiError = (message: string, status?: number) => Object.assign(new Error(message), { status })
const chips = () => document.querySelector('.task-detail-page-chips-row') as HTMLElement

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  role.resolved = true
  role.admin = false
  assignable.members = []
  assignable.loaded = true
  assignable.failed = false
  mockApi.get.mockImplementation((url: string) => {
    if (url.includes('/evidence-tasks/task-002')) return Promise.resolve(TASK_B)
    return Promise.resolve(TASK_A)
  })
  mockApi.patch.mockResolvedValue({})
})

afterEach(() => {
  vi.useRealTimers()
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('TaskDetailPage — breadcrumb + pager', () => {
  it('renders breadcrumb with "Task Management" back link', async () => {
    await renderPage()
    expect(screen.getByRole('button', { name: /task management/i })).toBeInTheDocument()
  })

  it('names the task by its title and shows its database id nowhere', async () => {
    const { container } = await renderPage()
    expect(container.querySelector('.task-detail-breadcrumb-current')).toHaveTextContent('Collect JumpCloud MDM evidence')
    expect(container.querySelector('.task-detail-breadcrumb-id, .task-detail-header-id')).toBeNull()
    expect(container.textContent).not.toContain('task-001')
  })

  it('names the task by its short id when it has one, in place of the title', async () => {
    loads({ ...TASK_A, task_number: 142, display_id: 'TSK-0142' })
    const { container } = await renderPage()
    await waitFor(() =>
      expect(container.querySelector('.task-detail-breadcrumb-id')).toHaveTextContent('TSK-0142'))
    expect(container.querySelector('.task-detail-breadcrumb-current')).toBeNull()
    // The same id leads the chips above the title; the stylesheet shows that one on a phone, where the bar has no room.
    expect(container.querySelector('.task-detail-page-chips-row > .task-detail-header-id')).toHaveTextContent('TSK-0142')
    // The title is still the page's heading, and the database id is still shown nowhere.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Collect JumpCloud MDM evidence')
    expect(container.textContent).not.toContain('task-001')
  })

  it('renders "k of N in view" pager text', async () => {
    await renderPage()
    expect(screen.getByText(/1 of 2 in view/i)).toBeInTheDocument()
  })

  it("counts the list's own rows when the list hands over the position", async () => {
    // 203 rows in the list, seven of them measurement rows the pager cannot step onto:
    // the count is still the list's, not the 196 this page can open.
    await renderPage({ listPosition: { index: 4, total: 203 } })
    expect(screen.getByText('5 of 203 in view')).toBeInTheDocument()
  })

  it('renders "— of N in view" when task not in filtered list', async () => {
    await renderPage({ taskId: 'task-999', visibleTasks: TASKS })
    expect(screen.getByText(/— of 2 in view/i)).toBeInTheDocument()
  })

  it('renders "— of N in view" against the list count when the list does not show the task', async () => {
    await renderPage({ taskId: 'task-999', listPosition: { index: -1, total: 203 } })
    expect(screen.getByText('— of 203 in view')).toBeInTheDocument()
  })

  it('back button calls onTaskItemChange with null', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.click(screen.getByRole('button', { name: /task management/i }))
    expect(onTaskItemChange).toHaveBeenCalledWith(null)
  })

  it('prev button is disabled at first item', async () => {
    await renderPage()
    expect(screen.getByRole('button', { name: /previous/i })).toBeDisabled()
  })

  it('next button navigates to second task', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(onTaskItemChange).toHaveBeenCalledWith('task-002')
  })

  it('next button disabled at last item', async () => {
    await renderPage({ taskId: 'task-002' })
    expect(screen.getByRole('button', { name: /next/i })).toBeDisabled()
  })
})

describe('TaskDetailPage — header', () => {
  it('shows the type above the title, and the status and priority once, in the properties', async () => {
    await renderPage()
    expect(within(chips()).getByText('Collection')).toBeInTheDocument()
    const props = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(props).getByLabelText('Status')).toHaveDisplayValue('In progress')
    expect(within(props).getByLabelText('Priority')).toHaveDisplayValue('High')
    expect(within(chips()).queryByText('In progress')).toBeNull()
    expect(within(chips()).queryByText(/priority/i)).toBeNull()
  })

  it('has no page-wide "Save changes": there is nothing for it to save', async () => {
    await renderPage()
    expect(screen.queryByRole('button', { name: /save changes/i })).toBeNull()
  })

  it('renders task title as the page heading', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 1, name: /collect jumpcloud mdm evidence/i })).toBeInTheDocument()
  })

  it.each([
    ['2026-08-27', '1 day overdue'],
    ['2026-08-20', '8 days overdue'],
    ['2026-08-28', 'Due today'],
    ['2026-08-29', 'Due tomorrow'],
    ['2026-09-02', 'Due in 5 days'],
  ])('says how far off a due date of %s is as "%s"', async (due, words) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 7, 28, 15, 0, 0))
    loads({ ...TASK_A, due_date: due })
    await renderPage()
    expect(within(chips()).getByText(words)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/\b1 days\b|\b0 days\b/)
  })

  it('says nothing about a due date on a closed task', async () => {
    loads({ ...TASK_A, status: 'completed' })
    await renderPage()
    expect(document.body.textContent).not.toMatch(/overdue|due in|due today/i)
  })
})

describe('TaskDetailPage — what the task is', () => {
  it('renders the description', async () => {
    await renderPage()
    expect(screen.getByText(/export device inventory/i)).toBeInTheDocument()
  })

  it('shows completion notes typed anywhere, such as the list row', async () => {
    loads({ ...TASK_A, status: 'completed', completion_notes: 'Exported 214 devices on 3 Dec.' })
    await renderPage()
    expect(screen.getByRole('heading', { name: 'Completion notes' })).toBeInTheDocument()
    expect(screen.getByText('Exported 214 devices on 3 Dec.')).toBeInTheDocument()
  })

  it("labels the notes of a won't-do task as its reason", async () => {
    loads({ ...TASK_A, status: 'wont_do', completion_notes: 'System retired in November.' })
    await renderPage()
    expect(screen.getByRole('heading', { name: "Reason it won't be done" })).toBeInTheDocument()
    expect(screen.getByText('System retired in November.')).toBeInTheDocument()
  })

  it('names the evidence item with how it is collected', async () => {
    await renderPage()
    expect(screen.getByText('E-0134')).toBeInTheDocument()
    expect(screen.getByText(/collected quarterly/i)).toBeInTheDocument()
    expect(screen.getByText(/api export/i)).toBeInTheDocument()
  })

  it('"Open evidence item" fires onNavigateToEvidence', async () => {
    const onNavigateToEvidence = vi.fn()
    await renderPage({ onNavigateToEvidence })
    expect(onNavigateToEvidence).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open evidence item' }))
    expect(onNavigateToEvidence).toHaveBeenCalledWith('E-0134')
  })

  it('renders the comment thread and no developer note', async () => {
    const { container } = await renderPage()
    expect(screen.getByTestId('comment-thread-task-001')).toBeInTheDocument()
    expect(container.querySelector('.task-detail-activity-deviation')).toBeNull()
    expect(container.textContent).not.toMatch(/endpoint|status history/i)
  })

  it('names the assignee as the person doing the task, beside the team that owns it', async () => {
    role.editor = false
    await renderPage()
    const details = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(details).getByText('Assignee')).toBeInTheDocument()
    expect(within(details).getByText('Neve')).toBeInTheDocument()
    // A stored person is the assignee, not a leftover: nothing calls them legacy.
    expect(details.textContent).not.toMatch(/legacy/i)
    // The team, from the same resolution the list uses: not the evidence item's owner as a person.
    expect(within(details).getByText('Security Operations')).toBeInTheDocument()
  })
})

describe('TaskDetailPage — the assignee', () => {
  const NEVE = { id: 'u-1', name: 'Neve' }
  const OMAR = { id: 'u-2', name: 'Omar Haddad' }

  beforeEach(() => {
    assignable.members = [NEVE, OMAR]
    assignable.loaded = true
    assignable.failed = false
  })

  it('sits straight after the status and before the owning team', async () => {
    await renderPage()
    const labels = Array.from(document.querySelectorAll('.task-detail-props .task-detail-prop-label')).map(el => el.textContent)
    expect(labels.slice(0, 2)).toEqual(['Status', 'Assignee'])
    const assignee = screen.getByLabelText('Assignee')
    const team = document.querySelector('.task-detail-prop--team') as HTMLElement
    expect(assignee.compareDocumentPosition(team) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('offers "Unassigned" and the people who can take a task, with the stored person chosen', async () => {
    await renderPage()
    const field = screen.getByLabelText('Assignee') as HTMLSelectElement
    expect(Array.from(field.options).map(o => o.textContent)).toEqual(['Unassigned', 'Neve', 'Omar Haddad'])
    expect(field.value).toBe('u-1')
  })

  it('hands the task to someone with a PATCH that carries only the assignee, and says "Saved"', async () => {
    mockApi.patch.mockResolvedValue({
      assigned_user_id: 'u-2', assigned_user: { id: 'u-2', email: 'omar@example.com', display_name: 'Omar Haddad' },
    })
    const onTaskUpdated = vi.fn()
    await renderPage({ onTaskUpdated })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: 'u-2' } })
    })
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { assigned_user_id: 'u-2' })
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('u-2')
    expect(screen.getByText('Saved')).toBeInTheDocument()
    // The list behind the page is handed the person as the API named them, for its row.
    expect(onTaskUpdated).toHaveBeenCalledWith(expect.objectContaining({
      assigned_user_id: 'u-2', assigned_user: expect.objectContaining({ display_name: 'Omar Haddad' }),
    }))
  })

  it('"Unassigned" sends null, and the page says the task is with its team', async () => {
    mockApi.patch.mockResolvedValue({ assigned_user_id: null, assigned_user: null })
    await renderPage()
    expect(screen.queryByText('With the owning team until someone is named.')).toBeNull()
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: '' } })
    })
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { assigned_user_id: null })
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('')
    expect(screen.getByText('With the owning team until someone is named.')).toBeInTheDocument()
  })

  it('a refused assignee is said beside the field in the API’s words, and the stored person stays', async () => {
    const refusal = 'The assignee must be a member of this organisation who can change tasks (an editor or an administrator).'
    mockApi.patch.mockRejectedValue(apiError(refusal, 422))
    await renderPage()
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: 'u-2' } })
    })
    expect(screen.getByRole('alert')).toHaveTextContent(refusal)
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('u-1')
  })

  it('keeps a stored person who can no longer take tasks in the field, and says so under it rather than in the option', async () => {
    assignable.members = [OMAR]
    await renderPage()
    const field = screen.getByLabelText('Assignee') as HTMLSelectElement
    expect(field.value).toBe('u-1')
    // A closed select cuts a long option short, so the option is the name alone.
    expect(field.selectedOptions[0].textContent).toBe('Neve')
    expect(screen.getByText('Neve can no longer take tasks here. Choose someone else, or Unassigned.')).toBeInTheDocument()
  })

  it('does not say a person can no longer take tasks while the list is still loading, or when they are in it', async () => {
    assignable.members = []
    assignable.loaded = false
    await renderPage()
    expect(screen.queryByText(/can no longer take tasks/)).not.toBeInTheDocument()
  })

  it('says so when the people could not be loaded, and still shows who has the task', async () => {
    assignable.members = []
    assignable.failed = true
    await renderPage()
    expect(screen.getByText('The list of people could not be loaded. Reload the page to choose someone.')).toBeInTheDocument()
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Neve')
    expect(screen.queryByText(/can no longer take tasks/)).not.toBeInTheDocument()
  })

  it('a viewer reads the name and is given no field', async () => {
    role.editor = false
    await renderPage()
    expect(screen.queryByLabelText('Assignee')).toBeNull()
    const details = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(details).getByText('Neve')).toBeInTheDocument()
    expect(details.querySelector('.task-assignee-mark')).toHaveTextContent('N')
  })

  it('a viewer of a task with nobody named reads "Unassigned" and where the task is', async () => {
    role.editor = false
    loads(TASK_B)
    await renderPage({ taskId: 'task-002' })
    const details = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(details).getByText('Unassigned')).toBeInTheDocument()
    expect(within(details).getByText('With the owning team until someone is named.')).toBeInTheDocument()
  })
})

describe('TaskDetailPage — editing a field', () => {
  it('saves a new priority with a PATCH that carries only the priority, and says "Saved"', async () => {
    const onTaskUpdated = vi.fn()
    await renderPage({ onTaskUpdated })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'critical' } })
    })
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { priority: 'critical' })
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    expect(screen.getByLabelText('Priority')).toHaveDisplayValue('Critical')
    expect(screen.getByLabelText('Priority')).toHaveClass('task-priority-critical')
    expect(onTaskUpdated).toHaveBeenCalledWith(expect.objectContaining({ id: 'task-001', priority: 'critical' }))
  })

  it("shows the API's reason beside the field when a change is refused, and keeps the old value", async () => {
    mockApi.patch.mockRejectedValueOnce(apiError('Priority is locked while the audit is open', 409))
    const onTaskUpdated = vi.fn()
    await renderPage({ onTaskUpdated })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Priority'), { target: { value: 'critical' } })
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Priority is locked while the audit is open')
    expect(screen.getByLabelText('Priority')).toHaveValue('high')
    expect(onTaskUpdated).not.toHaveBeenCalled()
  })

  it('saves a new due date, type and owning team each on its own', async () => {
    await renderPage()
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2026-09-30' } })
      fireEvent.blur(screen.getByLabelText('Due date'))
    })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { due_date: '2026-09-30' })

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'review' } })
    })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { task_type: 'review' })

    await act(async () => {
      fireEvent.change(screen.getByLabelText('Owning team for this task'), { target: { value: 'team-grc' } })
    })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { owning_team_id: 'team-grc' })

    // An explicit null is how the API is told "inherit from the evidence item again".
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Owning team for this task'), { target: { value: '' } })
    })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { owning_team_id: null })
  })

  it('does not send an emptied due date: a task always has one', async () => {
    await renderPage()
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '' } })
      fireEvent.blur(screen.getByLabelText('Due date'))
    })
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Due date')).toHaveValue('2026-08-28')
  })

  // A date field holds a valid date after every keystroke: typing the year 2027
  // passes through 0002, 0020 and 0202. None of those may reach the API.
  it('holds a typed due date until the field is left, so a half-typed year is never sent', async () => {
    await renderPage()
    const due = screen.getByLabelText('Due date')
    for (const value of ['0002-09-30', '0020-09-30', '0202-09-30', '2027-09-30']) {
      await act(async () => { fireEvent.change(due, { target: { value } }) })
    }
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(due).toHaveValue('2027-09-30')
    await act(async () => { fireEvent.blur(due) })
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { due_date: '2027-09-30' })
  })

  it('saves a typed due date on Enter', async () => {
    await renderPage()
    const due = screen.getByLabelText('Due date')
    await act(async () => {
      fireEvent.change(due, { target: { value: '2026-10-05' } })
      fireEvent.keyDown(due, { key: 'Enter' })
    })
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { due_date: '2026-10-05' })
  })

  // Picking from the calendar leaves the focus in the field, so nothing would
  // ever tell it to save; a short pause does.
  it('saves a date picked from the calendar after a pause, once', async () => {
    await renderPage()
    const due = screen.getByLabelText('Due date')
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.change(due, { target: { value: '2026-10-05' } }) })
      expect(mockApi.patch).not.toHaveBeenCalled()
      await act(async () => { vi.advanceTimersByTime(1500) })
      expect(mockApi.patch).toHaveBeenCalledTimes(1)
      expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { due_date: '2026-10-05' })
      // Leaving the field afterwards does not send it again.
      await act(async () => { fireEvent.blur(due) })
      expect(mockApi.patch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('edits the title in place, within the 255 characters the API accepts', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    const input = screen.getByLabelText('Task title')
    expect(input).toHaveAttribute('maxLength', '255')
    expect(screen.getByText('30 / 255')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '  Collect MDM evidence  ' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })

    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { title: 'Collect MDM evidence' })
    expect(screen.getByRole('heading', { level: 1, name: 'Collect MDM evidence' })).toBeInTheDocument()
  })

  it('refuses an empty title without calling the API', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: '   ' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('A task needs a title.')
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('keeps what was typed when the title is refused', async () => {
    mockApi.patch.mockRejectedValueOnce(apiError('String should have at most 255 characters', 422))
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    fireEvent.change(screen.getByLabelText('Task title'), { target: { value: 'A better title' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('String should have at most 255 characters')
    expect(screen.getByLabelText('Task title')).toHaveValue('A better title')
  })

  it('Cancel abandons a draft without calling the API', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Something else' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(screen.getByText(/export device inventory/i)).toBeInTheDocument()
  })

  it('saves the description and the completion notes each on its own', async () => {
    await renderPage()
    // The list has no notes field any more, so the empty notes do not send anyone there.
    const notes = screen.getByRole('region', { name: 'Completion notes' })
    expect(notes).toHaveTextContent(/^Completion notesEditNone yet\.$/)
    fireEvent.click(screen.getByRole('button', { name: 'Edit description' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Export from the admin console.' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { description: 'Export from the admin console.' })

    fireEvent.click(screen.getByRole('button', { name: 'Edit completion notes' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Completion notes' }), { target: { value: 'Half done.' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { completion_notes: 'Half done.' })
    expect(screen.getByText('Half done.')).toBeInTheDocument()
  })

  it("will not empty the reason of a task that won't be done", async () => {
    loads({ ...TASK_A, status: 'wont_do', completion_notes: 'System retired.' })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: "Edit reason it won't be done" }))
    fireEvent.change(screen.getByRole('textbox', { name: "Reason it won't be done" }), { target: { value: '' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(screen.getByRole('alert')).toHaveTextContent(/keeps its reason/i)
    expect(mockApi.patch).not.toHaveBeenCalled()
  })
})

describe('TaskDetailPage — completing, closing and reopening', () => {
  it('Mark completed sends the status alone, confirms, and offers Reopen', async () => {
    mockApi.patch.mockResolvedValueOnce({ status: 'completed', completed_date: '2026-12-04' })
    const onTaskUpdated = vi.fn()
    await renderPage({ onTaskUpdated })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /mark completed/i })) })

    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { status: 'completed' })
    expect(toastMock.success).toHaveBeenCalledWith('Task marked completed', BELOW_THE_ACTIONS)
    expect(within(chips()).getByText('Completed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /mark completed/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument()
    // What the API stamped is shown, and the evidence item's own fields are not lost by the merge.
    expect(screen.getByText('Dec 4, 2026')).toBeInTheDocument()
    expect(screen.getByText('E-0134')).toBeInTheDocument()
    expect(onTaskUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'task-001', status: 'completed', completed_date: '2026-12-04', evidence_id: 'E-0134' }),
    )
  })

  it('says so in the page when completing is refused, and confirms nothing', async () => {
    mockApi.patch.mockRejectedValueOnce(apiError('Forbidden', 403))
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /mark completed/i })) })

    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have permission to change tasks in this organisation.')
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Status')).toHaveDisplayValue('In progress')
    expect(screen.getByLabelText('Status')).toHaveClass('task-detail-select--in_progress')
    expect(screen.getByRole('button', { name: /mark completed/i })).toBeEnabled()
  })

  it("Won't do asks why before anything is sent", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: "Mark won't do" }))
    const dialog = screen.getByRole('dialog', { name: /won.t do/i })
    expect(mockApi.patch).not.toHaveBeenCalled()

    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: "Mark won't do" })) })
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/say why/i)
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it("Won't do keeps the reason as the completion notes", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: "Mark won't do" }))
    const dialog = screen.getByRole('dialog', { name: /won.t do/i })
    fireEvent.change(within(dialog).getByLabelText(/reason/i), { target: { value: '  System retired in November.  ' } })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: "Mark won't do" })) })

    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', {
      status: 'wont_do',
      completion_notes: 'System retired in November.',
    })
    expect(toastMock.success).toHaveBeenCalledWith("Task marked won't do", BELOW_THE_ACTIONS)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(chips()).getByText("Won't do")).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: "Reason it won't be done" })).toBeInTheDocument()
    expect(screen.getByText('System retired in November.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument()
  })

  it("keeps the dialog open with the API's reason when won't do is refused", async () => {
    mockApi.patch.mockRejectedValueOnce(apiError('Task is locked', 409))
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: "Mark won't do" }))
    const dialog = screen.getByRole('dialog', { name: /won.t do/i })
    fireEvent.change(within(dialog).getByLabelText(/reason/i), { target: { value: 'Not needed' } })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: "Mark won't do" })) })

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Task is locked')
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("Cancel closes the won't-do dialog without calling the API", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: "Mark won't do" }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it.each([
    ['completed', 'in_progress'],
    ['wont_do', 'not_started'],
  ])('Reopen puts a %s task back to %s', async (from, to) => {
    loads({ ...TASK_A, status: from, completion_notes: 'Why' })
    await renderPage()
    expect(screen.queryByRole('button', { name: /mark completed/i })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reopen' })) })

    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { status: to })
    expect(toastMock.success).toHaveBeenCalledWith('Task reopened', BELOW_THE_ACTIONS)
    expect(screen.getByRole('button', { name: /mark completed/i })).toBeInTheDocument()
  })

  it("the status field moves between open statuses, and asks why for won't do", async () => {
    await renderPage()
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'not_started' } })
    })
    expect(mockApi.patch).toHaveBeenLastCalledWith('/evidence-tasks/task-001', { status: 'not_started' })
    expect(toastMock.success).toHaveBeenLastCalledWith('Task marked not started', BELOW_THE_ACTIONS)

    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'wont_do' } })
    expect(screen.getByRole('dialog', { name: /won.t do/i })).toBeInTheDocument()
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
  })
})

describe('TaskDetailPage — a viewer', () => {
  beforeEach(() => { role.editor = false })

  it('is given no control that would only answer 403', async () => {
    loads({ ...TASK_A, completion_notes: 'Half done.' })
    await renderPage()
    for (const name of [/mark completed/i, /won.t do/i, /reopen/i, /^edit/i, /^save/i, /delete/i]) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(document.querySelector('input[type="date"]')).toBeNull()
  })

  it('still reads every fact, and is told why nothing can be changed', async () => {
    loads({ ...TASK_A, completion_notes: 'Half done.' })
    await renderPage()
    const details = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(details).getByText('In progress')).toBeInTheDocument()
    expect(within(details).getByText('High')).toBeInTheDocument()
    expect(within(details).getByText('Collection')).toBeInTheDocument()
    expect(within(details).getByText('Aug 28, 2026')).toBeInTheDocument()
    expect(within(details).getByText('Security Operations')).toBeInTheDocument()
    expect(screen.getByText('Half done.')).toBeInTheDocument()
    expect(screen.getByText('You have view-only access to tasks in this organisation.')).toBeInTheDocument()
  })

  it('does not call a person view-only while their role is still being read', async () => {
    role.resolved = false
    await renderPage()
    expect(screen.queryByText(/view-only/i)).toBeNull()
    expect(screen.queryByRole('button', { name: /mark completed/i })).toBeNull()
  })

  it('hides the notes section when there are none to read', async () => {
    await renderPage()
    expect(screen.queryByRole('heading', { name: 'Completion notes' })).toBeNull()
  })
})

describe('TaskDetailPage — loading', () => {
  it('says why when the task cannot be loaded, with a way back', async () => {
    mockApi.get.mockRejectedValue(apiError('Task not found', 404))
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    expect(await screen.findByRole('alert')).toHaveTextContent('Task not found')
    fireEvent.click(screen.getByRole('button', { name: /task management/i }))
    expect(onTaskItemChange).toHaveBeenCalledWith(null)
  })
})

describe('TaskDetailPage — keyboard shortcuts', () => {
  it('ArrowRight navigates to next task', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(onTaskItemChange).toHaveBeenCalledWith('task-002')
  })

  it('ArrowLeft is a no-op at first item', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(onTaskItemChange).not.toHaveBeenCalled()
  })

  it('Escape goes back (null)', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onTaskItemChange).toHaveBeenCalledWith(null)
  })

  it('keyboard suppressed when focus in input', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    expect(onTaskItemChange).not.toHaveBeenCalled()
    document.body.removeChild(input)
  })

  it('Escape in a title draft abandons the draft and stays on the task', async () => {
    const onTaskItemChange = vi.fn()
    await renderPage({ onTaskItemChange })
    fireEvent.click(screen.getByRole('button', { name: 'Edit title' }))
    fireEvent.keyDown(screen.getByLabelText('Task title'), { key: 'Escape' })
    expect(screen.queryByLabelText('Task title')).toBeNull()
    expect(onTaskItemChange).not.toHaveBeenCalled()
  })
})

describe('TaskDetailPage — properties and evidence', () => {
  it('names the evidence owner in the properties, or says the item has none', async () => {
    loads({ ...TASK_A, owner: 'Priya Shah' })
    const first = await renderPage()
    const props = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(props).getByText('Evidence owner')).toBeInTheDocument()
    expect(within(props).getByText('Priya Shah')).toBeInTheDocument()
    first.unmount()

    loads({ ...TASK_A, owner: null })
    await renderPage()
    expect(within(screen.getByRole('complementary', { name: 'Task properties' })).getByText('No owner set on E-0134'))
      .toBeInTheDocument()
  })

  it("says a scheduled task came from the evidence item's collection schedule, and a hand-made one only when", async () => {
    loads({ ...TASK_A, auto_generated: true })
    const first = await renderPage()
    expect(screen.getByText(`Created ${'Jul 1, 2026'} from the collection schedule of E-0134.`)).toBeInTheDocument()
    first.unmount()

    loads({ ...TASK_A, auto_generated: false })
    await renderPage()
    expect(screen.getByText('Created Jul 1, 2026.')).toBeInTheDocument()
    expect(screen.queryByText(/collection schedule/)).toBeNull()
  })

  it('prints the day the task was created where the reader is, not the UTC day', async () => {
    // 02:00 UTC on 5 December is still the evening of 4 December in New York.
    vi.stubEnv('TZ', 'America/New_York')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
    try {
      // The zone must really have changed, or this test proves nothing on a machine in UTC.
      const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date())
      expect(new Date().getHours()).toBe(Number(hour))
      loads({ ...TASK_A, created_at: '2026-12-05T02:00:00Z', auto_generated: false })
      await renderPage()
      expect(screen.getByText('Created Dec 4, 2026.')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })

  it('gives an editor the evidence item\'s own upload, and says when a file was added', async () => {
    await renderPage()
    const section = screen.getByRole('region', { name: 'Evidence for this task' })
    expect(within(section).getByTestId('evidence-upload')).toHaveTextContent('Upload to E-0134')
    fireEvent.click(within(section).getByRole('button', { name: 'Finish upload' }))
    expect(toastMock.success).toHaveBeenCalledWith('File added to E-0134', BELOW_THE_ACTIONS)
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('gives a viewer no upload, but still the item and how it is collected', async () => {
    role.editor = false
    await renderPage()
    const section = screen.getByRole('region', { name: 'Evidence for this task' })
    expect(within(section).queryByTestId('evidence-upload')).toBeNull()
    expect(within(section).getByText('E-0134')).toBeInTheDocument()
    expect(within(section).getByText('Collected quarterly · API export')).toBeInTheDocument()
    expect(within(section).getByRole('button', { name: 'Open evidence item' })).toBeInTheDocument()
  })

  it('says a closed task is closed above the title, and leaves the open status to the properties', async () => {
    loads({ ...TASK_A, status: 'wont_do', completed_date: '2026-11-30', completion_notes: 'Retired.' })
    await renderPage()
    expect(within(chips()).getByText("Won't do")).toBeInTheDocument()
    const props = screen.getByRole('complementary', { name: 'Task properties' })
    expect(within(props).getByText('Closed')).toBeInTheDocument()
    expect(within(props).getByText('Nov 30, 2026')).toBeInTheDocument()
  })
})
