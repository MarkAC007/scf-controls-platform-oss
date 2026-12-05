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
import { TASK_AUDIT_ENTITY_TYPE } from '../data/taskHistory'
import type { AuditLogEntry, AuditLogListResponse, Team } from '../types'

/** The most rows the audit log returns in one page. */
const HISTORY_PAGE = 200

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
  const [entries, setEntries] = useState<AuditLogEntry[]>([])
  const [failed, setFailed] = useState(false)
  const [teamNames, setTeamNames] = useState<Map<string, string>>(new Map())
  const [version, setVersion] = useState(0)

  // Another task's lines must not sit under this one while its own are fetched.
  useEffect(() => {
    setEntries([])
    setFailed(false)
  }, [organizationId, taskId])

  useEffect(() => {
    if (!organizationId || !taskId) return
    let cancelled = false
    const query = new URLSearchParams({
      entity_type: TASK_AUDIT_ENTITY_TYPE,
      entity_id: taskId,
      limit: String(HISTORY_PAGE),
    })
    apiClient
      .get<AuditLogListResponse>(`/organizations/${organizationId}/audit-log?${query}`)
      .then(response => {
        if (cancelled) return
        setEntries(Array.isArray(response?.entries) ? response.entries : [])
        setFailed(false)
      })
      .catch(err => {
        console.error('Failed to load the task history:', err)
        if (!cancelled) setFailed(true)
      })
    return () => { cancelled = true }
  }, [organizationId, taskId, version])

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
  const refresh = useCallback(() => setVersion(v => v + 1), [])

  return { entries, teamNameOf, failed, refresh }
}

export default useTaskHistory
