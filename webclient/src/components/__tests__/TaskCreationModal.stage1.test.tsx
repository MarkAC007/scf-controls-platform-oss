// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskCreationModal, Task Management stage 1: no browser alerts, a title the
 * API will accept, a failed save that keeps the person's work, a confirmation
 * when it worked, and a form that can be opened without an evidence item.
 *
 * `window.alert` is spied in every test and asserted never called: the old form
 * answered both a missing title and every failed POST with one, and the QA
 * suite fails a run on any browser dialog.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TaskCreationModal } from '../TaskCreationModal'
import { apiClient, getEvidenceTracking } from '../../data/apiClient'
import { fetchBulkEvidence } from '../../data/catalogApi'

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  getEvidenceTracking: vi.fn(),
}))

// The people who can be given a task: a fixed answer here; the hook has its own test.
const assignable = vi.hoisted(() => ({
  members: [] as { id: string; name: string }[], loaded: true, failed: false,
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => assignable,
}))

vi.mock('../../data/catalogApi', () => ({
  fetchBulkEvidence: vi.fn(),
}))

vi.mock('../TaskOwningTeamField', () => ({
  default: ({
    idPrefix,
    evidenceTrackingId,
    value,
    onChange,
  }: {
    idPrefix: string
    evidenceTrackingId: string
    value: string | null
    onChange: (next: string | null) => void
  }) => (
    <div data-testid={`owning-team-field-${idPrefix}`} data-tracking={evidenceTrackingId} data-value={value ?? 'inherit'}>
      Owning team
      <button type="button" onClick={() => onChange('team-override')}>Override team</button>
    </div>
  ),
}))

const mockApi = vi.mocked(apiClient)
const mockTracking = vi.mocked(getEvidenceTracking)
const mockCatalog = vi.mocked(fetchBulkEvidence)

const ORG = 'org-create'
const TRACKING = 'tracking-fixed'
const LIMIT_MESSAGE = 'Titles can be up to 255 characters.'

let alertSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
  mockApi.post.mockResolvedValue({})
  mockTracking.mockResolvedValue([
    {
      id: 'trk-iac-07',
      organization_id: ORG,
      evidence_id: 'E-IAC-07',
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-01T00:00:00Z',
    },
    {
      id: 'trk-gov-01',
      organization_id: ORG,
      evidence_id: 'E-GOV-01',
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-01T00:00:00Z',
    },
  ])
  mockCatalog.mockResolvedValue({
    'E-IAC-07': { evidence_id: 'E-IAC-07', artifact_title: 'MFA configuration screenshots' },
    'E-GOV-01': { evidence_id: 'E-GOV-01', artifact_title: 'Cybersecurity program charter' },
  })
})

afterEach(() => {
  expect(alertSpy).not.toHaveBeenCalled()
  alertSpy.mockRestore()
})

function renderFixed(overrides: Partial<Parameters<typeof TaskCreationModal>[0]> = {}) {
  const onClose = vi.fn()
  const onTaskCreated = vi.fn()
  const utils = render(
    <TaskCreationModal
      evidenceTrackingId={TRACKING}
      evidenceId="E-FIXED-01"
      organizationId={ORG}
      onClose={onClose}
      onTaskCreated={onTaskCreated}
      {...overrides}
    />
  )
  return { ...utils, onClose, onTaskCreated }
}

function renderUnfixed() {
  const onClose = vi.fn()
  const onTaskCreated = vi.fn()
  const utils = render(
    <TaskCreationModal organizationId={ORG} onClose={onClose} onTaskCreated={onTaskCreated} />
  )
  return { ...utils, onClose, onTaskCreated }
}

const titleInput = () => screen.getByRole('textbox', { name: /^title/i })
const submitButton = () => screen.getByRole('button', { name: /create task|creating/i })

/** The ids an element's aria-describedby names, resolved to their text. */
function descriptionOf(el: HTMLElement): string {
  return (el.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter(Boolean)
    .map(id => document.getElementById(id)?.textContent ?? '')
    .join(' ')
}

describe('TaskCreationModal title limit', () => {
  it('stops typing at the API limit', () => {
    renderFixed()
    expect(titleInput()).toHaveAttribute('maxLength', '255')
  })

  it('shows the counter from 200 characters and the limit message at 255', () => {
    renderFixed()

    fireEvent.change(titleInput(), { target: { value: 'a'.repeat(199) } })
    expect(screen.queryByText('199/255')).not.toBeInTheDocument()

    fireEvent.change(titleInput(), { target: { value: 'a'.repeat(200) } })
    expect(screen.getByText('200/255')).toBeInTheDocument()
    expect(screen.queryByText(LIMIT_MESSAGE)).not.toBeInTheDocument()

    fireEvent.change(titleInput(), { target: { value: 'a'.repeat(255) } })
    expect(screen.getByText('255/255')).toBeInTheDocument()
    expect(screen.getByText(LIMIT_MESSAGE)).toBeInTheDocument()
    expect(descriptionOf(titleInput())).toContain(LIMIT_MESSAGE)
  })

  it('refuses a scripted title over the limit inline and sends nothing', async () => {
    const user = userEvent.setup()
    renderFixed()

    // A script sets the value directly, which `maxLength` does not stop.
    fireEvent.change(titleInput(), { target: { value: 'x'.repeat(256) } })
    await user.click(submitButton())

    const message = screen.getByRole('alert')
    expect(message).toHaveTextContent(LIMIT_MESSAGE)
    expect(titleInput()).toHaveAttribute('aria-invalid', 'true')
    expect(titleInput().getAttribute('aria-describedby')?.split(' ')).toContain(message.id)
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('asks for a title inline when it is blank', async () => {
    const user = userEvent.setup()
    renderFixed()

    await user.clear(titleInput())
    await user.type(titleInput(), '   ')
    await user.click(submitButton())

    expect(screen.getByRole('alert')).toHaveTextContent('Enter a title.')
    expect(titleInput()).toHaveAttribute('aria-invalid', 'true')
    expect(mockApi.post).not.toHaveBeenCalled()

    await user.type(titleInput(), 'Now it has one')
    expect(titleInput()).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('asks for a due date inline when it is cleared', async () => {
    const user = userEvent.setup()
    const { container } = renderFixed()

    const due = container.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(due, { target: { value: '' } })
    await user.click(submitButton())

    expect(screen.getByRole('alert')).toHaveTextContent('Choose a due date.')
    expect(due).toHaveAttribute('aria-invalid', 'true')
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('TaskCreationModal saving', () => {
  it('keeps the form and the input when the API refuses, showing the API’s own words', async () => {
    const user = userEvent.setup()
    mockApi.post.mockRejectedValueOnce(Object.assign(new Error('Evidence tracking not found'), { status: 404 }))
    const { onClose, onTaskCreated } = renderFixed()

    await user.clear(titleInput())
    await user.type(titleInput(), 'Pull the IdP export')
    await user.click(submitButton())

    const error = await screen.findByRole('alert')
    expect(error).toHaveClass('task-modal-error')
    expect(error).toHaveTextContent('Evidence tracking not found')
    // Inside the modal, above the buttons.
    const modal = screen.getByRole('dialog', { name: 'Create New Task' })
    expect(modal).toContainElement(error)
    const actions = within(modal).getByRole('button', { name: 'Cancel' }).parentElement as HTMLElement
    expect(error.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    expect(titleInput()).toHaveValue('Pull the IdP export')
    expect(onClose).not.toHaveBeenCalled()
    expect(onTaskCreated).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(submitButton()).toHaveTextContent('Create Task')
    expect(submitButton()).not.toBeDisabled()
  })

  it('says the person may not change tasks on a 403', async () => {
    const user = userEvent.setup()
    mockApi.post.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    renderFixed()

    await user.click(submitButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You do not have permission to change tasks in this organisation.'
    )
  })

  it('falls back to a plain sentence when the API gave only a status line', async () => {
    const user = userEvent.setup()
    mockApi.post.mockRejectedValueOnce(
      Object.assign(new Error('API Error: 500 Internal Server Error'), { status: 500 })
    )
    renderFixed()

    await user.click(submitButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('The task could not be created.')
  })

  it('clears the old error when the person tries again', async () => {
    const user = userEvent.setup()
    mockApi.post.mockRejectedValueOnce(new Error('Evidence tracking not found'))
    let finish: (v: unknown) => void = () => {}
    mockApi.post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    renderFixed()

    await user.click(submitButton())
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    await user.click(submitButton())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    finish({})
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
  })

  it('hands the parent the task the API made, so the list can keep it in sight', async () => {
    mockApi.post.mockResolvedValueOnce({ id: 'task-new', title: 'Pull the IdP export' })
    const user = userEvent.setup()
    const { onTaskCreated } = renderFixed()
    await user.clear(titleInput())
    await user.type(titleInput(), 'Pull the IdP export')
    await user.click(submitButton())
    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledWith({ id: 'task-new', title: 'Pull the IdP export' }))
  })

  it('confirms with a toast, then tells the parent and closes', async () => {
    const user = userEvent.setup()
    const { onClose, onTaskCreated } = renderFixed()

    await user.clear(titleInput())
    await user.type(titleInput(), '   Pull the IdP export  ')
    await user.click(submitButton())

    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledTimes(1))
    expect(toastMock.success).toHaveBeenCalledWith('Task created')
    expect(onClose).toHaveBeenCalledTimes(1)

    expect(mockApi.post).toHaveBeenCalledTimes(1)
    const [url, body] = mockApi.post.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('/evidence-tasks')
    expect(Object.keys(body).sort()).toEqual(
      [
        'attachments', 'dependencies', 'description', 'due_date', 'evidence_tracking_id',
        'owning_team_id', 'priority', 'status', 'task_type', 'title',
      ].sort()
    )
    expect(body).toMatchObject({
      evidence_tracking_id: TRACKING,
      task_type: 'collection',
      title: 'Pull the IdP export',
      description: null,
      priority: 'medium',
      status: 'not_started',
      owning_team_id: null,
      dependencies: [],
      attachments: [],
    })
    expect(body.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('reads "Creating…" and cannot be submitted twice while the POST is in flight', async () => {
    const user = userEvent.setup()
    mockApi.post.mockImplementation(() => new Promise(() => {}))
    const { container } = renderFixed()

    await user.dblClick(submitButton())
    expect(submitButton()).toBeDisabled()
    expect(submitButton()).toHaveTextContent('Creating…')

    // A second submit that does not go through the button (Enter in a field).
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    expect(mockApi.post).toHaveBeenCalledTimes(1)
  })

  it('submits once when two submits land before React re-renders', () => {
    mockApi.post.mockImplementation(() => new Promise(() => {}))
    const { container } = renderFixed()
    const form = container.querySelector('form') as HTMLFormElement

    // One act: React batches, so nothing re-renders between the two and the
    // button's disabled state cannot be what stops the second.
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    expect(mockApi.post).toHaveBeenCalledTimes(1)
  })
})

describe('TaskCreationModal opened with an evidence item', () => {
  it('shows the fixed item, no picker, and exactly one text input: the title', async () => {
    const { container } = renderFixed()

    expect(screen.getByText('E-FIXED-01')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /evidence item/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('owning-team-field-new-task')).toHaveAttribute('data-tracking', TRACKING)
    expect(mockTracking).not.toHaveBeenCalled()

    const textInputs = container.querySelectorAll('input.task-modal-input[type="text"]')
    expect(textInputs).toHaveLength(1)
    expect(textInputs[0]).toBe(titleInput())
  })

  it('keeps the existing form: type cards, description, priority, due date, team, help', () => {
    const { container } = renderFixed()

    expect(screen.getByRole('heading', { name: 'Create New Task' })).toBeInTheDocument()
    expect(container.querySelectorAll('.task-modal-type-card')).toHaveLength(6)
    expect(screen.getByLabelText('Description')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: /priority/i })).toHaveValue('medium')
    expect(container.querySelector('input[type="date"]')).not.toHaveValue('')
    expect(screen.getByText('Task Type Guide:')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create Task' })).toBeInTheDocument()
  })

  it('lets the task type be changed with the keyboard alone', async () => {
    const user = userEvent.setup()
    renderFixed()

    const group = screen.getByRole('group', { name: /task type/i })
    const collection = within(group).getByRole('button', { name: /^Collection/ })
    const review = within(group).getByRole('button', { name: /^Review/ })
    expect(collection).toHaveAttribute('aria-pressed', 'true')
    expect(review).toHaveAttribute('aria-pressed', 'false')

    review.focus()
    expect(review).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(review).toHaveAttribute('aria-pressed', 'true')
    expect(collection).toHaveAttribute('aria-pressed', 'false')
    expect(titleInput()).toHaveValue('Review/Validation: E-FIXED-01')
  })

  it('carries no inline style values', () => {
    const { container } = renderFixed()
    expect(container.querySelectorAll('[style]')).toHaveLength(0)
  })

  it('keeps a title the person typed when they change the task type', async () => {
    const user = userEvent.setup()
    const { container } = renderFixed()

    expect(titleInput()).toHaveValue('Collection: E-FIXED-01')
    const documentation = Array.from(container.querySelectorAll('.task-modal-type-card'))
      .find(card => card.textContent?.includes('Documentation')) as HTMLElement
    await user.click(documentation)
    expect(titleInput()).toHaveValue('Documentation: E-FIXED-01')

    await user.clear(titleInput())
    await user.type(titleInput(), 'Write the E-FIXED-01 runbook')
    const review = Array.from(container.querySelectorAll('.task-modal-type-card'))
      .find(card => card.textContent?.includes('Review')) as HTMLElement
    await user.click(review)
    expect(titleInput()).toHaveValue('Write the E-FIXED-01 runbook')
  })
})

describe('TaskCreationModal opened without an evidence item', () => {
  it('starts with the picker, and holds the owning team back until an item is picked', async () => {
    const { container } = renderUnfixed()

    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    // The picker is the first field of the form.
    const firstField = container.querySelector('form input, form select, form textarea, form button')
    expect(firstField).toBe(picker)

    expect(screen.queryByTestId('owning-team-field-new-task')).not.toBeInTheDocument()
    expect(screen.getByText('Pick an evidence item to choose the owning team.')).toBeInTheDocument()
    // Still exactly one title-shaped text input.
    expect(container.querySelectorAll('input.task-modal-input[type="text"]')).toHaveLength(1)
  })

  it('will not submit without an evidence item, and says so at the field', async () => {
    const user = userEvent.setup()
    renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.click(submitButton())

    const message = screen.getByRole('alert')
    expect(message).toHaveTextContent('Choose the evidence item this task is for.')
    expect(picker).toHaveAttribute('aria-invalid', 'true')
    expect(picker.getAttribute('aria-describedby')?.split(' ')).toContain(message.id)
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('posts the picked item’s tracking id and shows its owning team', async () => {
    const user = userEvent.setup()
    const { onTaskCreated } = renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.click(submitButton())
    expect(screen.getByRole('alert')).toBeInTheDocument()

    await user.type(picker, 'mfa{ArrowDown}{Enter}')

    // The field message goes once the field is answered.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByTestId('owning-team-field-new-task')).toHaveAttribute('data-tracking', 'trk-iac-07')
    expect(screen.queryByText('Pick an evidence item to choose the owning team.')).not.toBeInTheDocument()
    expect(titleInput()).toHaveValue('Collection: E-IAC-07')

    await user.click(submitButton())
    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledTimes(1))
    const body = mockApi.post.mock.calls[0][1] as Record<string, unknown>
    expect(body.evidence_tracking_id).toBe('trk-iac-07')
    expect(body.title).toBe('Collection: E-IAC-07')
  })

  it('drops a team override when the evidence item changes, back to inheriting', async () => {
    // An override is a decision about the item it was made for; carried to a
    // different item it would split that task off from a team nobody chose.
    const user = userEvent.setup()
    const { onTaskCreated } = renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.type(picker, 'mfa{ArrowDown}{Enter}')
    await user.click(screen.getByRole('button', { name: 'Override team' }))
    expect(screen.getByTestId('owning-team-field-new-task')).toHaveAttribute('data-value', 'team-override')

    await user.click(screen.getByRole('button', { name: 'Change evidence item' }))
    await user.type(screen.getByRole('combobox', { name: 'Evidence item' }), 'charter{ArrowDown}{Enter}')
    expect(screen.getByTestId('owning-team-field-new-task')).toHaveAttribute('data-value', 'inherit')

    await user.click(submitButton())
    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledTimes(1))
    const body = mockApi.post.mock.calls[0][1] as Record<string, unknown>
    expect(body.evidence_tracking_id).toBe('trk-gov-01')
    expect(body.owning_team_id).toBeNull()
  })

  it('keeps a team override made for the item that is still picked', async () => {
    const user = userEvent.setup()
    const { onTaskCreated } = renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.type(picker, 'mfa{ArrowDown}{Enter}')
    await user.click(screen.getByRole('button', { name: 'Override team' }))
    await user.click(submitButton())

    await waitFor(() => expect(onTaskCreated).toHaveBeenCalledTimes(1))
    expect((mockApi.post.mock.calls[0][1] as Record<string, unknown>).owning_team_id).toBe('team-override')
  })

  it('Escape in an open picker list closes the list, not the modal', async () => {
    const user = userEvent.setup()
    const { onClose } = renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.click(picker)
    expect(picker).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{Escape}')
    expect(picker).toHaveAttribute('aria-expanded', 'false')
    expect(onClose).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Enter in the picker search never submits the task', async () => {
    const user = userEvent.setup()
    renderUnfixed()
    const picker = await screen.findByRole('combobox', { name: 'Evidence item' })
    await waitFor(() => expect(picker).not.toBeDisabled())

    await user.type(picker, 'nothing-matches{Enter}')
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
