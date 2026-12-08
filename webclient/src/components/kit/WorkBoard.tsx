// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A board: a column per status, each headed by its tone's dot, its name and a count, with an
 * optional hint and "Show more" paging. A column marked `collapsible` (Won't do, Cancelled) is
 * folded into a narrow rail until it is asked for.
 *
 * What the board shows and what a move means come from the screen's adapter. A card moves two
 * ways, and both end in `adapter.move`:
 *   - its Move button opens a menu of the columns it may go to (keyboard, screen reader, phone);
 *   - it can be dragged. A column the card may not go to is greyed while it is dragged, and a
 *     drop there is ignored.
 * The adapter does the optimistic update and puts the card back if the change is refused;
 * `move` resolves false when the card stayed where it was (refused, or a dialog took over).
 *
 * Focus follows the card it was on: a card that moves is drawn again in another column, so focus
 * is put on its Move button in its new place (or on the rail, when it went into it folded), and
 * again if a refused change puts it back. While a dialog is open over the board, the dialog keeps
 * focus.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { pageOf } from '../../data/taskViews'
import MoveMenu, { type MoveOption } from './MoveMenu'
import { toneClass, type StatusTone } from './statusTone'
import { useBoardDrag } from './useBoardDrag'
import WorkCard, { type CardModel } from './WorkCard'

export interface BoardColumn {
  key: string
  label: string
  hint?: string
  tone: StatusTone
  /** Folded into a rail until it is asked for. Only the last column may fold. */
  collapsible?: boolean
}

/** What a move to a column means for this item: allowed, allowed after a dialog, or not allowed. */
export type MoveVerdict = 'ok' | 'dialog' | 'refused'

export interface BoardAdapter<T> {
  columns: BoardColumn[]
  /** The item's column. A status the board has no column for is shown in the first column. */
  statusOf(item: T): string
  /** `refused` greys the column during a drag and leaves it out of the Move menu. */
  canMove(item: T, to: string): MoveVerdict
  /** Resolves false when the card stayed where it was. The caller updates optimistically and rolls back. */
  move(item: T, to: string): void | boolean | Promise<boolean | void>
  card(item: T): CardModel
  onOpen?(item: T): void
}

export interface WorkBoardProps<T extends { id: string }> {
  items: T[]
  adapter: BoardAdapter<T>
  /** Items whose move is being saved: their Move button waits, and they cannot be dragged. */
  savingIds: ReadonlySet<string>
  /** A refused change, by item id, said on the card. */
  errors: Record<string, string>
  /** A dialog is open over the board: focus is left to it until it closes. */
  modalOpen: boolean
  /** Cards per column before "Show more". Omit for no paging. */
  pageSize?: number
  /** An item just made: drawn in its column even past the first page. */
  keepId?: string | null
  /** What the items are called: ['task', 'tasks']. */
  noun: [string, string]
  /** Extra class on the outer wrapper, for the page's own spacing. */
  className?: string
  /**
   * Whether the collapsible column is open, when the screen keeps that choice itself (remembered
   * per viewer). Omit both for the board's own state, folded on arrival.
   */
  foldOpen?: boolean
  onFoldChange?: (open: boolean) => void
}

const FOLD_ARROW = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M7.5 2.5L4 6l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

export default function WorkBoard<T extends { id: string }>({
  items,
  adapter,
  savingIds,
  errors,
  modalOpen,
  pageSize,
  keepId = null,
  noun,
  className,
  foldOpen: foldOpenProp,
  onFoldChange,
}: WorkBoardProps<T>) {
  const { columns: columnDefs, statusOf, canMove } = adapter
  const boardRef = useRef<HTMLDivElement>(null)

  const grouped = useMemo(() => {
    const byKey = new Map<string, T[]>(columnDefs.map(c => [c.key, []]))
    for (const item of items) (byKey.get(statusOf(item)) ?? byKey.get(columnDefs[0].key))?.push(item)
    return byKey
  }, [items, columnDefs, statusOf])

  const movable = (item: T) => columnDefs.some(c => c.key !== statusOf(item) && canMove(item, c.key) !== 'refused')

  const [limits, setLimits] = useState<Record<string, number>>({})
  const foldable = columnDefs[columnDefs.length - 1]?.collapsible ? columnDefs[columnDefs.length - 1] : null
  const [foldOpenOwn, setFoldOpenOwn] = useState(false)
  const foldOpen = foldOpenProp ?? foldOpenOwn
  // Opening the rail or folding the column takes away the button that was pressed: focus goes to
  // the one that stands in its place.
  const foldToggled = useRef(false)
  const toggleFold = (open: boolean) => {
    foldToggled.current = true
    if (onFoldChange) onFoldChange(open)
    else setFoldOpenOwn(open)
  }
  useEffect(() => {
    if (!foldToggled.current) return
    foldToggled.current = false
    boardRef.current?.querySelector<HTMLElement>(foldOpen ? '.work-board-fold' : '.work-board-rail-btn')?.focus()
  }, [foldOpen])

  // Cards moved here stay in sight in their new column, even past its first page.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set())
  const keep = (id: string) => setKept(prev => (prev.has(id) ? prev : new Set(prev).add(id)))
  const [menuFor, setMenuFor] = useState<string | null>(null)

  /* -- Focus follows the card it was on ---------------------------------- */
  const [focusTarget, setFocusTarget] = useState<{ id: string; n: number } | null>(null)
  const focusSeq = useRef(0)
  const refocus = useCallback((id: string) => setFocusTarget({ id, n: ++focusSeq.current }), [])

  const handleFor = (id: string) =>
    [...(boardRef.current?.querySelectorAll<HTMLElement>('[data-move-handle]') ?? [])]
      .find(el => el.dataset.moveHandle === id) ?? null

  useEffect(() => {
    if (!focusTarget || modalOpen) return
    const target = handleFor(focusTarget.id)
      ?? boardRef.current?.querySelector<HTMLElement>('.work-board-rail-btn')
      ?? null
    target?.focus()
    setFocusTarget(null)
  }, [focusTarget, modalOpen, items, foldOpen])

  const choose = async (item: T, to: string) => {
    setMenuFor(null)
    // Focus goes back to the Move button first, so a dialog this opens hands it back there.
    handleFor(item.id)?.focus()
    if (to === statusOf(item)) return
    keep(item.id)
    refocus(item.id)
    const moved = await adapter.move(item, to)
    // Refused: the card is back where it was, drawn again. A move that asks first waits for its dialog.
    if (moved === false && canMove(item, to) !== 'dialog') refocus(item.id)
  }

  const closeMenu = (id: string, refocusHandle: boolean) => {
    setMenuFor(current => (current === id ? null : current))
    if (refocusHandle) handleFor(id)?.focus()
  }

  /* -- Dragging ------------------------------------------------------------ */
  const { drag, ghostRef, startDrag, onClickCapture } = useBoardDrag<T>({
    canStart: item => movable(item) && !savingIds.has(item.id),
    onStart: () => setMenuFor(null),
    onDrop: (item, to) => {
      if (to === statusOf(item) || !columnDefs.some(c => c.key === to) || canMove(item, to) === 'refused') return
      keep(item.id)
      void adapter.move(item, to)
    },
  })

  /* -- A card -------------------------------------------------------------- */
  const renderCard = (item: T) => {
    const model = adapter.card(item)
    const current = statusOf(item)
    const canMoveIt = movable(item)
    const saving = savingIds.has(item.id)
    const menuOpen = menuFor === item.id
    const options: MoveOption[] = columnDefs
      .filter(c => c.key === current || canMove(item, c.key) !== 'refused')
      .map(c => ({ key: c.key, label: c.label, tone: c.tone, asks: canMove(item, c.key) === 'dialog' }))
    return (
      <WorkCard
        itemId={item.id}
        model={model}
        movable={canMoveIt}
        busy={saving}
        lifted={drag?.item.id === item.id}
        menuOpen={menuOpen}
        error={errors[item.id]}
        onOpen={() => adapter.onOpen?.(item)}
        onPointerDown={e => startDrag(e, item)}
        move={canMoveIt && (
          <MoveMenu
            itemId={item.id}
            title={model.title}
            current={current}
            options={options}
            open={menuOpen}
            busy={saving}
            onToggle={() => setMenuFor(menuOpen ? null : item.id)}
            onChoose={to => void choose(item, to)}
            onClose={refocusHandle => closeMenu(item.id, refocusHandle)}
          />
        )}
      />
    )
  }

  /* -- A column ------------------------------------------------------------ */
  const renderColumn = (column: BoardColumn) => {
    const all = grouped.get(column.key) ?? []
    const limit = limits[column.key] ?? pageSize ?? Infinity
    const page = pageOf(all, limit, row => kept.has(row.id) || row.id === keepId)
    const headId = `work-board-col-${column.key}`
    const dropHere = !!drag && drag.over === column.key && !all.some(r => r.id === drag.item.id)
      && canMove(drag.item, column.key) !== 'refused'
    const refused = !!drag && !all.some(r => r.id === drag.item.id) && canMove(drag.item, column.key) === 'refused'
    const classes = [
      'work-board-col',
      `work-board-col--${column.key}`,
      toneClass(column.tone),
      dropHere && 'work-board-col--drop',
      refused && 'work-board-col--refused',
    ].filter(Boolean).join(' ')
    return (
      <section key={column.key} className={classes} data-board-column={column.key} aria-labelledby={headId}>
        <div className="work-board-col-head">
          <span className={`work-board-dot ${toneClass(column.tone)}`} aria-hidden="true" />
          <h2 className="work-board-col-title" id={headId}>
            {column.collapsible ? (
              <button type="button" className="work-board-fold" aria-expanded="true" onClick={() => toggleFold(false)}>
                {column.label}
                {FOLD_ARROW}
              </button>
            ) : column.label}
          </h2>
          <span className="work-board-count">{all.length}</span>
        </div>
        {column.hint && <p className="work-board-hint">{column.hint}</p>}
        {all.length === 0 ? (
          <p className="work-board-empty">No {noun[1]}</p>
        ) : (
          <ol className="work-board-cards" aria-labelledby={headId}>
            {page.rows.map(row => <li key={row.id} className="work-board-item">{renderCard(row)}</li>)}
          </ol>
        )}
        {page.hidden > 0 && pageSize && (
          <button
            type="button"
            className="work-board-more"
            onClick={() => setLimits(prev => ({ ...prev, [column.key]: limit + pageSize }))}
          >
            Show {Math.min(pageSize, page.hidden)} more
          </button>
        )}
      </section>
    )
  }

  const renderRail = (column: BoardColumn) => {
    const count = grouped.get(column.key)?.length ?? 0
    const refused = !!drag && canMove(drag.item, column.key) === 'refused' && statusOf(drag.item) !== column.key
    const classes = [
      'work-board-rail',
      toneClass(column.tone),
      drag?.over === column.key && !refused && 'work-board-col--drop',
      refused && 'work-board-col--refused',
    ].filter(Boolean).join(' ')
    return (
      <section key={column.key} className={classes} data-board-column={column.key} aria-label={column.label}>
        <button
          type="button"
          className="work-board-rail-btn"
          aria-expanded="false"
          aria-label={`${column.label}, ${count} ${count === 1 ? noun[0] : noun[1]}`}
          onClick={() => toggleFold(true)}
        >
          <span className="work-board-rail-count">{count}</span>
          <span className="work-board-rail-label">{column.label}</span>
        </button>
      </section>
    )
  }

  const railed = !!foldable && !foldOpen
  const fullColumns = railed ? columnDefs.length - 1 : columnDefs.length
  const boardClasses = [
    'work-board',
    railed && 'work-board--railed',
    fullColumns >= 4 && 'work-board--wide',
    drag && 'work-board--dragging',
  ].filter(Boolean).join(' ')
  const ghost = drag ? adapter.card(drag.item) : null

  return (
    <div className={`work-board-wrap${className ? ` ${className}` : ''}`}>
      <div
        ref={boardRef}
        className={boardClasses}
        style={{ '--work-board-cols': fullColumns } as React.CSSProperties}
        onClickCapture={onClickCapture}
      >
        {columnDefs.map(column => (column === foldable && !foldOpen ? renderRail(column) : renderColumn(column)))}
      </div>
      {ghost && createPortal(
        <div className="work-board-ghost" ref={ghostRef} aria-hidden="true">
          {ghost.chip}
          <span className="work-board-ghost-title">{ghost.title}</span>
        </div>,
        document.body,
      )}
    </div>
  )
}
