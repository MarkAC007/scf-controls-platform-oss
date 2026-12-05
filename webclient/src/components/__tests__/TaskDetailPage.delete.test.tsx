// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage — delete, and the rich description.
 *
 * What these tests defend:
 *   - Delete is shown to org admins only (the API refuses below admin, so a
 *     member must not be offered a button that will fail);
 *   - Delete asks first; confirming calls DELETE /evidence-tasks/{id}, tells
 *     the list via onTaskDeleted, and leaves the page via onTaskItemChange(null);
 *   - a failed delete keeps the dialog open with the error;
 *   - (won't do, which now asks for a reason, is covered in TaskDetailPage.test.tsx);
 *   - the description renders links as links.
 */
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import TaskDetailPage from '../TaskDetailPage'

vi.mock('../../data/apiClient', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

let admin = true
vi.mock('../../hooks/useIsOrgAdmin', () => ({
  useIsOrgAdmin: () => admin,
}))

vi.mock('../ModernCommentThread', () => ({
  ModernCommentThread: () => <div>Comments</div>,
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
  description: 'Export from the console: https://admin.example.com/devices then run `export --all`',
  priority: 'high',
  due_date: '2026-08-28',
  status: 'in_progress',
  assigned_user_id: null,
  owning_team_id: null,
  frequency: 'quarterly',
  method_of_collection: 'API export',
  assigned_user: null,
}

function makeProps(overrides?: Partial<Parameters<typeof TaskDetailPage>[0]>) {
  return {
    organizationId: 'org-1',
    taskId: 'task-001',
    visibleTasks: [TASK],
    onTaskItemChange: vi.fn(),
    onNavigateToEvidence: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  admin = true
  mockApi.get.mockResolvedValue(TASK)
  mockApi.patch.mockResolvedValue({})
  mockApi.delete.mockResolvedValue(undefined)
})

/** Delete lives in the top bar's "More actions" menu. */
function openDelete() {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete task…' }))
}

describe('TaskDetailPage — delete', () => {
  it('hides Delete from non-admins', async () => {
    admin = false
    await act(async () => { render(<TaskDetailPage {...makeProps()} />) })
    expect(screen.queryByRole('button', { name: 'Delete task' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull()
  })

  it('asks for confirmation, then deletes and leaves the page', async () => {
    const onTaskDeleted = vi.fn()
    const onTaskItemChange = vi.fn()
    await act(async () => {
      render(<TaskDetailPage {...makeProps({ onTaskDeleted, onTaskItemChange })} />)
    })

    openDelete()
    expect(mockApi.delete).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Delete task' })
    expect(dialog).toHaveTextContent(/cannot be undone/i)

    // The confirm is the button inside the dialog.
    const confirm = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Delete task')!
    fireEvent.click(confirm)

    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/evidence-tasks/task-001'))
    await waitFor(() => expect(onTaskDeleted).toHaveBeenCalledWith('task-001'))
    expect(onTaskItemChange).toHaveBeenCalledWith(null)
  })

  it('keeps the dialog open and shows the error when the delete fails', async () => {
    mockApi.delete.mockRejectedValueOnce(new Error('Admin role required'))
    const onTaskDeleted = vi.fn()
    await act(async () => { render(<TaskDetailPage {...makeProps({ onTaskDeleted })} />) })

    openDelete()
    const dialog = screen.getByRole('dialog', { name: 'Delete task' })
    const confirm = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Delete task')!
    fireEvent.click(confirm)

    expect(await screen.findByRole('alert')).toHaveTextContent('Admin role required')
    expect(screen.getByRole('dialog', { name: 'Delete task' })).toBeInTheDocument()
    expect(onTaskDeleted).not.toHaveBeenCalled()
  })

  it('Cancel closes the dialog without calling the API', async () => {
    await act(async () => { render(<TaskDetailPage {...makeProps()} />) })
    openDelete()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockApi.delete).not.toHaveBeenCalled()
  })
})

describe('TaskDetailPage — rich description', () => {
  it('renders a URL in the description as a link and backticks as code', async () => {
    await act(async () => { render(<TaskDetailPage {...makeProps()} />) })
    const link = screen.getByRole('link', { name: 'https://admin.example.com/devices' })
    expect(link).toHaveAttribute('href', 'https://admin.example.com/devices')
    expect(link).toHaveAttribute('target', '_blank')
    expect(document.querySelector('.task-detail-description-text code')?.textContent).toBe('export --all')
  })
})

describe('TaskDetailPage — More actions menu', () => {
  it('opens on its item, and Escape closes it back to its button without paging or leaving', async () => {
    const onTaskItemChange = vi.fn()
    await act(async () => { render(<TaskDetailPage {...makeProps({ onTaskItemChange, visibleTasks: [TASK, { ...TASK, id: 'task-002' }] })} />) })
    const more = screen.getByRole('button', { name: 'More actions' })
    expect(more).toHaveAttribute('aria-haspopup', 'menu')
    expect(more).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(more)
    expect(more).toHaveAttribute('aria-expanded', 'true')
    const item = screen.getByRole('menuitem', { name: 'Delete task…' })
    expect(item).toHaveFocus()

    fireEvent.keyDown(item, { key: 'ArrowRight' })
    fireEvent.keyDown(item, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(more).toHaveFocus()
    expect(onTaskItemChange).not.toHaveBeenCalled()
  })

  it('closes when the pointer goes down anywhere else', async () => {
    await act(async () => { render(<TaskDetailPage {...makeProps()} />) })
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.pointerDown(screen.getByRole('menuitem', { name: 'Delete task…' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('puts focus in the dialog on the safe choice, and back on More actions when it closes', async () => {
    const onTaskItemChange = vi.fn()
    await act(async () => { render(<TaskDetailPage {...makeProps({ onTaskItemChange })} />) })
    const more = screen.getByRole('button', { name: 'More actions' })

    openDelete()
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(more).toHaveFocus()

    openDelete()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(more).toHaveFocus()
    expect(onTaskItemChange).not.toHaveBeenCalled()
  })
})
