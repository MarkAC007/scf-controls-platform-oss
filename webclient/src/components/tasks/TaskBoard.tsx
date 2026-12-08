// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The task board: the board kit's WorkBoard, with a column per status and Won't do folded into a
 * rail until it is asked for.
 *
 * A card moves two ways (its Move menu, or a drag: with a mouse the whole card, on a touch screen
 * its handle), and both end in the same call the list's status pill makes (one PATCH, shown at
 * once, put back if the API refuses).
 *
 * Won't do asks for its reason first. Completing a card whose task has checklist steps unticked
 * asks first too: `onMove` resolves false, the card stays where it was, and the page's dialog
 * decides.
 *
 * Who may move what is the page's rule (`canMoveOnBoard`): a viewer gets no handle and no drag,
 * and a measurement task never moves (it has no evidence-task status; it is done by logging a
 * value, and keeps its "Log value" here as in the list).
 */
import type { MeasurementTask } from '../../data/securityObjectivesApi'
import {
  PRIORITY_LABELS,
  TASK_TYPE_LABELS,
  dueText,
  formatTaskDate,
  getDaysUntilDue,
  isClosedStatus,
  isTaskOverdue,
  personName,
  type TaskPerson,
  type TaskStatus,
} from '../../data/taskModel'
import { BOARD_COLUMNS, BOARD_PAGE_SIZE, canMoveOnBoard } from '../../data/taskViews'
import { DUE_TONE_CLASS, priorityClass, taskStatusTone, typeClass } from './taskClasses'
import TaskChecklistMark from './TaskChecklistMark'
import Avatar from '../kit/Avatar'
import WorkBoard, { type BoardAdapter, type BoardColumn } from '../kit/WorkBoard'
import type { CardModel } from '../kit/WorkCard'

/** What a card needs to know about a task. */
export interface BoardTask {
  id: string
  /** The task's short id as it is shown, e.g. TSK-0142. A measurement row has none. */
  display_id?: string | null
  title: string
  status: string
  priority: string
  task_type: string
  due_date: string
  evidence_id: string
  completion_notes?: string
  completed_date?: string
  measurement?: MeasurementTask
  /** The person doing the task, when one is named. */
  assigned_user?: TaskPerson | null
  /** Its checklist steps and how many are ticked: "2/5" on the card. */
  checklist_total?: number | null
  checklist_done?: number | null
}

export interface TaskBoardProps<T extends BoardTask> {
  rows: T[]
  canEdit: boolean
  /** Tasks whose status is being saved: their Move button waits. */
  savingIds: ReadonlySet<string>
  /** A refused change, by task id, said on the card it was made on. */
  errors: Record<string, string>
  /** A dialog is open over the board (the won't do reason, "complete anyway?"): focus is left to it until it closes. */
  modalOpen: boolean
  onOpen: (task: T) => void
  /**
   * Resolves true when the status was changed. Won't do resolves false and asks for its reason;
   * completing with checklist steps unticked resolves false and asks "complete anyway?".
   */
  onMove: (task: T, status: TaskStatus) => Promise<boolean>
  onOpenEvidence: (evidenceId: string) => void
  onLog: (task: MeasurementTask) => void
  /** The owning team's name; null for none, undefined while it is not known yet. */
  teamNameOf: (task: T) => string | null | undefined
  /** A task just made with "New task": drawn in its column even past the first page. */
  createdId?: string | null
}

const COLUMN_LABELS: Record<TaskStatus, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  completed: 'Completed',
  wont_do: 'Won’t do',
}

const COLUMNS: BoardColumn[] = BOARD_COLUMNS.map(status => ({
  key: status,
  label: COLUMN_LABELS[status],
  tone: taskStatusTone(status),
  collapsible: status === 'wont_do',
}))

const statusOf = (task: BoardTask) => task.status

const NOTES_ICON = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path
      d="M2.5 1.5h7v6.2L7.2 10.5H2.5v-9zM7 10.3V7.5h2.4M4.3 4h3.4M4.3 6h2"
      stroke="currentColor"
      strokeWidth="1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const TEAM_ICON = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <circle cx="4.2" cy="4" r="1.8" stroke="currentColor" strokeWidth="1" />
    <circle cx="8.4" cy="4.6" r="1.4" stroke="currentColor" strokeWidth="1" />
    <path d="M1 10c.4-1.9 1.6-2.9 3.2-2.9s2.8 1 3.2 2.9M7.6 7.4c1.6-.2 2.8.7 3.2 2.3" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
  </svg>
)

export default function TaskBoard<T extends BoardTask>({
  rows,
  canEdit,
  savingIds,
  errors,
  modalOpen,
  onOpen,
  onMove,
  onOpenEvidence,
  onLog,
  teamNameOf,
  createdId = null,
}: TaskBoardProps<T>) {
  /* -- A card's slots ------------------------------------------------------ */
  const card = (task: T): CardModel => {
    const m = task.measurement
    const closed = isClosedStatus(task.status)
    const due = dueText(getDaysUntilDue(task.due_date), closed)
    // A closed card says when it was closed, when that is known; an open one how soon it is due.
    const closedOn = closed && !m && task.completed_date
      ? `${task.status === 'completed' ? 'Completed' : 'Closed'} ${formatTaskDate(task.completed_date)}`
      : null
    const dueLabel = closedOn || due.text || (task.due_date ? `Due ${formatTaskDate(task.due_date)}` : 'No due date')
    const team = teamNameOf(task)
    const assignee = personName(task.assigned_user)

    return {
      title: task.title || 'Untitled Task',
      titleLink: m ? { kind: 'isms-metric', id: m.objective_id } : undefined,
      id: !m && task.display_id ? task.display_id : undefined,
      chip: <span className={typeClass(task.task_type)}>{TASK_TYPE_LABELS[task.task_type] || task.task_type}</span>,
      priority: task.priority
        ? { label: PRIORITY_LABELS[task.priority] || task.priority, className: priorityClass(task.priority) }
        : undefined,
      overdue: isTaskOverdue(task),
      meta: (
        <>
          {m ? (
            <span className="tasks-card-ref">{m.ref}</span>
          ) : (
            <button
              type="button"
              className="tasks-card-ref tasks-card-ref--link"
              onClick={() => onOpenEvidence(task.evidence_id)}
              aria-label={`Open evidence item ${task.evidence_id}`}
              title={`Open evidence item ${task.evidence_id}`}
            >
              {task.evidence_id}
            </button>
          )}
          <span className={`tasks-card-due ${closedOn ? 'tasks-card-due--closed' : DUE_TONE_CLASS[due.tone]}`}>{dueLabel}</span>
          {!m && <TaskChecklistMark task={task} />}
          {!m && task.completion_notes && (
            <span className="tasks-card-notes" title={task.completion_notes} role="img" aria-label="Has completion notes">
              {NOTES_ICON}
            </span>
          )}
        </>
      ),
      body: (
        <>
          {m && (
            <div className="tasks-card-measure">
              <span className="tasks-card-measure-name">{m.metric_name}</span>
              {task.status === 'completed' && m.value_text && (
                <span className="tasks-card-measure-logged">
                  Logged {m.value_text}{m.completed_date ? ` on ${formatTaskDate(m.completed_date)}` : ''}
                </span>
              )}
              {task.status !== 'completed' && canEdit && (
                <button type="button" className="btn-secondary tasks-measure-log" onClick={() => onLog(m)}>
                  Log value
                </button>
              )}
            </div>
          )}

          {assignee && (
            <div className="task-assignee tasks-card-assignee">
              <Avatar name={assignee} />
              <span className="tasks-sr-only">Assignee: </span>
              <span className="task-assignee-name" title={assignee}>{assignee}</span>
            </div>
          )}

          {team !== undefined && (
            <div className="tasks-card-team">
              {TEAM_ICON}
              <span className="tasks-sr-only">Owning team: </span>
              {team ?? <span className="tasks-card-team-none">No owning team</span>}
            </div>
          )}
        </>
      ),
    }
  }

  const adapter: BoardAdapter<T> = {
    columns: COLUMNS,
    statusOf,
    // Any column, for a task this person may move; Won't do asks for its reason first.
    canMove: (task, to) => (!canMoveOnBoard(task, canEdit) ? 'refused' : to === 'wont_do' ? 'dialog' : 'ok'),
    move: (task, to) => onMove(task, to as TaskStatus),
    card,
    onOpen,
  }

  return (
    <WorkBoard
      className="tasks-board-wrap"
      items={rows}
      adapter={adapter}
      savingIds={savingIds}
      errors={errors}
      modalOpen={modalOpen}
      pageSize={BOARD_PAGE_SIZE}
      keepId={createdId}
      noun={['task', 'tasks']}
    />
  )
}
