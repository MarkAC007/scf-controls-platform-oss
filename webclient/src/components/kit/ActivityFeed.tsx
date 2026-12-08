// SPDX-License-Identifier: AGPL-3.0-only
/**
 * ActivityFeed — a record's comments with its history among them, in time order.
 *
 * Generic over the record: `entity` names what it is ('task' today, 'deficiency' next) and
 * `entityId` which one. The comments come from `/comments?commentable_type=<entity>`; the
 * history from the audit log, read with `useEntityHistory`. Turning audit rows into lines is
 * the screen's business (each record words its own changes), so the feed takes the lines
 * ready made as `events`.
 *
 * A history that could not be read is said, and the comments are still shown: the history is
 * an addition, and the record is still there to work on.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { apiClient } from '../../data/apiClient'
import { ModernCommentThread, type ThreadEvent, type ThreadPerson } from '../ModernCommentThread'
import { TASK_AUDIT_ENTITY_TYPE } from '../../data/taskHistory'
import type { AuditLogEntry, AuditLogListResponse } from '../../types'

/** The records that have an activity feed. */
export type ActivityEntity = 'task' | 'deficiency'

/** The audit log's `entity_type` for each record. */
export const ACTIVITY_AUDIT_TYPES: Record<ActivityEntity, string> = {
  task: TASK_AUDIT_ENTITY_TYPE,
  deficiency: 'deficiency',
}

/** The most rows the audit log returns in one page. */
const HISTORY_PAGE = 200

export interface EntityHistoryState {
  /** The record's audit rows, newest first. */
  entries: AuditLogEntry[]
  /** True when the last read failed. */
  failed: boolean
  /** Read the rows again (after a change is saved, so its line appears). */
  refresh: () => void
}

/** The audit log's rows about one record: `GET /organizations/{org}/audit-log?entity_type=&entity_id=`. */
export function useEntityHistory(
  organizationId: string | null | undefined,
  entity: ActivityEntity,
  entityId: string | null | undefined,
): EntityHistoryState {
  const [entries, setEntries] = useState<AuditLogEntry[]>([])
  const [failed, setFailed] = useState(false)
  const [version, setVersion] = useState(0)

  // Another record's lines must not sit under this one while its own are fetched.
  useEffect(() => {
    setEntries([])
    setFailed(false)
  }, [organizationId, entity, entityId])

  useEffect(() => {
    if (!organizationId || !entityId) return
    let cancelled = false
    const query = new URLSearchParams({
      entity_type: ACTIVITY_AUDIT_TYPES[entity],
      entity_id: entityId,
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
        console.error('Failed to load the %s history:', entity, err)
        if (!cancelled) setFailed(true)
      })
    return () => { cancelled = true }
  }, [organizationId, entity, entityId, version])

  const refresh = useCallback(() => setVersion(v => v + 1), [])
  return { entries, failed, refresh }
}

export interface ActivityFeedProps {
  organizationId: string
  entity: ActivityEntity
  entityId: string
  /** The history as lines, oldest or newest first: the thread puts them in time order. */
  events: ThreadEvent[]
  /** The history could not be read: said above the comments. */
  historyFailed?: boolean
  /** The organisation's members, once loaded, so the screen can name people in its lines. */
  onPeopleLoaded?: (people: ThreadPerson[]) => void
  /** Heading id, for a section labelled by it. */
  headingId?: string
  heading?: ReactNode
  /** Classes on the section; the default is `activity-feed`. */
  className?: string
  readOnly?: boolean
}

export default function ActivityFeed({
  organizationId,
  entity,
  entityId,
  events,
  historyFailed = false,
  onPeopleLoaded,
  headingId = `${entity}-activity-label`,
  heading = 'Activity',
  className = 'activity-feed',
  readOnly,
}: ActivityFeedProps) {
  return (
    <section className={className} aria-labelledby={headingId}>
      <div className="task-detail-section-head">
        <h2 className="task-detail-page-card-label" id={headingId}>{heading}</h2>
      </div>
      {historyFailed && (
        <p className="task-detail-history-note" role="status">
          The history of changes could not be loaded. Comments are shown below.
        </p>
      )}
      <ModernCommentThread
        commentableType={entity}
        commentableId={entityId}
        organizationId={organizationId}
        events={events}
        onPeopleLoaded={onPeopleLoaded}
        readOnly={readOnly}
      />
    </section>
  )
}
