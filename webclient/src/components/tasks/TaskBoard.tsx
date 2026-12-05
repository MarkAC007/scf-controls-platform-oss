// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The task board: a column per status, Won't do folded into a rail until it is asked for.
 *
 * A card moves two ways, and both end in the same call the list's status pill makes (one PATCH,
 * shown at once, put back if the API refuses):
 *   - its "Move" button opens a menu of the columns. That is the way for a keyboard, a screen
 *     reader and a phone, and it is a plain button and menu, so it needs no instructions;
 *   - it can be dragged. With a mouse the whole card drags; on a touch screen only its handle
 *     does, so a finger on a card still scrolls the page.
 *
 * Completing a card whose task has checklist steps unticked asks first, as Won't do asks for its
 * reason: `onMove` resolves false, the card stays where it was, and the page's dialog decides.
 *
 * Who may move what is the page's rule (`canMoveOnBoard`): a viewer gets no handle and no drag,
 * and a measurement task never moves (it has no evidence-task status; it is done by logging a
 * value, and keeps its "Log value" here as in the list).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import AppLink from '../AppLink'
import type { MeasurementTask } from '../../data/securityObjectivesApi'
import {
  PRIORITY_LABELS,
  TASK_TYPE_LABELS,
  dueText,
  formatTaskDate,
  getDaysUntilDue,
  initialsOf,
  isClosedStatus,
  isTaskOverdue,
  personName,
  type TaskPerson,
  type TaskStatus,
} from '../../data/taskModel'
import { BOARD_COLUMNS, BOARD_PAGE_SIZE, canMoveOnBoard, groupByBoardColumn, pageOf } from '../../data/taskViews'
import { DUE_TONE_CLASS, priorityClass, typeClass } from './taskClasses'
import TaskChecklistMark from './TaskChecklistMark'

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

/** How far a pointer moves before a press becomes a drag: less than that is a click. */
const DRAG_THRESHOLD = 5
/** Within this distance of the window's top or bottom edge a drag scrolls the page. */
const SCROLL_EDGE = 56

const isColumn = (value: string | null | undefined): value is TaskStatus =>
  !!value && (BOARD_COLUMNS as readonly string[]).includes(value)

/** The column under a point, read from the page as the browser lays it out. */
function columnAt(x: number, y: number): TaskStatus | null {
  const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
  const value = el?.closest('[data-board-column]')?.getAttribute('data-board-column')
  return isColumn(value) ? value : null
}

const GRIP = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="3" r="1.2" /><circle cx="9" cy="3" r="1.2" />
    <circle cx="5" cy="7" r="1.2" /><circle cx="9" cy="7" r="1.2" />
    <circle cx="5" cy="11" r="1.2" /><circle cx="9" cy="11" r="1.2" />
  </svg>
)

const CHECK = (
  <svg className="tasks-card-menu-check" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/* ── The Move menu ─────────────────────────────────────────────────────── */

function MoveMenu({ title, status, onChoose, onClose }: {
  title: string
  status: string
  onChoose: (status: TaskStatus) => void
  /** `refocus`: put focus back on the Move button (Escape), rather than leave it where it went (Tab, a click away). */
  onClose: (refocus: boolean) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])]

  useEffect(() => {
    // Start on the first column the card is not in: the one it is in is not a move.
    const all = items()
    ;(all.find(el => el.getAttribute('aria-checked') !== 'true') ?? all[0])?.focus()
  }, [])

  // A press anywhere else closes the menu. The Move button is left out: it toggles the menu itself.
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (ref.current?.parentElement?.contains(target)) return
      close.current(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [])

  const onKeyDown = (event: React.KeyboardEvent) => {
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const go = (index: number) => {
      event.preventDefault()
      all[(index + all.length) % all.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown': go(at + 1); break
      case 'ArrowUp': go(at - 1); break
      case 'Home': go(0); break
      case 'End': go(all.length - 1); break
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        break
      case 'Tab':
        onClose(false)
        break
    }
  }

  return (
    <div ref={ref} className="tasks-card-menu" role="menu" aria-label={`Move ${title} to`} onKeyDown={onKeyDown}>
      <div className="tasks-card-menu-label" aria-hidden="true">Move to</div>
      {BOARD_COLUMNS.map(column => (
        <button
          key={column}
          type="button"
          role="menuitemradio"
          aria-checked={column === status}
          tabIndex={-1}
          className="tasks-card-menu-item"
          onClick={() => onChoose(column)}
        >
          <span className={`tasks-board-dot tasks-board-dot--${column}`} aria-hidden="true" />
          <span className="tasks-card-menu-text">{COLUMN_LABELS[column]}{column === 'wont_do' ? '…' : ''}</span>
          {column === status && CHECK}
        </button>
      ))}
    </div>
  )
}

/* ── The board ─────────────────────────────────────────────────────────── */

interface Drag {
  id: string
  title: string
  typeLabel: string
  typeClassName: string
  over: TaskStatus | null
}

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
  const boardRef = useRef<HTMLDivElement>(null)
  const columns = useMemo(() => groupByBoardColumn(rows), [rows])
  const [limits, setLimits] = useState<Partial<Record<TaskStatus, number>>>({})
  const [wontDoOpen, setWontDoOpen] = useState(false)
  // Opening the rail or folding the column takes away the button that was pressed: focus goes to
  // the one that stands in its place.
  const foldToggled = useRef(false)
  const toggleWontDo = (open: boolean) => {
    foldToggled.current = true
    setWontDoOpen(open)
  }
  useEffect(() => {
    if (!foldToggled.current) return
    foldToggled.current = false
    boardRef.current?.querySelector<HTMLElement>(wontDoOpen ? '.tasks-board-fold' : '.tasks-board-rail-btn')?.focus()
  }, [wontDoOpen])
  // Cards moved here stay in sight in their new column, even past its first page.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set())
  const keep = (id: string) => setKept(prev => (prev.has(id) ? prev : new Set(prev).add(id)))
  const [menuFor, setMenuFor] = useState<string | null>(null)

  /* -- Focus follows the card it was on ------------------------------------
   *
   * A card that moves is drawn again in another column, so the Move button that had focus is
   * gone. Focus is put on the card's button in its new place (or on the Won't do rail, when the
   * card went into it folded), and again if a refused change puts the card back. While the
   * won't do dialog is open, the dialog keeps focus.
   * --------------------------------------------------------------------- */
  const [focusTarget, setFocusTarget] = useState<{ id: string; n: number } | null>(null)
  const focusSeq = useRef(0)
  const refocus = useCallback((id: string) => setFocusTarget({ id, n: ++focusSeq.current }), [])

  const handleFor = (id: string) =>
    [...(boardRef.current?.querySelectorAll<HTMLElement>('[data-move-handle]') ?? [])]
      .find(el => el.dataset.moveHandle === id) ?? null

  useEffect(() => {
    if (!focusTarget || modalOpen) return
    const target = handleFor(focusTarget.id)
      ?? boardRef.current?.querySelector<HTMLElement>('.tasks-board-rail-btn')
      ?? null
    target?.focus()
    setFocusTarget(null)
  }, [focusTarget, modalOpen, rows, wontDoOpen])

  const choose = async (task: T, status: TaskStatus) => {
    setMenuFor(null)
    // Focus goes back to the Move button first, so a dialog this opens hands it back there.
    handleFor(task.id)?.focus()
    if (status === task.status) return
    keep(task.id)
    refocus(task.id)
    const moved = await onMove(task, status)
    // Refused: the card is back where it was, drawn again. Won't do waits for its dialog.
    if (!moved && status !== 'wont_do') refocus(task.id)
  }

  const closeMenu = (id: string, refocusHandle: boolean) => {
    setMenuFor(current => (current === id ? null : current))
    if (refocusHandle) handleFor(id)?.focus()
  }

  /* -- Dragging ------------------------------------------------------------
   *
   * Hand-rolled on pointer events (no library): a press becomes a drag once the pointer has moved
   * a few pixels, a ghost of the card follows it, the column under it is marked, and letting go
   * over another column moves the card. Escape, or the browser taking the pointer back, cancels.
   * Near the window's top or bottom edge the page scrolls, so a stacked phone board can be
   * crossed. The ghost's position is the only style the script writes, as two custom properties.
   * --------------------------------------------------------------------- */
  const [drag, setDrag] = useState<Drag | null>(null)
  const ghostRef = useRef<HTMLDivElement>(null)
  const point = useRef({ x: 0, y: 0, offsetX: 0, offsetY: 0, width: 0 })
  const suppressClick = useRef(false)
  const stopDrag = useRef<(() => void) | null>(null)

  const placeGhost = () => {
    const ghost = ghostRef.current
    if (!ghost) return
    const p = point.current
    ghost.style.setProperty('--tasks-drag-x', `${p.x - p.offsetX}px`)
    ghost.style.setProperty('--tasks-drag-y', `${p.y - p.offsetY}px`)
    ghost.style.setProperty('--tasks-drag-w', `${p.width}px`)
  }
  useLayoutEffect(placeGhost, [drag?.id])

  // A drag in progress when the board goes away (a filter, another view) is let go.
  useEffect(() => () => stopDrag.current?.(), [])

  const startDrag = (event: React.PointerEvent<HTMLElement>, task: T) => {
    if (!canMoveOnBoard(task, canEdit) || savingIds.has(task.id) || stopDrag.current) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const target = event.target as HTMLElement
    const onHandle = !!target.closest('.tasks-card-handle')
    // Touch and pen drag from the handle only; anywhere else a finger scrolls the page.
    if (event.pointerType !== 'mouse' && !onHandle) return
    // The card's own links and buttons keep their click.
    if (!onHandle && target.closest('button, a, input, select, textarea, label, [role="menu"]')) return

    const rect = event.currentTarget.getBoundingClientRect()
    const pointerId = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    point.current = { x: startX, y: startY, offsetX: startX - rect.left, offsetY: startY - rect.top, width: rect.width }
    let started = false
    let scrollSpeed = 0
    let frame = 0

    const scrollLoop = () => {
      if (scrollSpeed !== 0) {
        window.scrollBy(0, scrollSpeed)
        const over = columnAt(point.current.x, point.current.y)
        setDrag(d => (d && d.over !== over ? { ...d, over } : d))
      }
      frame = window.requestAnimationFrame(scrollLoop)
    }

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      point.current.x = e.clientX
      point.current.y = e.clientY
      if (!started) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < DRAG_THRESHOLD) return
        started = true
        window.getSelection()?.removeAllRanges()
        setMenuFor(null)
        setDrag({
          id: task.id,
          title: task.title || 'Untitled Task',
          typeLabel: TASK_TYPE_LABELS[task.task_type] || task.task_type,
          typeClassName: typeClass(task.task_type),
          over: null,
        })
        if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(scrollLoop)
      }
      e.preventDefault()
      placeGhost()
      const y = e.clientY
      scrollSpeed = y < SCROLL_EDGE
        ? -Math.ceil((SCROLL_EDGE - y) / 4)
        : y > window.innerHeight - SCROLL_EDGE
          ? Math.ceil((y - (window.innerHeight - SCROLL_EDGE)) / 4)
          : 0
      const over = columnAt(e.clientX, e.clientY)
      setDrag(d => (d && d.over !== over ? { ...d, over } : d))
    }

    const finish = (dropOn: TaskStatus | null) => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
      if (frame && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
      stopDrag.current = null
      if (!started) return
      // The click that follows letting go is not a request to open the card or its menu.
      suppressClick.current = true
      window.setTimeout(() => { suppressClick.current = false }, 0)
      setDrag(null)
      if (dropOn && dropOn !== task.status) {
        keep(task.id)
        void onMove(task, dropOn)
      }
    }
    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerId === pointerId) finish(started ? columnAt(e.clientX, e.clientY) : null)
    }
    const onCancel = () => finish(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !started) return
      e.preventDefault()
      e.stopPropagation()
      finish(null)
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    stopDrag.current = () => finish(null)
  }

  /** A card opens from anywhere on it, except its own controls, a text selection or the end of a drag. */
  const openFromCard = (event: React.MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    if (target.closest('button, a, input, select, textarea, label, [role="menu"]')) return
    if (window.getSelection()?.toString()) return
    event.currentTarget.querySelector<HTMLElement>('.tasks-card-title')?.click()
  }

  /* -- A card ------------------------------------------------------------- */
  const renderCard = (task: T) => {
    const m = task.measurement
    const closed = isClosedStatus(task.status)
    const overdue = isTaskOverdue(task)
    const due = dueText(getDaysUntilDue(task.due_date), closed)
    // A closed card says when it was closed, when that is known; an open one how soon it is due.
    const closedOn = closed && !m && task.completed_date
      ? `${task.status === 'completed' ? 'Completed' : 'Closed'} ${formatTaskDate(task.completed_date)}`
      : null
    const dueLabel = closedOn || due.text || (task.due_date ? `Due ${formatTaskDate(task.due_date)}` : 'No due date')
    const title = task.title || 'Untitled Task'
    const titleId = `tasks-card-title-${task.id}`
    const movable = canMoveOnBoard(task, canEdit)
    const saving = savingIds.has(task.id)
    const team = teamNameOf(task)
    const assignee = personName(task.assigned_user)
    const error = errors[task.id]
    const lifted = drag?.id === task.id
    const menuOpen = menuFor === task.id

    return (
      <article
        className={`tasks-card${overdue ? ' tasks-card--overdue' : ''}${movable ? ' tasks-card--movable' : ''}${lifted ? ' tasks-card--lifted' : ''}${menuOpen ? ' tasks-card--menu-open' : ''}`}
        aria-labelledby={titleId}
        aria-busy={saving || undefined}
        data-card-id={task.id}
        onClick={openFromCard}
        onPointerDown={e => startDrag(e, task)}
      >
        <div className="tasks-card-top">
          {!m && task.display_id && <span className="tasks-task-id">{task.display_id}</span>}
          <span className={typeClass(task.task_type)}>{TASK_TYPE_LABELS[task.task_type] || task.task_type}</span>
          {task.priority && (
            <span className={`tasks-card-priority ${priorityClass(task.priority)}`}>
              {PRIORITY_LABELS[task.priority] || task.priority}
            </span>
          )}
          {movable && (
            <span className="tasks-card-move">
              <button
                type="button"
                className="tasks-card-handle"
                data-move-handle={task.id}
                aria-label={`Move ${title}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                // Not `disabled`: a disabled button drops focus, and focus is on it after a move.
                aria-disabled={saving || undefined}
                title="Move (drag, or choose a column)"
                onClick={() => { if (!saving) setMenuFor(menuOpen ? null : task.id) }}
              >
                {GRIP}
              </button>
              {menuOpen && (
                <MoveMenu
                  title={title}
                  status={task.status}
                  onChoose={status => void choose(task, status)}
                  onClose={refocusHandle => closeMenu(task.id, refocusHandle)}
                />
              )}
            </span>
          )}
        </div>

        {m ? (
          <AppLink to={{ kind: 'isms-metric', id: m.objective_id }} className="tasks-card-title">
            <span id={titleId}>{title}</span>
          </AppLink>
        ) : (
          <button type="button" className="tasks-card-title" onClick={() => onOpen(task)}>
            <span id={titleId}>{title}</span>
          </button>
        )}

        <div className="tasks-card-meta">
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
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                <path
                  d="M2.5 1.5h7v6.2L7.2 10.5H2.5v-9zM7 10.3V7.5h2.4M4.3 4h3.4M4.3 6h2"
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
          )}
        </div>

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
            <span className="task-assignee-mark" aria-hidden="true">{initialsOf(assignee)}</span>
            <span className="tasks-sr-only">Assignee: </span>
            <span className="task-assignee-name" title={assignee}>{assignee}</span>
          </div>
        )}

        {team !== undefined && (
          <div className="tasks-card-team">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <circle cx="4.2" cy="4" r="1.8" stroke="currentColor" strokeWidth="1" />
              <circle cx="8.4" cy="4.6" r="1.4" stroke="currentColor" strokeWidth="1" />
              <path d="M1 10c.4-1.9 1.6-2.9 3.2-2.9s2.8 1 3.2 2.9M7.6 7.4c1.6-.2 2.8.7 3.2 2.3" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
            </svg>
            <span className="tasks-sr-only">Owning team: </span>
            {team ?? <span className="tasks-card-team-none">No owning team</span>}
          </div>
        )}

        {error && <p className="tasks-card-error" role="alert">{error}</p>}
      </article>
    )
  }

  /* -- A column ----------------------------------------------------------- */
  const renderColumn = (status: TaskStatus) => {
    const all = columns[status]
    const limit = limits[status] ?? BOARD_PAGE_SIZE
    const page = pageOf(all, limit, row => kept.has(row.id) || row.id === createdId)
    const headId = `tasks-board-col-${status}`
    const dropHere = !!drag && drag.over === status && !all.some(r => r.id === drag.id)
    return (
      <section
        key={status}
        className={`tasks-board-col tasks-board-col--${status}${dropHere ? ' tasks-board-col--drop' : ''}`}
        data-board-column={status}
        aria-labelledby={headId}
      >
        <div className="tasks-board-col-head">
          <span className={`tasks-board-dot tasks-board-dot--${status}`} aria-hidden="true" />
          <h2 className="tasks-board-col-title" id={headId}>
            {status === 'wont_do' ? (
              <button type="button" className="tasks-board-fold" aria-expanded="true" onClick={() => toggleWontDo(false)}>
                {COLUMN_LABELS[status]}
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M7.5 2.5L4 6l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            ) : COLUMN_LABELS[status]}
          </h2>
          <span className="tasks-board-count">{all.length}</span>
        </div>
        {all.length === 0 ? (
          <p className="tasks-board-empty">No tasks</p>
        ) : (
          <ol className="tasks-board-cards" aria-labelledby={headId}>
            {page.rows.map(row => <li key={row.id} className="tasks-board-item">{renderCard(row)}</li>)}
          </ol>
        )}
        {page.hidden > 0 && (
          <button
            type="button"
            className="tasks-board-more"
            onClick={() => setLimits(prev => ({ ...prev, [status]: limit + BOARD_PAGE_SIZE }))}
          >
            Show {Math.min(BOARD_PAGE_SIZE, page.hidden)} more
          </button>
        )}
      </section>
    )
  }

  const wontDoCount = columns.wont_do.length
  const rail = (
    <section
      key="wont_do"
      className={`tasks-board-rail${drag?.over === 'wont_do' ? ' tasks-board-col--drop' : ''}`}
      data-board-column="wont_do"
      aria-label={COLUMN_LABELS.wont_do}
    >
      <button
        type="button"
        className="tasks-board-rail-btn"
        aria-expanded="false"
        aria-label={`${COLUMN_LABELS.wont_do}, ${wontDoCount} ${wontDoCount === 1 ? 'task' : 'tasks'}`}
        onClick={() => toggleWontDo(true)}
      >
        <span className="tasks-board-rail-count">{wontDoCount}</span>
        <span className="tasks-board-rail-label">{COLUMN_LABELS.wont_do}</span>
      </button>
    </section>
  )

  return (
    <div className="tasks-board-wrap">
      <div
        ref={boardRef}
        className={`tasks-board${wontDoOpen ? ' tasks-board--wont-do-open' : ''}${drag ? ' tasks-board--dragging' : ''}`}
        onClickCapture={e => {
          if (!suppressClick.current) return
          suppressClick.current = false
          e.stopPropagation()
          e.preventDefault()
        }}
      >
        {BOARD_COLUMNS.map(status => (status === 'wont_do' && !wontDoOpen ? rail : renderColumn(status)))}
      </div>
      {drag && createPortal(
        <div className="tasks-board-ghost" ref={ghostRef} aria-hidden="true">
          <span className={drag.typeClassName}>{drag.typeLabel}</span>
          <span className="tasks-board-ghost-title">{drag.title}</span>
        </div>,
        document.body,
      )}
    </div>
  )
}
