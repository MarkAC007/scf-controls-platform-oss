// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage: checklist steps, and the question before completing with steps unticked.
 *
 * What these tests defend:
 *   - the steps sit in the Description card under the text, in order, each a real labelled
 *     checkbox; a ticked one is struck through; "1 of 3" is text, not a control;
 *   - a tick is one PATCH carrying `done` alone, and the list hears the new counts;
 *   - a refused tick says why, in the page, and shows what the server has;
 *   - Enter adds a step and keeps focus in the field; a step over 255 characters is refused
 *     with a message and never cut;
 *   - a step can be reworded and removed; focus goes to the step that took its place;
 *   - with no steps an editor has one quiet "Add a checklist step", and a viewer sees nothing;
 *   - a viewer sees the steps and their state, and nothing to change;
 *   - Mark completed and the status field ask "complete anyway?" when a step is unticked;
 *     Cancel changes nothing; "Complete anyway" completes; all ticked asks nothing;
 *   - Won't do does not ask.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import TaskDetailPage from '../TaskDetailPage'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

const role = vi.hoisted(() => ({ editor: true }))
vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: role.editor, resolved: true }),
}))
vi.mock('../../hooks/useIsOrgAdmin', () => ({ useIsOrgAdmin: () => false }))
vi.mock('../../hooks/useTaskTeamOwnership', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useTaskTeamOwnership')>()),
  useTaskTeamOwnership: () => ({
    ownershipFor: () => ({
      team: { id: 'team-soc', name: 'Security Operations', person_name: null, person_user_id: null, has_owner: true },
      source: 'evidence',
    }),
    resolved: true, teams: [], error: null, loading: false,
  }),
}))
vi.mock('../../hooks/useOrgMemberTypes', () => ({
  useOrgMemberTypes: () => ({ memberTypeOf: () => undefined, loaded: true }),
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => ({ members: [], loaded: true, failed: false }),
}))
vi.mock('../ModernCommentThread', () => ({ ModernCommentThread: () => <div>Comments</div> }))
vi.mock('../evidence/EvidenceFileUpload', () => ({ EvidenceFileUpload: () => <div /> }))

import { apiClient } from '../../data/apiClient'
const mockApi = vi.mocked(apiClient)

const TASK = {
  id: 'task-001',
  evidence_tracking_id: 'et-a',
  evidence_id: 'E-0134',
  task_type: 'review',
  title: 'Review third-party service reports',
  description: 'Obtain the latest assurance reports from critical vendors.',
  priority: 'high',
  due_date: '2026-12-28',
  status: 'in_progress',
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  checklist_total: 3,
  checklist_done: 1,
}

const step = (id: string, position: number, text: string, done = false, extra: Record<string, unknown> = {}) => ({
  id, task_id: 'task-001', position, text, done, done_by_user_id: null, done_by_name: null, done_at: null, ...extra,
})

const STEPS = [
  step('s1', 1, 'Request current reports from the 3 critical vendors', true, {
    done_by_name: 'Priya Shah', done_at: '2026-12-01T09:30:00Z',
  }),
  step('s2', 2, 'Check audit period and bridge letters'),
  step('s3', 3, 'Record exceptions and attach reports'),
]

let task: Record<string, unknown> = TASK
let steps: unknown[] = STEPS
const CHECKLIST = '/evidence-tasks/task-001/checklist'

beforeEach(() => {
  vi.clearAllMocks()
  role.editor = true
  task = TASK
  steps = STEPS
  mockApi.get.mockImplementation((url: string) => {
    if (url === CHECKLIST) return Promise.resolve(steps)
    if (url.startsWith('/evidence-tasks/')) return Promise.resolve(task)
    return Promise.resolve([])
  })
  mockApi.patch.mockImplementation((url: string, body: Record<string, unknown>) => {
    const found = (steps as { id: string }[]).find(s => url === `${CHECKLIST}/${s.id}`)
    return Promise.resolve(found ? { ...found, ...body } : { ...task, ...body })
  })
})

const onTaskUpdated = vi.fn()

async function renderPage() {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(
      <TaskDetailPage
        organizationId="org-1"
        taskId="task-001"
        visibleTasks={[task as never]}
        onTaskItemChange={vi.fn()}
        onNavigateToEvidence={vi.fn()}
        onTaskUpdated={onTaskUpdated}
      />,
    )
  })
  return result
}

const descriptionCard = () =>
  screen.getByRole('heading', { name: 'Description' }).closest('section') as HTMLElement
const checklistList = () => screen.getByRole('list', { name: 'Checklist' })

describe('TaskDetailPage checklist — reading', () => {
  it('lists the steps in the Description card, in order, as labelled checkboxes', async () => {
    await renderPage()
    const list = await screen.findByRole('list', { name: 'Checklist' })
    expect(descriptionCard()).toContainElement(list)
    // Under the description's own words.
    const text = within(descriptionCard()).getByText(/latest assurance reports/)
    expect(text.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const boxes = within(list).getAllByRole('checkbox')
    expect(boxes.map(box => (box as HTMLInputElement).labels?.[0]?.textContent)).toEqual([
      'Request current reports from the 3 critical vendors',
      'Check audit period and bridge letters',
      'Record exceptions and attach reports',
    ])
    expect(boxes.map(box => (box as HTMLInputElement).checked)).toEqual([true, false, false])
    const ticked = boxes[0].closest('li') as HTMLElement
    expect(ticked).toHaveClass('task-checklist-item--done')
    expect(ticked).toHaveAttribute('title', expect.stringContaining('Ticked by Priya Shah'))
  })

  it('says how far the steps have got, as text and not as a control', async () => {
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    const count = descriptionCard().querySelector('.task-checklist-count') as HTMLElement
    expect(count).toHaveTextContent('1 of 3')
    expect(count.tagName).toBe('SPAN')
    expect(count).not.toHaveAttribute('role')
    expect(count.closest('button, a, [role="button"]')).toBeNull()
  })

  it('shows a viewer the steps and their state, and nothing to change', async () => {
    role.editor = false
    await renderPage()
    const list = await screen.findByRole('list', { name: 'Checklist' })
    expect(within(list).queryAllByRole('checkbox')).toHaveLength(0)
    expect(within(list).queryAllByRole('button')).toHaveLength(0)
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('Done: Request current reports')
    expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('Not done: Check audit period')
    expect(screen.queryByRole('textbox', { name: 'Add a step' })).toBeNull()
    expect(screen.queryByRole('button', { name: /add a checklist step/i })).toBeNull()
  })

  it('shows a viewer nothing at all when there are no steps', async () => {
    role.editor = false
    steps = []
    await renderPage()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith(CHECKLIST))
    expect(screen.queryByRole('list', { name: 'Checklist' })).toBeNull()
    expect(document.querySelector('.task-checklist')).toBeNull()
  })

  it('offers an editor one quiet way to add the first step', async () => {
    const user = userEvent.setup()
    steps = []
    await renderPage()
    const start = await screen.findByRole('button', { name: 'Add a checklist step' })
    expect(screen.queryByRole('list', { name: 'Checklist' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Add a step' })).toBeNull()
    expect(document.querySelector('.task-checklist-count')).toBeNull()

    await user.click(start)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Add a step' })).toHaveFocus())
  })

  it('says so when the steps could not be read, rather than showing none', async () => {
    mockApi.get.mockImplementation((url: string) =>
      url === CHECKLIST ? Promise.reject(new Error('API Error: 500')) : Promise.resolve(task))
    await renderPage()
    expect(await screen.findByText('The checklist could not be loaded.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a checklist step' })).toBeNull()
  })
})

describe('TaskDetailPage checklist — changing', () => {
  it('ticks a step with one PATCH carrying done alone, and tells the list the new counts', async () => {
    const user = userEvent.setup()
    await renderPage()
    const box = await screen.findByRole('checkbox', { name: 'Check audit period and bridge letters' })
    await user.click(box)
    expect(mockApi.patch).toHaveBeenCalledWith(`${CHECKLIST}/s2`, { done: true })
    await waitFor(() => expect(box).toBeChecked())
    expect(descriptionCard().querySelector('.task-checklist-count')).toHaveTextContent('2 of 3')
    await waitFor(() => expect(onTaskUpdated).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'task-001', checklist_total: 3, checklist_done: 2 })))
  })

  it('says why a tick was refused, and shows what the server has', async () => {
    const user = userEvent.setup()
    await renderPage()
    const box = await screen.findByRole('checkbox', { name: 'Check audit period and bridge letters' })
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('API Error: 403'), { status: 403 }))
    await user.click(box)
    expect(await within(descriptionCard()).findByRole('alert')).toHaveTextContent(
      'You do not have permission to change tasks in this organisation.')
    // Read again, and the server still has it unticked.
    await waitFor(() => expect(mockApi.get.mock.calls.filter(([url]) => url === CHECKLIST)).toHaveLength(2))
    await waitFor(() => expect(box).not.toBeChecked())
    expect(alertSpy).not.toHaveBeenCalled()
    alertSpy.mockRestore()
  })

  it('adds a step on Enter, at the end, and keeps focus in the field for the next', async () => {
    const user = userEvent.setup()
    mockApi.post.mockResolvedValue(step('s4', 4, 'File the reports'))
    await renderPage()
    const field = await screen.findByRole('textbox', { name: 'Add a step' })
    await user.type(field, '  File the reports  {Enter}')
    expect(mockApi.post).toHaveBeenCalledWith(CHECKLIST, { text: 'File the reports' })
    await waitFor(() => expect(within(checklistList()).getAllByRole('checkbox')).toHaveLength(4))
    expect(within(checklistList()).getAllByRole('checkbox')[3]).toHaveAccessibleName('File the reports')
    expect(field).toHaveValue('')
    expect(field).toHaveFocus()
  })

  it('refuses a step over 255 characters with a message, and never cuts it', async () => {
    await renderPage()
    const field = await screen.findByRole('textbox', { name: 'Add a step' })
    const long = 'x'.repeat(256)
    fireEvent.change(field, { target: { value: long } })
    expect(field).toHaveValue(long)
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('A step can be at most 255 characters; this one is 256.')).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(field).not.toHaveAttribute('maxlength')
  })

  it('says why an add was refused, in the page', async () => {
    const user = userEvent.setup()
    mockApi.post.mockRejectedValue(new Error('A task can have at most 50 steps. Remove one before adding another.'))
    await renderPage()
    await user.type(await screen.findByRole('textbox', { name: 'Add a step' }), 'One more{Enter}')
    expect(await within(descriptionCard()).findByRole('alert')).toHaveTextContent('at most 50 steps')
    expect(screen.getByRole('textbox', { name: 'Add a step' })).toHaveValue('One more')
  })

  it('rewords a step: Enter saves the new words with one PATCH', async () => {
    const user = userEvent.setup()
    await renderPage()
    await user.click(await screen.findByRole('button', { name: 'Edit step: Check audit period and bridge letters' }))
    const field = screen.getByRole('textbox', { name: 'Step text' })
    expect(field).toHaveFocus()
    await user.clear(field)
    await user.type(field, 'Check the audit period{Enter}')
    expect(mockApi.patch).toHaveBeenCalledWith(`${CHECKLIST}/s2`, { text: 'Check the audit period' })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Check the audit period' })).toHaveFocus())
  })

  it('removes a step and puts focus on the one that took its place', async () => {
    const user = userEvent.setup()
    mockApi.delete.mockResolvedValue(undefined)
    await renderPage()
    await user.click(await screen.findByRole('button', { name: 'Remove step: Check audit period and bridge letters' }))
    expect(mockApi.delete).toHaveBeenCalledWith(`${CHECKLIST}/s2`)
    await waitFor(() => expect(within(checklistList()).getAllByRole('checkbox')).toHaveLength(2))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Record exceptions and attach reports' })).toHaveFocus())
    await waitFor(() => expect(onTaskUpdated).toHaveBeenLastCalledWith(
      expect.objectContaining({ checklist_total: 2, checklist_done: 1 })))
  })

  it('puts focus back on the add field when the last step is removed', async () => {
    const user = userEvent.setup()
    steps = [step('s2', 2, 'Only step')]
    mockApi.delete.mockResolvedValue(undefined)
    await renderPage()
    await user.click(await screen.findByRole('button', { name: 'Remove step: Only step' }))
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Checklist' })).toBeNull())
    await waitFor(() => expect(
      screen.queryByRole('textbox', { name: 'Add a step' }) ?? screen.getByRole('button', { name: 'Add a checklist step' }),
    ).toHaveFocus())
  })
})

describe('TaskDetailPage checklist — completing with steps unticked', () => {
  const dialog = () => screen.getByRole('dialog', { name: 'Complete with steps unticked?' })

  it('asks before Mark completed, naming how many are unticked; Cancel changes nothing', async () => {
    const user = userEvent.setup()
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    const complete = screen.getByRole('button', { name: 'Mark completed' })
    await user.click(complete)
    expect(dialog()).toHaveTextContent('has 2 checklist steps not ticked. Complete it anyway?')
    expect(within(dialog()).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(mockApi.patch).not.toHaveBeenCalled()

    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Status')).toHaveValue('in_progress')
    await waitFor(() => expect(complete).toHaveFocus())
  })

  it('completes on "Complete anyway"', async () => {
    const user = userEvent.setup()
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    await user.click(within(dialog()).getByRole('button', { name: 'Complete anyway' }))
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { status: 'completed' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('asks from the status field too, and leaves it as it was on Cancel', async () => {
    const user = userEvent.setup()
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    await user.selectOptions(screen.getByLabelText('Status'), 'completed')
    expect(dialog()).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Status')).toHaveValue('in_progress')
  })

  it('asks nothing when every step is ticked', async () => {
    const user = userEvent.setup()
    steps = STEPS.map(s => ({ ...s, done: true }))
    task = { ...TASK, checklist_done: 3 }
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockApi.patch).toHaveBeenCalledWith('/evidence-tasks/task-001', { status: 'completed' })
  })

  it('counts the steps as ticked on the page, not as the task was loaded', async () => {
    const user = userEvent.setup()
    steps = [step('s1', 1, 'Only step')]
    task = { ...TASK, checklist_total: 1, checklist_done: 0 }
    await renderPage()
    await user.click(await screen.findByRole('checkbox', { name: 'Only step' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Only step' })).toBeChecked())
    await user.click(screen.getByRole('button', { name: 'Mark completed' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not ask before Won’t do', async () => {
    const user = userEvent.setup()
    await renderPage()
    await screen.findByRole('list', { name: 'Checklist' })
    await user.click(screen.getByRole('button', { name: "Mark won't do" }))
    expect(screen.getByRole('dialog', { name: /won.t do/i })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Complete with steps unticked?' })).toBeNull()
  })
})
