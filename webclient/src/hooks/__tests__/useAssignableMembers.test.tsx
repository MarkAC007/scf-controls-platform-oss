// SPDX-License-Identifier: AGPL-3.0-only
/**
 * useAssignableMembers — who the assignee field offers.
 *
 * The API accepts an editor or an administrator of the task's organisation as
 * a task's assignee and refuses everyone else. The field must offer exactly
 * those: a viewer in the list would be a choice that always answers 422.
 */
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useAssignableMembers } from '../useAssignableMembers'
import { getOrgMemberSummaries } from '../../data/apiClient'

vi.mock('../../data/apiClient', () => ({
  getOrgMemberSummaries: vi.fn(),
}))

const mockMembers = vi.mocked(getOrgMemberSummaries)

const member = (userId: string, role: string, displayName: string | undefined, email = `${userId}@example.invalid`) => ({
  id: `m-${userId}`, organization_id: 'org-1', user_id: userId, role, member_type: 'internal',
  joined_at: '2026-01-01T00:00:00Z', user: { id: userId, email, display_name: displayName },
}) as Awaited<ReturnType<typeof getOrgMemberSummaries>>[number]

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useAssignableMembers', () => {
  it('offers editors and administrators by name, in name order, and no viewer', async () => {
    mockMembers.mockResolvedValue([
      member('u-3', 'viewer', 'Vera Viewer'),
      member('u-2', 'editor', 'Omar Haddad'),
      member('u-1', 'admin', 'Ada Lovelace'),
    ])
    const { result } = renderHook(() => useAssignableMembers('org-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(mockMembers).toHaveBeenCalledWith('org-1')
    expect(result.current.members).toEqual([
      { id: 'u-1', name: 'Ada Lovelace' },
      { id: 'u-2', name: 'Omar Haddad' },
    ])
    expect(result.current.failed).toBe(false)
  })

  it('leaves out a role it does not know rather than offer someone the API may refuse', async () => {
    mockMembers.mockResolvedValue([member('u-9', 'auditor', 'Una Auditor'), member('u-2', 'editor', 'Omar Haddad')])
    const { result } = renderHook(() => useAssignableMembers('org-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.members.map(m => m.id)).toEqual(['u-2'])
  })

  it('names a member with no display name by their email', async () => {
    mockMembers.mockResolvedValue([member('u-4', 'editor', undefined, 'sam@example.invalid')])
    const { result } = renderHook(() => useAssignableMembers('org-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.members).toEqual([{ id: 'u-4', name: 'sam@example.invalid' }])
  })

  it('says the read failed, with nobody offered', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockMembers.mockRejectedValue(new Error('503'))
    const { result } = renderHook(() => useAssignableMembers('org-1'))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.failed).toBe(true)
    expect(result.current.members).toEqual([])
    quiet.mockRestore()
  })

  it('does not offer one organisation’s people while another’s are being read', async () => {
    mockMembers.mockResolvedValueOnce([member('u-1', 'admin', 'Ada Lovelace')])
    const { result, rerender } = renderHook(({ org }) => useAssignableMembers(org), { initialProps: { org: 'org-1' } })
    await waitFor(() => expect(result.current.members).toHaveLength(1))
    mockMembers.mockReturnValueOnce(new Promise(() => {}))
    rerender({ org: 'org-2' })
    await waitFor(() => expect(result.current.loaded).toBe(false))
    expect(result.current.members).toEqual([])
  })

  it('reads nothing without an organisation', () => {
    const { result } = renderHook(() => useAssignableMembers(null))
    expect(mockMembers).not.toHaveBeenCalled()
    expect(result.current).toEqual({ members: [], loaded: false, failed: false })
  })
})
