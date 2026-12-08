// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Dragging a card between a board's columns, hand-rolled on pointer events (no library).
 *
 * A press becomes a drag once the pointer has moved a few pixels; a ghost of the card follows it,
 * the column under it is reported as `over`, and letting go over a column hands the item and the
 * column to `onDrop`. Escape, or the browser taking the pointer back, cancels. Near the window's
 * top or bottom edge the page scrolls, so a stacked phone board can be crossed.
 *
 * With a mouse the whole card drags; with touch or a pen only its handle (`.work-card-handle`)
 * does, so a finger on a card still scrolls the page. The card's own links and buttons keep
 * their click. The ghost's position is the only style the script writes, as custom properties.
 *
 * A column is any element carrying `data-board-column="<key>"`.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

/** How far a pointer moves before a press becomes a drag: less than that is a click. */
const DRAG_THRESHOLD = 5
/** Within this distance of the window's top or bottom edge a drag scrolls the page. */
const SCROLL_EDGE = 56

const OWN_CONTROLS = 'button, a, input, select, textarea, label, [role="menu"]'

/** The column under a point, read from the page as the browser lays it out. */
function columnAt(x: number, y: number): string | null {
  const el = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null
  return el?.closest('[data-board-column]')?.getAttribute('data-board-column') ?? null
}

export interface BoardDrag<T> {
  item: T
  /** The column under the pointer, if any. */
  over: string | null
}

export interface UseBoardDragOptions<T> {
  /** Whether this item may be picked up now (it may move at all, and is not being saved). */
  canStart: (item: T) => boolean
  /** The press has become a drag: a good moment to close an open menu. */
  onStart?: (item: T) => void
  /** Let go over a column. The caller decides whether that is a move. */
  onDrop: (item: T, column: string) => void
}

export function useBoardDrag<T extends { id: string }>({ canStart, onStart, onDrop }: UseBoardDragOptions<T>) {
  const [drag, setDrag] = useState<BoardDrag<T> | null>(null)
  const ghostRef = useRef<HTMLDivElement>(null)
  const point = useRef({ x: 0, y: 0, offsetX: 0, offsetY: 0, width: 0 })
  const suppressClick = useRef(false)
  const stopDrag = useRef<(() => void) | null>(null)

  const placeGhost = () => {
    const ghost = ghostRef.current
    if (!ghost) return
    const p = point.current
    ghost.style.setProperty('--work-drag-x', `${p.x - p.offsetX}px`)
    ghost.style.setProperty('--work-drag-y', `${p.y - p.offsetY}px`)
    ghost.style.setProperty('--work-drag-w', `${p.width}px`)
  }
  useLayoutEffect(placeGhost, [drag?.item.id])

  // A drag in progress when the board goes away (a filter, another view) is let go.
  useEffect(() => () => stopDrag.current?.(), [])

  const startDrag = (event: React.PointerEvent<HTMLElement>, item: T) => {
    if (!canStart(item) || stopDrag.current) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const target = event.target as HTMLElement
    const onHandle = !!target.closest('.work-card-handle')
    // Touch and pen drag from the handle only; anywhere else a finger scrolls the page.
    if (event.pointerType !== 'mouse' && !onHandle) return
    // The card's own links and buttons keep their click.
    if (!onHandle && target.closest(OWN_CONTROLS)) return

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
        onStart?.(item)
        setDrag({ item, over: null })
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

    const finish = (dropOn: string | null) => {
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
      if (dropOn) onDrop(item, dropOn)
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

  /** Put on the board as `onClickCapture`: swallows the click a drop leaves behind. */
  const onClickCapture = (e: React.MouseEvent) => {
    if (!suppressClick.current) return
    suppressClick.current = false
    e.stopPropagation()
    e.preventDefault()
  }

  return { drag, ghostRef, startDrag, onClickCapture }
}
