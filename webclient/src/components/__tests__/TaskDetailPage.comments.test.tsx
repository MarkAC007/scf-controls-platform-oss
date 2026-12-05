// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage — the real comment thread on a non-Scoping surface (#1154).
 *
 * What these tests defend:
 *   - the page's own ACTIVITY label stays the section label, and the thread
 *     below it uses its plain heading, not a second bench header strip
 *     (the strip is opt-in, for the Scoping notes tab only);
 *   - the thread's heading is a real h4, so the page keeps a heading element.
 */
import { render, screen, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import TaskDetailPage from '../TaskDetailPage'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

vi.mock('../../hooks/useIsOrgAdmin', () => ({
  useIsOrgAdmin: () => true,
}))

// The page asks the caller's role and resolves the owning team; neither is what this file tests.
vi.mock('../../hooks/useHasOrgRole', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useHasOrgRole')>()),
  useOrgRoleState: () => ({ allowed: true, resolved: true }),
}))
vi.mock('../../hooks/useTaskTeamOwnership', async importOriginal => ({
  ...(await importOriginal<typeof import('../../hooks/useTaskTeamOwnership')>()),
  useTaskTeamOwnership: () => ({
    ownershipFor: () => ({ team: null, source: 'none' }),
    resolved: true,
    teams: [],
    error: null,
    loading: false,
  }),
}))
vi.mock('../../hooks/useOrgMemberTypes', () => ({
  useOrgMemberTypes: () => ({ memberTypeOf: () => undefined, loaded: true }),
}))
vi.mock('../../hooks/useAssignableMembers', () => ({
  useAssignableMembers: () => ({ members: [], loaded: true, failed: false }),
}))
vi.mock('../TaskOwningTeamField', () => ({ default: () => null }))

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

const TASK = {
  id: 'task-001',
  evidence_tracking_id: 'et-a',
  evidence_id: 'E-0134',
  task_type: 'collection',
  title: 'Collect device inventory',
  description: 'Export the device list',
  priority: 'high',
  due_date: '2026-08-28',
  status: 'in_progress',
  assigned_user_id: null,
  owning_team_id: null,
  frequency: 'quarterly',
  method_of_collection: 'API export',
  assigned_user: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockImplementation((url: string) => {
    if (url.startsWith('/comments')) return Promise.resolve([])
    if (url.includes('/members')) return Promise.resolve([])
    return Promise.resolve(TASK)
  })
})

describe('TaskDetailPage — comment thread', () => {
  it('renders the thread under ACTIVITY with a plain h4 heading and no bench strip', async () => {
    let container!: HTMLElement
    await act(async () => {
      ;({ container } = render(
        <TaskDetailPage
          organizationId="org-1"
          taskId="task-001"
          visibleTasks={[TASK] as never}
          onTaskItemChange={vi.fn()}
          onNavigateToEvidence={vi.fn()}
        />,
      ))
    })

    const activity = container.querySelector('.task-detail-activity-section') as HTMLElement
    expect(activity).not.toBeNull()
    expect(activity).toHaveTextContent(/^Activity/)

    const thread = activity.querySelector('.comment-thread') as HTMLElement
    expect(thread).not.toBeNull()
    expect(thread.querySelector('.container-header')).toBeNull()
    expect(screen.getByRole('heading', { level: 4, name: 'Comments · 0' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Post comment' })).toBeInTheDocument()
  })
})
