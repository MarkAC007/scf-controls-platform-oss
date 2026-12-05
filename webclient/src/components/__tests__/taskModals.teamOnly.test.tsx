// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Who the two task forms let a person name.
 *
 * The create form offers an assignee, optionally: a task may name the person
 * doing it (decided 2026-12-04) and its team stays the owner. With nobody
 * named, the request carries no `assigned_user_id` key at all.
 *
 * The edit form, opened from an evidence item's panel, offers no person and
 * must not *re-send* the one already stored: echoing `assigned_user_id` back
 * on every save would turn a title edit into a change of assignee. The
 * assignee is changed on the task's own page.
 *
 * The payload assertions are on `Object.keys`, not on the value. A body
 * carrying `assigned_user_id: null` would pass a value check while still being
 * the wrong request: on edit, sending it would clear an assignee nobody asked
 * to clear.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TaskCreationModal } from '../TaskCreationModal'
import { TaskEditModal } from '../TaskEditModal'
import { apiClient } from '../../data/apiClient'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

// The people who can be given a task: a fixed answer here; the hook has its own test.
const assignable = vi.hoisted(() => ({
  members: [] as { id: string; name: string }[], loaded: true, failed: false,
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => assignable,
}))

vi.mock('../TaskOwningTeamField', () => ({
  default: ({ idPrefix }: { idPrefix: string }) => (
    <div data-testid={`owning-team-field-${idPrefix}`}>Owning team</div>
  ),
}))

const mockApi = vi.mocked(apiClient)

const ORG = 'org-modals'
const TRACKING = 'tracking-modals'

const MEMBERS = [
  {
    user: {
      id: 'u-someone',
      email: 'someone@example.com',
      display_name: 'Someone Assignable',
    },
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockResolvedValue(MEMBERS)
  mockApi.post.mockResolvedValue({})
  mockApi.patch.mockResolvedValue({})
})

/** Every control that would let an operator pick a person. */
function expectsNoUserPicker() {
  expect(screen.queryByLabelText(/assign to/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/^assign to$/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/^assigned to$/i)).not.toBeInTheDocument()
  expect(screen.queryByText('Unassigned')).not.toBeInTheDocument()
  expect(
    screen.queryByText('Someone Assignable')
  ).not.toBeInTheDocument()
}

describe('TaskCreationModal', () => {
  const renderCreate = () => render(
    <TaskCreationModal
      evidenceTrackingId={TRACKING}
      evidenceId="E-MODAL"
      organizationId={ORG}
      onClose={vi.fn()}
      onTaskCreated={vi.fn()}
    />
  )

  beforeEach(() => {
    assignable.members = [{ id: 'u-someone', name: 'Someone Assignable' }]
    assignable.loaded = true
    assignable.failed = false
  })

  it('offers a team, and an assignee that starts at nobody', async () => {
    renderCreate()
    expect(await screen.findByTestId('owning-team-field-new-task')).toBeInTheDocument()
    const field = screen.getByLabelText('Assignee') as HTMLSelectElement
    expect(field.value).toBe('')
    expect(Array.from(field.options).map(o => o.textContent)).toEqual(['Unassigned', 'Someone Assignable'])
    expect(screen.getByText('Optional. Left unassigned, the task is with its owning team.')).toBeInTheDocument()
  })

  it('posts a body with no assigned_user_id key at all when nobody is named', async () => {
    const user = userEvent.setup()
    renderCreate()

    await screen.findByTestId('owning-team-field-new-task')
    await user.click(screen.getByRole('button', { name: /create task/i }))

    await waitFor(() => expect(mockApi.post).toHaveBeenCalled())
    const [url, body] = mockApi.post.mock.calls[0]
    expect(url).toBe('/evidence-tasks')
    expect(Object.keys(body as object)).not.toContain('assigned_user_id')
    expect(Object.keys(body as object)).toContain('owning_team_id')
  })

  it('posts the person who was named, and the team beside them', async () => {
    const user = userEvent.setup()
    renderCreate()

    await screen.findByTestId('owning-team-field-new-task')
    await user.selectOptions(screen.getByLabelText('Assignee'), 'u-someone')
    await user.click(screen.getByRole('button', { name: /create task/i }))

    await waitFor(() => expect(mockApi.post).toHaveBeenCalled())
    const body = mockApi.post.mock.calls[0][1] as Record<string, unknown>
    expect(body.assigned_user_id).toBe('u-someone')
    expect(Object.keys(body)).toContain('owning_team_id')
  })

  it('a person named and then taken back is not sent', async () => {
    const user = userEvent.setup()
    renderCreate()

    await screen.findByTestId('owning-team-field-new-task')
    await user.selectOptions(screen.getByLabelText('Assignee'), 'u-someone')
    await user.selectOptions(screen.getByLabelText('Assignee'), '')
    await user.click(screen.getByRole('button', { name: /create task/i }))

    await waitFor(() => expect(mockApi.post).toHaveBeenCalled())
    expect(Object.keys(mockApi.post.mock.calls[0][1] as object)).not.toContain('assigned_user_id')
  })
})

describe('TaskEditModal', () => {
  const TASK_WITH_LEGACY_ASSIGNEE = {
    id: 'task-legacy',
    evidence_tracking_id: TRACKING,
    task_type: 'collection',
    title: 'Collect the export',
    description: '',
    priority: 'medium',
    status: 'not_started',
    due_date: '2026-12-31',
    owning_team_id: null,
    assigned_user_id: 'u-departed',
  }

  it('offers a team and no person, even on a task that carries one', async () => {
    render(
      <TaskEditModal
        task={TASK_WITH_LEGACY_ASSIGNEE}
        organizationId={ORG}
        onClose={vi.fn()}
        onTaskUpdated={vi.fn()}
      />
    )

    expect(
      await screen.findByTestId('owning-team-field-task-task-legacy')
    ).toBeInTheDocument()
    expectsNoUserPicker()
  })

  it('saves a task with a stored assignee without re-sending it', async () => {
    // The regression that matters. A non-null re-send is now a 422, so a save
    // that echoed the stored value back would break editing any pre-cutover
    // task -- and it would break it on a field the operator did not touch.
    const user = userEvent.setup()
    render(
      <TaskEditModal
        task={TASK_WITH_LEGACY_ASSIGNEE}
        organizationId={ORG}
        onClose={vi.fn()}
        onTaskUpdated={vi.fn()}
      />
    )

    await screen.findByTestId('owning-team-field-task-task-legacy')
    await user.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(mockApi.patch).toHaveBeenCalled())
    const [url, body] = mockApi.patch.mock.calls[0]
    expect(url).toBe('/evidence-tasks/task-legacy')
    // Omitted, not nulled: clearing an assignee is a deliberate act with its
    // own path, never a side effect of saving an unrelated edit.
    expect(Object.keys(body as object)).not.toContain('assigned_user_id')
  })
})
