// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TaskDetailPage: one task, read and changed in place.
 *
 * Reached by opening a row in the list or a card on the board.
 *
 * Layout (the approved mock-up, limited to what the API holds):
 *   1. Top bar: "‹ Task Management / <title>", the "k of N in view" pager, and
 *      the actions: More (admins: delete), Won't do…, Mark completed / Reopen
 *   2. Left: type and due chips, the title, then cards for the description,
 *      the completion notes, the evidence for this task (its item, how it is
 *      collected, and the item's own upload for editors) and the activity
 *   3. Right: a 340px properties panel (status, assignee, owning team, due date,
 *      priority, type, evidence owner, closed date; when and how it was made).
 *      At phone width it comes straight after the title.
 *
 * The activity is the task's comments with its history among them in time
 * order: who created it and each change of status, due date, priority, title
 * and owning team, read from the audit log.
 *
 * The assignee is the person doing the task; the owning team stays its owner
 * and has it when nobody is named.
 *
 * Checklist steps sit in the Description card under the text: editors tick,
 * add, reword and remove them; a viewer sees them. Completing a task with steps
 * unticked asks first ("Complete anyway" or "Cancel"), from the Mark completed
 * button and from the status field; it is never refused. Won't do does not ask.
 *
 * Editing: every field saves on its own, with a PATCH that carries only that
 * field. There is no page-wide "Save": a button that re-sent the status and
 * notes it had just loaded told people their work was saved when nothing had
 * changed. A field says "Saved" when the API accepted it and says why when it
 * did not; nothing fails quietly.
 *
 * Who may change it: editors and admins. A viewer is shown the same facts as
 * text, with no control that would only answer 403. The API enforces the
 * role either way.
 *
 * "Won't do" asks for the reason and keeps it as the completion notes. A closed
 * task can be reopened here: completed work resumes in progress, work that was
 * never going to be done starts over.
 *
 * Keyboard: ArrowLeft → previous, ArrowRight → next, Escape → back to the list.
 * Suppressed while focus is in a field or a dialog is open.
 *
 * Two variants of one component, so the task's logic lives once:
 *   - 'page' (the default): the full page described above, reached with `full=1`.
 *   - 'sheet': the same parts in the kit's DetailSheet, slid in over the list or board.
 *     The sheet's header carries the id, status, pager, ⤢ and ✕, and owns the keys;
 *     the actions sit on its second line. Every field, the checklist and the activity
 *     work exactly as on the page, and `onTaskUpdated` keeps the row behind in step.
 */
import { useState, useEffect, useMemo, useCallback, useRef, type ReactNode } from 'react'
import { toast } from 'react-hot-toast'
import { apiClient } from '../data/apiClient'
import type { ThreadPerson } from './ModernCommentThread'
import ActivityFeed from './kit/ActivityFeed'
import DetailSheet, { type DetailSheetProps } from './kit/DetailSheet'
import RichText from './RichText'
import TaskOwningTeamBadge from './TaskOwningTeamBadge'
import TaskOwningTeamField from './TaskOwningTeamField'
import TaskAssigneeField from './tasks/TaskAssigneeField'
import TaskChecklist from './tasks/TaskChecklist'
import CompleteWithOpenStepsDialog from './tasks/CompleteWithOpenStepsDialog'
import { EvidenceFileUpload } from './evidence/EvidenceFileUpload'
import { priorityClass, taskStatusTone, typeClass } from './tasks/taskClasses'
import Avatar from './kit/Avatar'
import { frequencyLabel } from '../data/frequencyVocabulary'
import { useIsOrgAdmin } from '../hooks/useIsOrgAdmin'
import { useOrgRoleState } from '../hooks/useHasOrgRole'
import { useCanUploadEvidence } from '../hooks/useCanUploadEvidence'
import { useOrgMemberTypes } from '../hooks/useOrgMemberTypes'
import { useTaskTeamOwnership } from '../hooks/useTaskTeamOwnership'
import { useTaskHistory } from '../hooks/useTaskHistory'
import { useTaskChecklist } from '../hooks/useTaskChecklist'
import { taskCreatedBy, taskHistory } from '../data/taskHistory'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { keyEventBelongsToModal, useModalDismiss } from '../hooks/useModalDismiss'
import {
  PRIORITY_LABELS,
  STATUS_LABELS,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_TITLE_MAX,
  TASK_TYPES,
  TASK_TYPE_LABELS,
  dueText,
  formatTaskDate,
  formatTaskMoment,
  getDaysUntilDue,
  isClosedStatus,
  personName,
  reopenedStatus,
  taskErrorMessage,
  uncheckedSteps,
} from '../data/taskModel'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TaskForDetail {
  id: string
  /** The task's number inside its organisation, and how it is shown (TSK-0142). */
  task_number?: number | null
  display_id?: string | null
  evidence_tracking_id: string
  evidence_id: string
  task_type: string
  title: string
  description?: string | null
  priority: string
  due_date: string
  status: string
  assigned_user_id?: string | null
  owning_team_id?: string | null
  completed_date?: string | null
  completion_notes?: string | null
  created_at?: string | null
  frequency?: string | null
  collecting_system?: string | null
  method_of_collection?: string | null
  owner?: string | null
  /** Made by the evidence item's collection schedule rather than by a person. */
  auto_generated?: boolean | null
  /** Its checklist steps, and how many are ticked (the list and the task page read these). */
  checklist_total?: number | null
  checklist_done?: number | null
  assigned_user?: {
    id: string
    email: string
    display_name: string
  } | null
}

export interface TaskDetailPageProps {
  organizationId: string
  taskId: string
  /** The list's evidence tasks, in the order shown: what Previous and Next step through. */
  visibleTasks: TaskForDetail[]
  /**
   * Where this task sits among every row the list shows, measurement rows
   * included, so the pager's "of N" is the list's own count. Without it the
   * pager counts `visibleTasks`.
   */
  listPosition?: { index: number; total: number } | null
  onTaskItemChange: (id: string | null) => void
  onNavigateToEvidence: (evidenceId: string) => void
  /** Fired after a successful delete so the list can drop the row. */
  onTaskDeleted?: (id: string) => void
  /** Fired after a successful change so the list's row agrees with this page. */
  onTaskUpdated?: (task: TaskForDetail) => void
  /** 'page' (default): the full page. 'sheet': the slide-over over the list or board. */
  variant?: 'page' | 'sheet'
  /**
   * Switch between the two: on the sheet it is ⤢ (to the full page), on the page the
   * "Side panel" button (back to the sheet). Absent: neither is offered.
   */
  onToggleFull?: () => void
  /** Sheet only: where focus goes when the sheet closes (the card or row of this task). */
  returnFocusTo?: () => HTMLElement | null
}

/** The fields a PATCH may carry from this page. */
type TaskChanges = Partial<Pick<
  TaskForDetail,
  'title' | 'description' | 'completion_notes' | 'status' | 'priority' | 'task_type' | 'due_date' | 'owning_team_id'
  | 'assigned_user_id'
>>

type FieldKey = keyof TaskChanges
type FieldState = { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string }

/** What the API's answer may tell us that we did not send. */
const ECHOED_FIELDS = [
  'title', 'description', 'completion_notes', 'status', 'priority', 'task_type', 'due_date',
  'owning_team_id', 'completed_date', 'assigned_user_id', 'assigned_user',
] as const

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** True when the keyboard event target should suppress pager shortcuts. */
/** A complete year in this century or the next: not the "0002" a half-typed year passes through. */
const PLAUSIBLE_DUE_DATE = /^(20|21)\d\d-\d\d-\d\d$/
/** How long a changed due date waits for more typing before it is saved. */
const DUE_DATE_PAUSE_MS = 1200

// The page's actions (Mark completed, Won't do, Reopen) sit in its top bar, which is where the
// app's toasts appear. A confirmation raised while the page stays open goes to the bottom right
// instead, so it never covers the action a person is likely to press next.
const BELOW_THE_ACTIONS = { position: 'bottom-right' } as const

function isSuppressed(e: KeyboardEvent): boolean {
  // A key pressed in an open dialog is the dialog's, not the pager's.
  if (keyEventBelongsToModal(e)) return true
  const t = e.target
  if (!t || !(t instanceof Element)) return false
  const tag = (t as HTMLElement).tagName?.toLowerCase()
  if (!tag) return false
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  if ((t as HTMLElement).isContentEditable) return true
  return !!document.querySelector('[role="listbox"]')
}

/** "Saving…", "Saved", or what went wrong: the answer to a change, beside the field that made it. */
function FieldFeedback({ state }: { state: FieldState | undefined }) {
  if (!state) return null
  if (state.kind === 'error') {
    return <p className="task-detail-field-error" role="alert">{state.message}</p>
  }
  return (
    <span className={`task-detail-field-state task-detail-field-state--${state.kind}`} role="status">
      {state.kind === 'saving' ? 'Saving…' : 'Saved'}
    </span>
  )
}

/** One line of the details panel. */
function DetailRow({ label, htmlFor, state, children }: {
  label: string
  htmlFor?: string
  state?: FieldState
  children: ReactNode
}) {
  return (
    <div className="task-detail-prop">
      <div className="task-detail-prop-head">
        {htmlFor
          ? <label className="task-detail-prop-label" htmlFor={htmlFor}>{label}</label>
          : <span className="task-detail-prop-label">{label}</span>}
        {state && state.kind !== 'error' && <FieldFeedback state={state} />}
      </div>
      <div className="task-detail-prop-value">{children}</div>
      {state?.kind === 'error' && <FieldFeedback state={state} />}
    </div>
  )
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function TaskDetailPage({
  organizationId,
  taskId,
  visibleTasks,
  listPosition = null,
  onTaskItemChange,
  onNavigateToEvidence,
  onTaskDeleted,
  onTaskUpdated,
  variant = 'page',
  onToggleFull,
  returnFocusTo,
}: TaskDetailPageProps) {
  const inSheet = variant === 'sheet'
  const [task, setTask] = useState<TaskForDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Editors and admins change tasks; the API refuses anyone below. `resolved`
  // keeps the view-only line from flashing at an editor while the role loads.
  const { allowed: canEdit, resolved: roleResolved } = useOrgRoleState(organizationId, 'editor')
  // Delete is an admin correction, not an edit: the API refuses anyone below
  // admin, and the button is hidden below admin so it never 403s on click.
  const isAdmin = useIsOrgAdmin(organizationId)
  // Adding a file is wider than editing the task: a viewer may, on their own evidence item.
  const { allowed: canUpload } = useCanUploadEvidence(organizationId, task?.evidence_id)

  const [fieldState, setFieldState] = useState<Partial<Record<FieldKey, FieldState>>>({})
  // A headline action (complete, won't do, reopen) in flight, and what it said if it failed.
  const [acting, setActing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  // Text fields are edited as a draft and saved or abandoned as a whole.
  const [editing, setEditing] = useState<'title' | 'description' | 'completion_notes' | null>(null)
  const [draft, setDraft] = useState('')

  const [wontDoOpen, setWontDoOpen] = useState(false)
  const [wontDoReason, setWontDoReason] = useState('')
  const [wontDoError, setWontDoError] = useState<string | null>(null)

  // "Complete anyway?" before a task with steps unticked is completed.
  const [confirmingComplete, setConfirmingComplete] = useState(false)

  // The "More actions" menu in the top bar (admins: delete).
  const [moreOpen, setMoreOpen] = useState(false)
  const moreWrapRef = useRef<HTMLDivElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!moreOpen) return
    moreWrapRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const onPointerDown = (e: PointerEvent) => {
      if (!moreWrapRef.current?.contains(e.target as Node)) setMoreOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [moreOpen])

  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // Closing the delete dialog, however it closes, hands focus back to the menu button it came from.
  const closeDelete = () => {
    moreButtonRef.current?.focus()
    setConfirmingDelete(false)
  }
  const deleteDialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(deleteDialogRef, confirmingDelete)
  useModalDismiss(confirmingDelete && !deleting, closeDelete)
  useModalDismiss(wontDoOpen && !acting, () => setWontDoOpen(false))

  // ── Pager ─────────────────────────────────────────────────────────────────

  const currentIndex = useMemo(
    () => visibleTasks.findIndex(t => t.id === taskId),
    [visibleTasks, taskId]
  )
  // The count is the list's: every row it shows. Previous and Next step through
  // the rows that have a page of their own, which a measurement row does not.
  const position = listPosition ?? { index: currentIndex, total: visibleTasks.length }
  const pagerText = position.index >= 0
    ? `${position.index + 1} of ${position.total} in view`
    : `— of ${position.total} in view`

  const prevDisabled = currentIndex <= 0
  const nextDisabled = currentIndex < 0 || currentIndex >= visibleTasks.length - 1

  const handleBack = useCallback(() => onTaskItemChange(null), [onTaskItemChange])

  const handlePrev = useCallback(() => {
    if (currentIndex > 0) {
      onTaskItemChange(visibleTasks[currentIndex - 1].id)
    }
  }, [currentIndex, visibleTasks, onTaskItemChange])

  const handleNext = useCallback(() => {
    if (currentIndex >= 0 && currentIndex < visibleTasks.length - 1) {
      onTaskItemChange(visibleTasks[currentIndex + 1].id)
    }
  }, [currentIndex, visibleTasks, onTaskItemChange])

  // ── Keyboard shortcuts ────────────────────────────────────────────────────

  useEffect(() => {
    // In the sheet the keys are DetailSheet's: it steps, closes and stands down for fields itself.
    if (inSheet) return
    const handler = (e: KeyboardEvent) => {
      if (isSuppressed(e)) return
      if (e.key === 'ArrowRight') handleNext()
      else if (e.key === 'ArrowLeft') handlePrev()
      else if (e.key === 'Escape') handleBack()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [handleNext, handlePrev, handleBack, inSheet])

  // ── Data loading ──────────────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setFieldState({})
    setActionError(null)
    setEditing(null)
    setWontDoOpen(false)
    setConfirmingComplete(false)
    setMoreOpen(false)

    const load = async () => {
      try {
        const data = await apiClient.get(`/evidence-tasks/${taskId}`)
        if (cancelled) return
        setTask(data as TaskForDetail)
      } catch (err) {
        if (!cancelled) setError(taskErrorMessage(err, 'The task could not be loaded.'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => { cancelled = true }
  }, [taskId])

  // ── Owning team: the same answer the list gives ───────────────────────────

  const ownable = useMemo(() => (task ? [task] : []), [task])
  const { ownershipFor, resolved: ownershipResolved } = useTaskTeamOwnership(organizationId, ownable)
  const { memberTypeOf } = useOrgMemberTypes(organizationId)

  // ── History: the audit log's rows about this task, as activity lines ──────

  const { entries: historyEntries, teamNameOf, failed: historyFailed, refresh: refreshHistory } =
    useTaskHistory(organizationId, taskId)
  const [people, setPeople] = useState<ThreadPerson[]>([])
  const history = useMemo(() => {
    if (!task) return []
    const nameById = new Map(people.map(person => [String(person.id), person.display_name || person.email]))
    // The assignee is named by the task itself, so their line reads even before the people arrive.
    if (task.assigned_user?.id && !nameById.has(String(task.assigned_user.id))) {
      nameById.set(String(task.assigned_user.id), personName(task.assigned_user))
    }
    return taskHistory(historyEntries, task, { user: id => nameById.get(String(id)), team: teamNameOf })
  }, [task, historyEntries, people, teamNameOf])
  const createdBy = taskCreatedBy(history)

  // ── Checklist steps ───────────────────────────────────────────────────────

  const checklist = useTaskChecklist(taskId)
  const checklistKnown = checklist.loaded && !checklist.loadFailed
  // The steps as read here are the truth; the task's counts (and the list's row,
  // through onTaskUpdated) follow them after every tick, add and remove.
  useEffect(() => {
    if (!task || task.id !== taskId || !checklistKnown) return
    const total = checklist.items.length
    const done = checklist.items.filter(item => item.done).length
    // Absent counts mean none: a task with no steps is not "changed" by reading them.
    if ((task.checklist_total ?? 0) === total && (task.checklist_done ?? 0) === done) return
    const next: TaskForDetail = { ...task, checklist_total: total, checklist_done: done }
    setTask(next)
    onTaskUpdated?.(next)
  }, [task, taskId, checklistKnown, checklist.items, onTaskUpdated])

  // ── Saving ────────────────────────────────────────────────────────────────

  // "Saved" is an acknowledgement, not a fixture: it clears itself.
  const savedTimers = useRef<Partial<Record<FieldKey, number>>>({})
  const [dueDraft, setDueDraft] = useState<string | null>(null)
  const dueTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    Object.values(savedTimers.current).forEach(timer => window.clearTimeout(timer))
  }, [])

  /**
   * Send one change and fold the answer into the page. Resolves to the error
   * message when the API refused, so each caller can say it where it belongs.
   * A write's response carries the task but not its evidence item's fields, so
   * it is merged over what is already here rather than replacing it.
   */
  const patchTask = useCallback(async (changes: TaskChanges, fallback: string): Promise<string | null> => {
    if (!task) return fallback
    try {
      const saved = await apiClient.patch(`/evidence-tasks/${task.id}`, changes)
      const echoed: Partial<TaskForDetail> = {}
      if (saved && typeof saved === 'object') {
        for (const key of ECHOED_FIELDS) {
          const value = (saved as Record<string, unknown>)[key]
          if (value !== undefined) (echoed as Record<string, unknown>)[key] = value
        }
      }
      const next: TaskForDetail = { ...task, ...changes, ...echoed }
      setTask(next)
      onTaskUpdated?.(next)
      // The change just saved is a new line in the activity.
      refreshHistory()
      return null
    } catch (err) {
      console.error('Failed to update task:', err)
      return taskErrorMessage(err, fallback)
    }
  }, [task, onTaskUpdated, refreshHistory])

  /** Save one field and answer beside it. Resolves true when the API accepted it. */
  const saveField = useCallback(async (key: FieldKey, changes: TaskChanges, fallback: string): Promise<boolean> => {
    window.clearTimeout(savedTimers.current[key])
    setFieldState(prev => ({ ...prev, [key]: { kind: 'saving' } }))
    const message = await patchTask(changes, fallback)
    if (message) {
      setFieldState(prev => ({ ...prev, [key]: { kind: 'error', message } }))
      return false
    }
    setFieldState(prev => ({ ...prev, [key]: { kind: 'saved' } }))
    savedTimers.current[key] = window.setTimeout(() => {
      setFieldState(prev => {
        if (prev[key]?.kind !== 'saved') return prev
        const { [key]: _done, ...rest } = prev
        return rest
      })
    }, 2500)
    return true
  }, [patchTask])

  /*
   * The due date is held as a draft while it is being entered. A typed date is a
   * valid date after every keystroke ("2" is the year 0002), so saving on each
   * change would send half-typed dates. It is saved when the person leaves the
   * field or presses Enter, and after a short pause for a date picked from the
   * calendar, which leaves the focus where it was.
   */
  const commitDue = useCallback((value: string) => {
    window.clearTimeout(dueTimer.current)
    setDueDraft(null)
    // A task always has a due date; an emptied field is not a change.
    if (!task || !value || value === (task.due_date || '').slice(0, 10)) return
    void saveField('due_date', { due_date: value }, 'The due date could not be changed.')
  }, [task, saveField])

  const changeDueDraft = useCallback((value: string) => {
    window.clearTimeout(dueTimer.current)
    setDueDraft(value)
    if (PLAUSIBLE_DUE_DATE.test(value)) {
      dueTimer.current = window.setTimeout(() => commitDue(value), DUE_DATE_PAUSE_MS)
    }
  }, [commitDue])

  // A draft belongs to the task it was typed on; it does not follow the pager to the next one.
  useEffect(() => {
    setDueDraft(null)
    return () => window.clearTimeout(dueTimer.current)
  }, [taskId])

  /** Complete, reopen or move between the open statuses: the header's actions and the status field. */
  const changeStatus = useCallback(async (status: string, done: string) => {
    if (!task || acting) return
    setActing(true)
    setActionError(null)
    const message = await patchTask({ status }, 'The status could not be changed.')
    setActing(false)
    if (message) {
      setActionError(message)
      return
    }
    toast.success(done, BELOW_THE_ACTIONS)
  }, [task, acting, patchTask])

  const openWontDo = () => {
    // Notes already on the task are offered back, so giving a reason does not wipe them unseen.
    setWontDoReason(task?.completion_notes ?? '')
    setWontDoError(null)
    setWontDoOpen(true)
  }

  // Won't do: closed without being actioned. A resolution, not a completion:
  // it does not touch the evidence item's collection date the way /complete
  // does, so it goes through the plain PATCH. The reason is the record of why.
  const confirmWontDo = async () => {
    if (!task || acting) return
    const reason = wontDoReason.trim()
    if (!reason) {
      setWontDoError("Say why this task won't be done.")
      return
    }
    setActing(true)
    setWontDoError(null)
    const message = await patchTask(
      { status: 'wont_do', completion_notes: reason },
      "The task could not be marked won't do.",
    )
    setActing(false)
    if (message) {
      setWontDoError(message)
      return
    }
    setWontDoOpen(false)
    toast.success("Task marked won't do", BELOW_THE_ACTIONS)
  }

  /** Mark completed, asking first when a step is unticked. */
  const requestComplete = () => {
    if (!task) return
    const open = checklistKnown
      ? checklist.items.filter(item => !item.done).length
      : uncheckedSteps(task)
    if (open > 0) setConfirmingComplete(true)
    else void changeStatus('completed', 'Task marked completed')
  }

  const confirmComplete = async () => {
    await changeStatus('completed', 'Task marked completed')
    setConfirmingComplete(false)
  }

  const onStatusSelected = (status: string) => {
    if (!task || status === task.status) return
    if (status === 'wont_do') openWontDo()
    else if (status === 'completed') requestComplete()
    else if (isClosedStatus(task.status)) void changeStatus(status, 'Task reopened')
    else void changeStatus(status, `Task marked ${(STATUS_LABELS[status] ?? status).toLowerCase()}`)
  }

  const startEditing = (field: 'title' | 'description' | 'completion_notes') => {
    if (!task) return
    setDraft(task[field] ?? '')
    setEditing(field)
    setFieldState(prev => {
      const { [field]: _old, ...rest } = prev
      return rest
    })
  }

  const saveDraft = async () => {
    if (!task || !editing) return
    const field = editing
    const value = field === 'title' ? draft.trim() : draft
    if (field === 'title' && !value) {
      setFieldState(prev => ({ ...prev, title: { kind: 'error', message: 'A task needs a title.' } }))
      return
    }
    if (field === 'completion_notes' && task.status === 'wont_do' && !value.trim()) {
      setFieldState(prev => ({
        ...prev,
        completion_notes: { kind: 'error', message: "A task that won't be done keeps its reason. Reopen it to remove the reason." },
      }))
      return
    }
    if (value === (task[field] ?? '')) {
      setEditing(null)
      return
    }
    const fallback = field === 'title'
      ? 'The title could not be saved.'
      : field === 'description'
        ? 'The description could not be saved.'
        : 'The notes could not be saved.'
    // The draft stays open on a refusal, so what was typed is not lost.
    if (await saveField(field, { [field]: value }, fallback)) setEditing(null)
  }

  const cancelDraft = () => {
    if (editing) {
      const field = editing
      setFieldState(prev => {
        const { [field]: _old, ...rest } = prev
        return rest
      })
    }
    setEditing(null)
  }

  const handleDelete = async () => {
    if (!task) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await apiClient.delete(`/evidence-tasks/${task.id}`)
      setConfirmingDelete(false)
      toast.success('Task deleted')
      onTaskDeleted?.(task.id)
      onTaskItemChange(null)
    } catch (err) {
      setDeleteError(taskErrorMessage(err, 'The task could not be deleted.'))
    } finally {
      setDeleting(false)
    }
  }

  // ── Render states ─────────────────────────────────────────────────────────

  /** The sheet around whatever state the task is in. One element throughout, so it is never remounted. */
  const sheetFrame = (parts: Partial<DetailSheetProps>) => (
    <DetailSheet
      label="Task"
      onClose={handleBack}
      position={position}
      onPrev={prevDisabled ? undefined : handlePrev}
      onNext={nextDisabled ? undefined : handleNext}
      onExpand={onToggleFull}
      className="task-detail-page task-detail-page--sheet"
      returnFocusTo={returnFocusTo}
      {...parts}
    />
  )

  if (loading) {
    const placeholder = <div className="task-detail-page-loading">Loading task…</div>
    if (inSheet) return sheetFrame({ placeholder })
    return (
      <div className="task-detail-page">
        {placeholder}
      </div>
    )
  }

  if (error || !task) {
    if (inSheet) {
      return sheetFrame({
        placeholder: <p className="task-detail-page-error" role="alert">{error || 'Task not found'}</p>,
      })
    }
    return (
      <div className="task-detail-page">
        <div className="task-detail-breadcrumb-strip">
          <button
            onClick={handleBack}
            className="task-detail-breadcrumb-back"
            type="button"
            aria-label="Task Management"
          >
            ‹ Task Management
          </button>
        </div>
        <p className="task-detail-page-error" role="alert">{error || 'Task not found'}</p>
      </div>
    )
  }

  const closed = isClosedStatus(task.status)
  const due = dueText(getDaysUntilDue(task.due_date), closed)
  const title = task.title || 'Untitled Task'
  const ownership = ownershipFor(task)
  const busy = acting || deleting
  const savingText = editing ? fieldState[editing]?.kind === 'saving' : false
  const notesLabel = task.status === 'wont_do' ? "Reason it won't be done" : 'Completion notes'
  const showNotes = Boolean(task.completion_notes) || canEdit

  /** Save and Cancel under a draft, with the keys that go with them. */
  const draftActions = (
    <div className="task-detail-draft-actions">
      <button type="button" className="btn-primary task-detail-draft-save" onClick={() => void saveDraft()} disabled={savingText}>
        {savingText ? 'Saving…' : 'Save'}
      </button>
      <button type="button" className="btn-secondary" onClick={cancelDraft} disabled={savingText}>
        Cancel
      </button>
    </div>
  )

  const editButton = (field: 'title' | 'description' | 'completion_notes', label: string) => (
    <button
      type="button"
      className="task-detail-edit-btn"
      onClick={() => startEditing(field)}
      aria-label={label}
      disabled={busy}
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M8.2 1.8l2 2-6 6-2.6.6.6-2.6 6-6z" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
      </svg>
      Edit
    </button>
  )

  const statusLabel = STATUS_LABELS[task.status] || task.status
  const priorityLabel = PRIORITY_LABELS[task.priority] || task.priority
  const typeLabel = TASK_TYPE_LABELS[task.task_type] || task.task_type
  const assigneeName = personName(task.assigned_user)
  const closedOn = closed && task.completed_date ? formatTaskDate(task.completed_date) : null

  const chooseDelete = () => {
    setMoreOpen(false)
    setDeleteError(null)
    setConfirmingDelete(true)
  }

  // ── The parts, shared by the page and the sheet ──────────────────────────

  const ctas = (canEdit || isAdmin) && (
    <div className="task-detail-page-ctas">
      {isAdmin && (
        <div className="task-detail-more" ref={moreWrapRef}>
          <button
            ref={moreButtonRef}
            type="button"
            className="task-detail-more-btn"
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(open => !open)}
            disabled={busy}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="3.5" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="12.5" cy="8" r="1.4" />
            </svg>
          </button>
          {moreOpen && (
            <div
              className="task-detail-more-menu"
              role="menu"
              aria-label="More actions"
              onKeyDown={e => {
                // Keys pressed in the menu are the menu's: not the pager's arrows or the page's Escape.
                e.stopPropagation()
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMoreOpen(false)
                  moreButtonRef.current?.focus()
                } else if (e.key === 'Tab') {
                  setMoreOpen(false)
                }
              }}
            >
              <button type="button" role="menuitem" className="task-detail-more-item task-detail-more-item--danger" onClick={chooseDelete}>
                Delete task…
              </button>
            </div>
          )}
        </div>
      )}
      {canEdit && !closed && (
        <>
          <button
            onClick={openWontDo}
            disabled={busy}
            className="task-detail-wont-do-btn"
            type="button"
            aria-label="Mark won't do"
            title="Close this task without doing it. You will be asked why."
          >
            Won&rsquo;t do&hellip;
          </button>
          <button
            onClick={requestComplete}
            disabled={busy}
            className="task-detail-complete-btn"
            type="button"
          >
            Mark completed
          </button>
        </>
      )}
      {canEdit && closed && (
        <button
          onClick={() => void changeStatus(reopenedStatus(task.status), 'Task reopened')}
          disabled={busy}
          className="task-detail-reopen-btn"
          type="button"
          title={task.status === 'completed' ? 'Put this task back in progress' : 'Put this task back to not started'}
        >
          Reopen
        </button>
      )}
    </div>
  )

  const lead = (
    <div className="task-detail-page-header">
      <div className="task-detail-page-chips-row">
        {/* On a phone the top bar has no room for the id beside the pager, so it leads this row instead */}
        {task.display_id && <span className="task-detail-header-id">{task.display_id}</span>}
        <span className={`task-detail-page-chip ${typeClass(task.task_type)}`}>{typeLabel}</span>
        {due.text && (
          <span className={`task-detail-page-chip task-detail-due-chip task-detail-due-chip--${due.tone}`}>
            {due.text}
          </span>
        )}
        {closed && (
          <span className={`task-detail-page-chip task-detail-status-chip task-detail-status-chip--${task.status}`}>
            {statusLabel}
          </span>
        )}
      </div>

      {editing === 'title' ? (
        <div className="task-detail-title-edit">
          <input
            id="task-detail-title-input"
            className="task-detail-title-input"
            type="text"
            value={draft}
            maxLength={TASK_TITLE_MAX}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); void saveDraft() }
              if (e.key === 'Escape') { e.stopPropagation(); cancelDraft() }
            }}
            aria-label="Task title"
            aria-describedby="task-detail-title-count"
            autoFocus
            disabled={savingText}
          />
          <div className="task-detail-title-edit-foot">
            {draftActions}
            <span
              id="task-detail-title-count"
              className={`task-detail-count${draft.length >= TASK_TITLE_MAX ? ' task-detail-count--full' : ''}`}
            >
              {draft.length} / {TASK_TITLE_MAX}
            </span>
          </div>
          {fieldState.title?.kind === 'error' && <FieldFeedback state={fieldState.title} />}
        </div>
      ) : (
        <div className="task-detail-title-row">
          <h1 className="task-detail-page-title" id="task-detail-title">{title}</h1>
          {canEdit && editButton('title', 'Edit title')}
          {fieldState.title?.kind === 'saved' && <FieldFeedback state={fieldState.title} />}
        </div>
      )}

      {actionError && (
        <div className="task-detail-action-error" role="alert">{actionError}</div>
      )}

      {!canEdit && roleResolved && (
        <p className="task-detail-readonly-note">
          You have view-only access to tasks in this organisation.
        </p>
      )}
    </div>
  )

  const properties = (
    <aside className="task-detail-props" aria-labelledby="task-detail-props-title">
      <h2 className="task-detail-props-title" id="task-detail-props-title">Task properties</h2>
      <DetailRow label="Status" htmlFor={canEdit ? 'task-detail-status' : undefined}>
        {canEdit ? (
          <select
            id="task-detail-status"
            className={`task-detail-select task-detail-select--status task-detail-select--${task.status}`}
            value={task.status}
            onChange={e => onStatusSelected(e.target.value)}
            disabled={busy}
          >
            {TASK_STATUSES.map(status => (
              <option key={status} value={status}>{STATUS_LABELS[status]}</option>
            ))}
          </select>
        ) : (
          <span className={`task-detail-status-text task-detail-status-text--${task.status}`}>{statusLabel}</span>
        )}
      </DetailRow>

      {/* Who is doing it. The team below stays the owner, and has the task when nobody is named. */}
      <DetailRow label="Assignee" htmlFor={canEdit ? 'task-detail-assignee' : undefined} state={fieldState.assigned_user_id}>
        {canEdit ? (
          <TaskAssigneeField
            id="task-detail-assignee"
            organizationId={organizationId}
            value={task.assigned_user_id ?? null}
            stored={task.assigned_user}
            onChange={userId => void saveField('assigned_user_id', { assigned_user_id: userId }, 'The assignee could not be changed.')}
            disabled={busy || fieldState.assigned_user_id?.kind === 'saving'}
          />
        ) : assigneeName ? (
          <span className="task-assignee">
            <Avatar name={assigneeName} />
            <span className="task-assignee-name">{assigneeName}</span>
          </span>
        ) : (
          <span className="task-detail-prop-none">Unassigned</span>
        )}
        {!task.assigned_user_id && (
          <span className="task-assignee-note">With the owning team until someone is named.</span>
        )}
      </DetailRow>

      <div className="task-detail-prop task-detail-prop--team">
        {canEdit ? (
          <>
            <TaskOwningTeamField
              organizationId={organizationId}
              evidenceTrackingId={task.evidence_tracking_id}
              value={task.owning_team_id ?? null}
              onChange={teamId => void saveField('owning_team_id', { owning_team_id: teamId }, 'The owning team could not be changed.')}
              disabled={busy || fieldState.owning_team_id?.kind === 'saving'}
              idPrefix="task-detail"
            />
            <FieldFeedback state={fieldState.owning_team_id} />
          </>
        ) : (
          <>
            <div className="task-detail-prop-head">
              <span className="task-detail-prop-label">Owning team</span>
            </div>
            <div className="task-detail-prop-value">
              {/* The same resolution the list uses, so the two cannot name different owners. */}
              <TaskOwningTeamBadge
                ownership={ownership}
                memberType={memberTypeOf(ownership.team?.person_user_id)}
                resolved={ownershipResolved}
              />
            </div>
          </>
        )}
      </div>

      <DetailRow label="Due date" htmlFor={canEdit ? 'task-detail-due' : undefined} state={fieldState.due_date}>
        {canEdit ? (
          <input
            id="task-detail-due"
            className={`task-detail-input task-detail-input--due task-detail-input--${due.tone}`}
            type="date"
            value={dueDraft ?? (task.due_date || '').slice(0, 10)}
            onChange={e => changeDueDraft(e.target.value)}
            onBlur={() => { if (dueDraft !== null) commitDue(dueDraft) }}
            onKeyDown={e => { if (e.key === 'Enter' && dueDraft !== null) { e.preventDefault(); commitDue(dueDraft) } }}
            required
            disabled={busy}
          />
        ) : (
          <span className={`task-detail-due-text task-detail-due-text--${due.tone}`}>{formatTaskDate(task.due_date)}</span>
        )}
        {due.text && (
          <span className={`task-detail-due-note task-detail-due-note--${due.tone}`}>{due.text}</span>
        )}
      </DetailRow>

      <DetailRow label="Priority" htmlFor={canEdit ? 'task-detail-priority' : undefined} state={fieldState.priority}>
        {canEdit ? (
          <select
            id="task-detail-priority"
            className={`task-detail-select task-detail-select--priority ${priorityClass(task.priority)}`}
            value={task.priority}
            onChange={e => void saveField('priority', { priority: e.target.value }, 'The priority could not be changed.')}
            disabled={busy || fieldState.priority?.kind === 'saving'}
          >
            {TASK_PRIORITIES.map(priority => (
              <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>
            ))}
          </select>
        ) : (
          <span className={priorityClass(task.priority)}>{priorityLabel}</span>
        )}
      </DetailRow>

      <DetailRow label="Type" htmlFor={canEdit ? 'task-detail-type' : undefined} state={fieldState.task_type}>
        {canEdit ? (
          <select
            id="task-detail-type"
            className="task-detail-select"
            value={task.task_type}
            onChange={e => void saveField('task_type', { task_type: e.target.value }, 'The type could not be changed.')}
            disabled={busy || fieldState.task_type?.kind === 'saving'}
          >
            {TASK_TYPES.map(type => (
              <option key={type} value={type}>{TASK_TYPE_LABELS[type]}</option>
            ))}
          </select>
        ) : (
          <span>{typeLabel}</span>
        )}
      </DetailRow>

      {/* The evidence item's accountable person: who the work is for, not who the task is assigned to. */}
      <DetailRow label="Evidence owner">
        {task.owner
          ? <span>{task.owner}</span>
          : <span className="task-detail-prop-none">No owner set on {task.evidence_id || 'the evidence item'}</span>}
      </DetailRow>

      {closedOn && (
        <DetailRow label={task.status === 'wont_do' ? 'Closed' : 'Completed'}>
          <span>{closedOn}</span>
        </DetailRow>
      )}

      <div className="task-detail-props-foot">
        {task.created_at && (
          <p className="task-detail-props-note">
            Created {formatTaskMoment(task.created_at)}
            {createdBy ? ` by ${createdBy}` : ''}
            {task.auto_generated ? ` from the collection schedule of ${task.evidence_id || 'its evidence item'}` : ''}.
          </p>
        )}
      </div>
    </aside>
  )

  const main = (
    <div className="task-detail-main">

      {(task.description || canEdit || checklist.items.length > 0) && (
        <section className="task-detail-section" aria-labelledby="task-detail-description-label">
          <div className="task-detail-section-head">
            <h2 className="task-detail-page-card-label" id="task-detail-description-label">Description</h2>
            {canEdit && editing !== 'description' && editButton('description', 'Edit description')}
            {fieldState.description?.kind === 'saved' && <FieldFeedback state={fieldState.description} />}
          </div>
          {editing === 'description' ? (
            <>
              <textarea
                className="task-detail-textarea"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); cancelDraft() } }}
                aria-label="Description"
                rows={6}
                autoFocus
                disabled={savingText}
              />
              {draftActions}
              {fieldState.description?.kind === 'error' && <FieldFeedback state={fieldState.description} />}
            </>
          ) : task.description ? (
            <RichText text={task.description} className="task-detail-description-text" />
          ) : (
            <p className="task-detail-empty">No description yet.</p>
          )}
          <TaskChecklist taskId={task.id} checklist={checklist} canEdit={canEdit} />
        </section>
      )}

      {showNotes && (
        <section className="task-detail-section" aria-labelledby="task-detail-notes-label">
          <div className="task-detail-section-head">
            <h2 className="task-detail-page-card-label" id="task-detail-notes-label">{notesLabel}</h2>
            {canEdit && editing !== 'completion_notes' && editButton('completion_notes', `Edit ${notesLabel.toLowerCase()}`)}
            {fieldState.completion_notes?.kind === 'saved' && <FieldFeedback state={fieldState.completion_notes} />}
          </div>
          {editing === 'completion_notes' ? (
            <>
              <textarea
                className="task-detail-textarea"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); cancelDraft() } }}
                aria-label={notesLabel}
                rows={4}
                autoFocus
                disabled={savingText}
              />
              {draftActions}
              {fieldState.completion_notes?.kind === 'error' && <FieldFeedback state={fieldState.completion_notes} />}
            </>
          ) : task.completion_notes ? (
            <p className="task-detail-notes-text">{task.completion_notes}</p>
          ) : (
            <p className="task-detail-empty">None yet.</p>
          )}
        </section>
      )}

      <section className="task-detail-section task-detail-evidence-section" aria-labelledby="task-detail-evidence-label">
        <div className="task-detail-section-head">
          <h2 className="task-detail-page-card-label" id="task-detail-evidence-label">Evidence for this task</h2>
          {task.evidence_id && <span className="task-detail-linked-chip">{task.evidence_id}</span>}
          {task.evidence_id && (
            <button
              onClick={() => onNavigateToEvidence(task.evidence_id)}
              className="task-detail-view-evidence-btn"
              type="button"
            >
              Open evidence item
            </button>
          )}
        </div>
        {(task.frequency || task.method_of_collection || task.collecting_system) && (
          <p className="task-detail-evidence-meta">
            {[
              task.frequency ? `Collected ${frequencyLabel(task.frequency).toLowerCase()}` : '',
              task.method_of_collection ?? '',
              task.collecting_system ?? '',
            ].filter(Boolean).join(' · ')}
          </p>
        )}
        {/* The evidence item's own upload, unchanged: the same file types, size limit,
            preparer statements and storage checks as on the evidence page, and offered to the
            same people: an editor, or a viewer whose own evidence item it is. */}
        {canUpload && task.evidence_id && (
          <div className="task-detail-upload">
            <EvidenceFileUpload
              orgId={organizationId}
              evidenceId={task.evidence_id}
              onUploadComplete={() => { toast.success(`File added to ${task.evidence_id}`, BELOW_THE_ACTIONS) }}
            />
          </div>
        )}
      </section>

      <ActivityFeed
        className="task-detail-section task-detail-activity-section"
        headingId="task-detail-activity-label"
        organizationId={organizationId}
        entity="task"
        entityId={task.id}
        events={history}
        historyFailed={historyFailed}
        onPeopleLoaded={setPeople}
      />
    </div>
  )

  const dialogs = (
    <>
      {wontDoOpen && (
        <div className="modal-overlay" onClick={acting ? undefined : () => setWontDoOpen(false)}>
          <div
            className="modal-content"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="task-wont-do-title"
          >
            <div className="modal-header">
              <h2 id="task-wont-do-title">Mark as won&rsquo;t do</h2>
              <button className="modal-close" onClick={() => setWontDoOpen(false)} aria-label="Close" disabled={acting}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
            <div className="modal-body">
              <p className="modal-description">
                This closes <strong>{title}</strong> without the work being done. It stops counting as
                open or overdue, and it can be reopened later.
              </p>
              <label className="task-detail-prop-label" htmlFor="task-wont-do-reason">
                Reason (required)
              </label>
              <textarea
                id="task-wont-do-reason"
                className="task-detail-textarea"
                value={wontDoReason}
                onChange={e => { setWontDoReason(e.target.value); setWontDoError(null) }}
                placeholder="Why is this not being done? Kept with the task as its completion notes."
                rows={4}
                autoFocus
                disabled={acting}
                aria-invalid={wontDoError ? true : undefined}
                aria-describedby={wontDoError ? 'task-wont-do-error' : undefined}
              />
              {wontDoError && (
                <p className="task-detail-field-error" role="alert" id="task-wont-do-error">{wontDoError}</p>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setWontDoOpen(false)} disabled={acting} type="button">
                Cancel
              </button>
              <button className="btn-primary" onClick={() => void confirmWontDo()} disabled={acting} type="button">
                {acting ? 'Saving…' : "Mark won't do"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmingComplete && (
        <CompleteWithOpenStepsDialog
          subject={title}
          count={checklistKnown ? checklist.items.filter(item => !item.done).length : uncheckedSteps(task)}
          busy={acting}
          onConfirm={() => void confirmComplete()}
          onCancel={() => setConfirmingComplete(false)}
        />
      )}

      {confirmingDelete && (
        <div className="modal-overlay" onClick={deleting ? undefined : closeDelete}>
          <div
            ref={deleteDialogRef}
            tabIndex={-1}
            className="modal-content"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="task-delete-title"
          >
            <div className="modal-header">
              <h2 id="task-delete-title">Delete task</h2>
              <button className="modal-close" onClick={closeDelete} aria-label="Close" disabled={deleting}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
            <div className="modal-body">
              <p className="modal-description">
                Permanently delete <strong>{task.title || 'this task'}</strong> and its comments?
                This cannot be undone. To keep the history, mark it completed or won&rsquo;t do instead.
              </p>
              {deleteError && (
                <div className="error-banner" role="alert">
                  <span>{deleteError}</span>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={closeDelete} disabled={deleting} autoFocus>
                Cancel
              </button>
              <button className="btn btn-danger" onClick={handleDelete} disabled={deleting}>
                {deleting ? 'Deleting…' : 'Delete task'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )

  if (inSheet) {
    return sheetFrame({
      titleId: 'task-detail-title',
      recordId: task.display_id || undefined,
      status: { tone: taskStatusTone(task.status), label: statusLabel },
      actions: ctas,
      lead,
      main,
      aside: properties,
      children: dialogs,
    })
  }

  return (
    <div className="task-detail-page">

      {/* ── Top bar: back, pager, actions ──────────────────────────────── */}
      <div className="task-detail-breadcrumb-strip">
        <button
          onClick={handleBack}
          className="task-detail-breadcrumb-back"
          type="button"
          aria-label="Task Management"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M9 2L4 7l5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
          Task Management
        </button>
        <span className="task-detail-breadcrumb-sep" aria-hidden="true">/</span>
        {/* The task's short id. One made before ids were kept shows its name here, never its database id. */}
        {task.display_id
          ? <span className="task-detail-breadcrumb-id">{task.display_id}</span>
          : <span className="task-detail-breadcrumb-current" aria-hidden="true">{title}</span>}

        <div className="task-detail-topbar-end">
          {onToggleFull && (
            <button
              type="button"
              className="task-detail-side-panel-btn"
              onClick={onToggleFull}
              title="Show this task in the side panel over the list"
            >
              Side panel
            </button>
          )}
          <div className="task-detail-pager">
            <span className="task-detail-pager-count">{pagerText}</span>
            <div className="task-detail-pager-buttons">
              <button
                onClick={handlePrev}
                disabled={prevDisabled}
                aria-label="previous"
                className="task-detail-pager-btn"
                type="button"
              >
                <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path d="M9 2L4 7l5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
              <button
                onClick={handleNext}
                disabled={nextDisabled}
                aria-label="next"
                className="task-detail-pager-btn"
                type="button"
              >
                <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                  <path d="M5 2l5 5-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              </button>
            </div>
          </div>
          {ctas}
        </div>
      </div>

      {/* ── Page body: the task on the left, its properties on the right ── */}
      <div className="task-detail-page-body">
        {lead}
        {properties}
        {main}
      </div>

      {dialogs}
    </div>
  )
}
