// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TasksPage: a task's short id (TSK-0142).
 *
 * What these tests defend:
 *   - the list row and the board card each show the id the API sent, as it was sent;
 *   - a task the API sent no id for shows none, and never its database id in its place;
 *   - the search finds a task by its id, in full or by its digits.
 */
import { render, screen, waitFor } from '@testing-library/react'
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

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }))
vi.mock('react-hot-toast', () => ({ default: toastMock, toast: toastMock }))

vi.mock('../../hooks/useHasOrgRole', () => ({
  useOrgRoleState: () => ({ allowed: true, resolved: true }),
  useIsOrgEditor: () => true,
  useHasOrgRole: () => true,
}))

vi.mock('../ModernCommentThread', () => ({ ModernCommentThread: () => <div>Comments</div> }))

const mockApi = vi.mocked(apiClient)

const task = (uuid: string, title: string, extra: Record<string, unknown> = {}) => ({
  id: uuid,
  evidence_tracking_id: `tracking-${uuid}`,
  evidence_id: 'E-TPM-03',
  task_type: 'collection',
  title,
  description: null,
  priority: 'medium',
  due_date: '2099-01-15',
  status: 'not_started',
  assigned_user_id: null,
  owning_team_id: null,
  completion_notes: null,
  ...extra,
})

const NUMBERED = '3f2c1d9e-0000-4000-8000-000000000142'
const LATER = '3f2c1d9e-0000-4000-8000-000000012345'
const UNNUMBERED = '3f2c1d9e-0000-4000-8000-00000000beef'

const ROWS = [
  task(NUMBERED, 'Review third-party service reports', { task_number: 142, display_id: 'TSK-0142' }),
  task(LATER, 'Export the current risk register', { task_number: 12345, display_id: 'TSK-12345' }),
  task(UNNUMBERED, 'A task from an older API'),
]

function renderPage(query: string) {
  window.history.replaceState(null, '', query)
  return render(<TasksPage organizationId="org-1" onNavigateToEvidence={vi.fn()} />)
}

const idBeside = (title: string, container: string) =>
  screen.getByText(title).closest(container)?.querySelector('.tasks-task-id, .work-card-id')?.textContent ?? null

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockImplementation((url: string) =>
    Promise.resolve(String(url).startsWith('/evidence-tasks?') ? ROWS : []))
  vi.mocked(listTeams).mockResolvedValue([])
  vi.mocked(listTeamAssignments).mockResolvedValue({})
  vi.mocked(getTeam).mockRejectedValue(new Error('not used'))
  vi.mocked(getOrgMemberSummaries).mockResolvedValue([])
})

afterEach(() => {
  window.history.replaceState(null, '', '/')
})

describe('TasksPage — the short id on a list row', () => {
  it('shows the id the API sent, under the title', async () => {
    renderPage('/?tab=tasks&scope=all')
    await screen.findByText('Review third-party service reports')
    expect(idBeside('Review third-party service reports', '[role="listitem"]')).toBe('TSK-0142')
    expect(idBeside('Export the current risk register', '[role="listitem"]')).toBe('TSK-12345')
  })

  it('shows no id, and no database id, for a task that came without one', async () => {
    const { container } = renderPage('/?tab=tasks&scope=all')
    await screen.findByText('A task from an older API')
    expect(idBeside('A task from an older API', '[role="listitem"]')).toBeNull()
    expect(container.textContent).not.toContain(UNNUMBERED)
    expect(container.textContent).not.toContain(NUMBERED)
  })
})

describe('TasksPage — the short id on a board card', () => {
  it('shows the id the API sent on the card', async () => {
    const { container } = renderPage('/?tab=tasks&scope=all&view=board')
    await screen.findByText('Review third-party service reports')
    expect(idBeside('Review third-party service reports', '.work-card')).toBe('TSK-0142')
    expect(idBeside('A task from an older API', '.work-card')).toBeNull()
    expect(container.textContent).not.toContain(NUMBERED)
  })
})

describe('TasksPage — searching by the short id', () => {
  const shown = () =>
    [...document.querySelectorAll('.tasks-row-title-text')].map(el => el.textContent)

  it('finds the one task with that id', async () => {
    const user = userEvent.setup()
    renderPage('/?tab=tasks&scope=all')
    await screen.findByText('Review third-party service reports')

    await user.type(screen.getByRole('searchbox'), 'tsk-0142')
    await waitFor(() => expect(shown()).toEqual(['Review third-party service reports']))
  })

  it('finds a task by the digits alone', async () => {
    const user = userEvent.setup()
    renderPage('/?tab=tasks&scope=all')
    await screen.findByText('Review third-party service reports')

    await user.type(screen.getByRole('searchbox'), '12345')
    await waitFor(() => expect(shown()).toEqual(['Export the current risk register']))
  })
})
