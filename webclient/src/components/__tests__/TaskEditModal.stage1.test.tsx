// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskEditModal, Task Management stage 1: the same treatment as the creation
 * form. No browser alerts, a title the API accepts, a failed save that keeps
 * the edit on screen, a toast when it worked, and one PATCH per save.
 *
 * The PATCH body must never carry `assigned_user_id` (see
 * taskModals.teamOnly.test.tsx for why); it is asserted on the key set here too
 * because the save path is the part this change rewrote.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TaskEditModal } from '../TaskEditModal'
import { apiClient } from '../../data/apiClient'

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

vi.mock('../TaskOwningTeamField', () => ({
  default: ({ idPrefix }: { idPrefix: string }) => (
    <div data-testid={`owning-team-field-${idPrefix}`}>Owning team</div>
  ),
}))

const mockApi = vi.mocked(apiClient)

const TASK = {
  id: 'task-edit-1',
  evidence_tracking_id: 'tracking-edit',
  task_type: 'review',
  title: 'Sign off the access review',
  description: 'Quarterly',
  priority: 'high',
  status: 'in_progress',
  due_date: '2026-12-31',
  owning_team_id: null,
  // A pre-cutover assignee the save must leave alone.
  assigned_user_id: 'u-departed',
}

const LIMIT_MESSAGE = 'Titles can be up to 255 characters.'

let alertSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.clearAllMocks()
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
  mockApi.patch.mockResolvedValue({})
})

afterEach(() => {
  expect(alertSpy).not.toHaveBeenCalled()
  alertSpy.mockRestore()
})

function renderModal(task: Record<string, unknown> = TASK) {
  const onClose = vi.fn()
  const onTaskUpdated = vi.fn()
  const utils = render(
    <TaskEditModal task={task} organizationId="org-edit" onClose={onClose} onTaskUpdated={onTaskUpdated} />
  )
  return { ...utils, onClose, onTaskUpdated }
}

const titleInput = () => screen.getByRole('textbox', { name: /^title/i })
const saveButton = () => screen.getByRole('button', { name: /save changes|saving/i })

describe('TaskEditModal saving', () => {
  it('shows a refused PATCH inside the form and keeps the edit', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('Task is locked by an engagement'), { status: 409 }))
    const { onClose, onTaskUpdated } = renderModal()

    await user.clear(titleInput())
    await user.type(titleInput(), 'Sign off Q4')
    await user.click(saveButton())

    const error = await screen.findByRole('alert')
    expect(error).toHaveClass('task-modal-error')
    expect(error).toHaveTextContent('Task is locked by an engagement')
    expect(screen.getByRole('dialog', { name: 'Edit Task' })).toContainElement(error)
    expect(titleInput()).toHaveValue('Sign off Q4')
    expect(onClose).not.toHaveBeenCalled()
    expect(onTaskUpdated).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(saveButton()).toHaveTextContent('Save Changes')
    expect(saveButton()).not.toBeDisabled()
  })

  it('uses the plain fallback for a bare status line, and the permission sentence on 403', async () => {
    const user = userEvent.setup()
    mockApi.patch
      .mockRejectedValueOnce(Object.assign(new Error('API Error: 500 Internal Server Error'), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }))
    renderModal()

    await user.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('The task could not be saved.')

    await user.click(saveButton())
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'You do not have permission to change tasks in this organisation.'
      )
    )
  })

  it('toasts, tells the parent and closes on success', async () => {
    const user = userEvent.setup()
    const { onClose, onTaskUpdated } = renderModal()

    await user.click(saveButton())

    await waitFor(() => expect(onTaskUpdated).toHaveBeenCalledTimes(1))
    expect(toastMock.success).toHaveBeenCalledWith('Task updated')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('sends the same body as before, never assigned_user_id, with the title trimmed', async () => {
    const user = userEvent.setup()
    renderModal()

    await user.clear(titleInput())
    await user.type(titleInput(), '  Sign off Q4  ')
    await user.click(saveButton())

    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    const [url, body] = mockApi.patch.mock.calls[0] as [string, Record<string, unknown>]
    expect(url).toBe('/evidence-tasks/task-edit-1')
    expect(Object.keys(body).sort()).toEqual(
      ['description', 'due_date', 'owning_team_id', 'priority', 'status', 'task_type', 'title'].sort()
    )
    expect(body).toEqual({
      task_type: 'review',
      title: 'Sign off Q4',
      description: 'Quarterly',
      priority: 'high',
      status: 'in_progress',
      due_date: '2026-12-31',
      owning_team_id: null,
    })
  })

  it('reads "Saving…" and sends one PATCH however often it is clicked', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockImplementation(() => new Promise(() => {}))
    const { container } = renderModal()

    await user.dblClick(saveButton())
    expect(saveButton()).toBeDisabled()
    expect(saveButton()).toHaveTextContent('Saving…')

    const form = container.querySelector('form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
  })
})

describe('TaskEditModal validation', () => {
  it('has the API limit on the title, a counter from 200 and the message at 255', () => {
    renderModal()
    expect(titleInput()).toHaveAttribute('maxLength', '255')

    fireEvent.change(titleInput(), { target: { value: 'b'.repeat(199) } })
    expect(screen.queryByText('199/255')).not.toBeInTheDocument()
    fireEvent.change(titleInput(), { target: { value: 'b'.repeat(230) } })
    expect(screen.getByText('230/255')).toBeInTheDocument()
    fireEvent.change(titleInput(), { target: { value: 'b'.repeat(255) } })
    expect(screen.getByText(LIMIT_MESSAGE)).toBeInTheDocument()
  })

  it('refuses a scripted over-limit title inline and sends nothing', async () => {
    const user = userEvent.setup()
    renderModal()

    fireEvent.change(titleInput(), { target: { value: 'b'.repeat(300) } })
    await user.click(saveButton())

    const message = screen.getByRole('alert')
    expect(message).toHaveTextContent(LIMIT_MESSAGE)
    expect(titleInput()).toHaveAttribute('aria-invalid', 'true')
    expect(titleInput().getAttribute('aria-describedby')?.split(' ')).toContain(message.id)
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('asks for a title and a due date at their fields', async () => {
    const user = userEvent.setup()
    const { container } = renderModal({ ...TASK, due_date: '' })

    await user.clear(titleInput())
    await user.click(saveButton())

    const alerts = screen.getAllByRole('alert').map(a => a.textContent)
    expect(alerts).toEqual(['Enter a title.', 'Choose a due date.'])
    expect(titleInput()).toHaveAttribute('aria-invalid', 'true')
    expect(container.querySelector('input[type="date"]')).toHaveAttribute('aria-invalid', 'true')
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('keeps every existing control and carries no inline style values', () => {
    const { container } = renderModal()

    expect(screen.getByRole('heading', { name: 'Edit Task' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: /task type/i })).toHaveValue('review')
    expect(screen.getByRole('combobox', { name: /status/i })).toHaveValue('in_progress')
    expect(screen.getByRole('combobox', { name: /priority/i })).toHaveValue('high')
    expect(screen.getByLabelText('Description')).toBeInTheDocument()
    expect(container.querySelector('input[type="date"]')).toHaveValue('2026-12-31')
    expect(screen.getByTestId('owning-team-field-task-task-edit-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(container.querySelectorAll('[style]')).toHaveLength(0)
  })
})
