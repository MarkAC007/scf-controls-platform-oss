// SPDX-License-Identifier: AGPL-3.0-only
/**
 * useAssignableMembers — the people of an organisation who can be given a task.
 *
 * A task may name the person doing it. The API accepts an editor or an
 * administrator of the task's organisation and nobody else (a viewer would
 * find the task in "My Tasks" with nothing they may do to it), so this offers
 * exactly those, by name. The API decides; this only keeps the picker from
 * offering what it would refuse.
 *
 * One read of the members list per organisation. A failed read leaves the
 * list empty and says so (`failed`), so the field can explain itself rather
 * than look as if the organisation has no one in it.
 */
import { useEffect, useState } from 'react'

import { getOrgMemberSummaries } from '../data/apiClient'
import { personName } from '../data/taskModel'

export interface AssignableMember {
  id: string
  name: string
}

const CAN_TAKE_TASKS = new Set(['editor', 'admin'])

export interface AssignableMembers {
  members: AssignableMember[]
  /** True once the list, or a failure, has arrived. */
  loaded: boolean
  failed: boolean
}

export function useAssignableMembers(organizationId: string | null | undefined): AssignableMembers {
  const [members, setMembers] = useState<AssignableMember[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    // Another organisation's people must not be offered while this one's are read.
    setMembers([])
    setLoaded(false)
    setFailed(false)
    if (!organizationId) return
    let cancelled = false
    getOrgMemberSummaries(organizationId)
      .then(rows => {
        if (cancelled) return
        setMembers(
          rows
            .filter(row => CAN_TAKE_TASKS.has(row.role))
            .map(row => ({ id: String(row.user_id), name: personName(row.user) || 'Unnamed member' }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        )
        setLoaded(true)
      })
      .catch(err => {
        console.error('Failed to load the people who can take a task:', err)
        if (cancelled) return
        setFailed(true)
        setLoaded(true)
      })
    return () => { cancelled = true }
  }, [organizationId])

  return { members, loaded, failed }
}

export default useAssignableMembers
