// SPDX-License-Identifier: AGPL-3.0-only
/**
 * useTaskHistory — the audit log's rows about one task, for its Activity.
 *
 * Two reads: the task's rows (newest first, at most the API's 200 a page) and
 * the organisation's teams, so a change of owning team can be printed by name.
 * Viewers may read both.
 *
 * The rows are re-read when `refresh` is called, which the task page does
 * after each change it saves, so a new line appears without a reload.
 *
 * A failed read is reported (`failed`) rather than thrown: the history is an
 * addition to the page, and the task itself is still there to work on.
 */
import { useCallback, useEffect, useState } from 'react'

import { apiClient } from '../data/apiClient'
import { useEntityHistory } from '../components/kit/ActivityFeed'
import type { AuditLogEntry, Team } from '../types'

export interface TaskHistoryState {
  entries: AuditLogEntry[]
  /** A team's name by id, or undefined when it is not among the organisation's teams. */
  teamNameOf: (teamId: string) => string | undefined
  /** True when the last read of the rows failed. */
  failed: boolean
  /** Read the rows again. */
  refresh: () => void
}

export function useTaskHistory(
  organizationId: string | null | undefined,
  taskId: string | null | undefined,
): TaskHistoryState {
  // The rows themselves: the kit's reader, the same one a deficiency's activity uses.
  const { entries, failed, refresh } = useEntityHistory(organizationId, 'task', taskId)
  const [teamNames, setTeamNames] = useState<Map<string, string>>(new Map())

  useEffect(() => {
    if (!organizationId) {
      setTeamNames(new Map())
      return
    }
    let cancelled = false
    setTeamNames(new Map())
    apiClient
      .get<Team[]>(`/organizations/${organizationId}/teams?include_inactive=true`)
      .then(teams => {
        if (cancelled || !Array.isArray(teams)) return
        setTeamNames(new Map(teams.map(team => [String(team.id), team.name])))
      })
      .catch(err => {
        // The lines still read; a team is then "a team no longer listed".
        console.error('Failed to load team names for the task history:', err)
      })
    return () => { cancelled = true }
  }, [organizationId])

  const teamNameOf = useCallback((teamId: string) => teamNames.get(String(teamId)), [teamNames])

  return { entries, teamNameOf, failed, refresh }
}

export default useTaskHistory
