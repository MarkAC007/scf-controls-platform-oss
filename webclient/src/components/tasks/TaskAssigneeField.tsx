// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskAssigneeField — the person doing one task.
 *
 * A task is owned by a team and may also name the person doing it. Naming
 * nobody is the ordinary case and is not a fault: the task is then with its
 * team, so the empty choice reads "Unassigned" and the line under it says
 * where the task falls.
 *
 * Only people the API would accept are offered (editors and administrators
 * of the organisation). A task can still carry somebody who is no longer one
 * of them: that person stays in the list so the field never shows a different
 * name from the one stored, the line under the field says they can no longer
 * take tasks (a closed select cuts a long option short, so it is not left to
 * the option's text), and choosing anyone else or "Unassigned" moves the task on.
 */
import { useAssignableMembers } from '../../hooks/useAssignableMembers'
import { personName, type TaskPerson } from '../../data/taskModel'

interface TaskAssigneeFieldProps {
  organizationId: string
  /** The task's `assigned_user_id`, or null when nobody is named. */
  value: string | null
  /** The person stored on the task, as the API named them: prints a name the members list may no longer hold. */
  stored?: TaskPerson | null
  onChange: (userId: string | null) => void
  disabled?: boolean
  id: string
  className?: string
}

export default function TaskAssigneeField({
  organizationId, value, stored, onChange, disabled = false, id, className = 'task-detail-select',
}: TaskAssigneeFieldProps) {
  const { members, loaded, failed } = useAssignableMembers(organizationId)
  const listed = value ? members.some(member => member.id === value) : true
  const storedName = personName(stored) || 'Someone no longer listed'
  // Known only once the list has loaded: until then the stored person may simply not have arrived yet.
  const stale = Boolean(value) && !listed && loaded && !failed

  return (
    <>
      <select
        id={id}
        className={className}
        value={value ?? ''}
        onChange={e => onChange(e.target.value === '' ? null : e.target.value)}
        disabled={disabled || !loaded}
      >
        <option value="">Unassigned</option>
        {value && !listed && (
          <option value={value}>{storedName}</option>
        )}
        {members.map(member => (
          <option key={member.id} value={member.id}>{member.name}</option>
        ))}
      </select>
      {stale && (
        <p className="task-assignee-note task-assignee-note--stale">
          {storedName} can no longer take tasks here. Choose someone else, or Unassigned.
        </p>
      )}
      {failed && (
        <p className="task-assignee-note task-assignee-note--error" role="alert">
          The list of people could not be loaded. Reload the page to choose someone.
        </p>
      )}
    </>
  )
}
