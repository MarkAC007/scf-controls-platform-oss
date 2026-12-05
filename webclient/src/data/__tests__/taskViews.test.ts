// SPDX-License-Identifier: AGPL-3.0-only
/**
 * taskViews — the rules behind the grouped list, the board and the bulk bar.
 *
 * What these protect: a task lands in exactly one urgency group and one board
 * column, by the same overdue rule the tiles use; a long group is shown a page
 * at a time and says how many it is holding back, but never hides a card that
 * has just been moved into it; a viewer and a measurement row can never be moved; and a bulk change reports each task that failed, by name,
 * with the API's reason, without stopping the rest.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BOARD_COLUMNS,
  LIST_PAGE_SIZE,
  URGENCY_GROUPS,
  bulkSummary,
  canMoveOnBoard,
  groupByBoardColumn,
  groupByUrgency,
  pageOf,
  runBulk,
  urgencyOf,
} from '../taskViews'

function today(iso: string) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(iso))
}

afterEach(() => {
  vi.useRealTimers()
})

const task = (id: string, status: string, due_date: string | null) => ({ id, status, due_date })

describe('urgencyOf', () => {
  it('puts an open task due before today under Overdue', () => {
    today('2026-12-04T12:00:00')
    expect(urgencyOf(task('a', 'not_started', '2026-12-03'))).toBe('overdue')
    expect(urgencyOf(task('a', 'in_progress', '2025-01-01'))).toBe('overdue')
  })

  it('puts today up to seven days ahead under Due this week, and the eighth day under Later', () => {
    today('2026-12-04T12:00:00')
    expect(urgencyOf(task('a', 'not_started', '2026-12-04'))).toBe('week')
    expect(urgencyOf(task('a', 'in_progress', '2026-12-11'))).toBe('week')
    expect(urgencyOf(task('a', 'not_started', '2026-12-12'))).toBe('later')
  })

  it('puts an open task with no due date under Later', () => {
    expect(urgencyOf(task('a', 'not_started', null))).toBe('later')
  })

  it('puts a closed task under Closed, however late it was', () => {
    today('2026-12-04T12:00:00')
    expect(urgencyOf(task('a', 'completed', '2020-01-01'))).toBe('closed')
    expect(urgencyOf(task('a', 'wont_do', '2026-12-05'))).toBe('closed')
  })
})

describe('groupByUrgency', () => {
  it('returns the four groups in order, each keeping the order it was given', () => {
    today('2026-12-04T12:00:00')
    const rows = [
      task('later-1', 'not_started', '2027-03-01'),
      task('late-1', 'in_progress', '2026-11-01'),
      task('done-1', 'completed', '2026-11-02'),
      task('week-1', 'not_started', '2026-12-06'),
      task('late-2', 'not_started', '2026-12-01'),
      task('later-2', 'in_progress', '2027-01-01'),
    ]
    const groups = groupByUrgency(rows)
    expect(groups.map(g => g.group)).toEqual([...URGENCY_GROUPS])
    expect(groups.map(g => g.rows.map(r => r.id))).toEqual([
      ['late-1', 'late-2'],
      ['week-1'],
      ['later-1', 'later-2'],
      ['done-1'],
    ])
    // Every row is in exactly one group.
    expect(groups.flatMap(g => g.rows).length).toBe(rows.length)
  })
})

describe('groupByBoardColumn', () => {
  it('puts each task in the column of its status, in the order given', () => {
    const rows = [
      task('a', 'completed', null), task('b', 'not_started', null), task('c', 'wont_do', null),
      task('d', 'in_progress', null), task('e', 'not_started', null),
    ]
    const columns = groupByBoardColumn(rows)
    expect(Object.keys(columns)).toEqual([...BOARD_COLUMNS])
    expect(columns.not_started.map(r => r.id)).toEqual(['b', 'e'])
    expect(columns.in_progress.map(r => r.id)).toEqual(['d'])
    expect(columns.completed.map(r => r.id)).toEqual(['a'])
    expect(columns.wont_do.map(r => r.id)).toEqual(['c'])
  })

  it('does not lose a task with a status the board has no column for', () => {
    const columns = groupByBoardColumn([task('x', 'blocked', null)])
    expect(columns.not_started.map(r => r.id)).toEqual(['x'])
  })
})

describe('canMoveOnBoard', () => {
  it('lets an editor move an evidence task', () => {
    expect(canMoveOnBoard({ measurement: undefined }, true)).toBe(true)
  })

  it('never lets a viewer move a card', () => {
    expect(canMoveOnBoard({ measurement: undefined }, false)).toBe(false)
  })

  it('never moves a measurement task: it has no evidence-task status to change', () => {
    expect(canMoveOnBoard({ measurement: { id: 'm' } }, true)).toBe(false)
  })
})

describe('pageOf', () => {
  it('shows the first page and says how many are held back', () => {
    const rows = Array.from({ length: 60 }, (_, i) => i)
    expect(pageOf(rows, LIST_PAGE_SIZE)).toEqual({ rows: rows.slice(0, LIST_PAGE_SIZE), hidden: 60 - LIST_PAGE_SIZE })
    expect(pageOf(rows, 50).hidden).toBe(10)
  })

  it('shows everything once the limit reaches the end', () => {
    const rows = [1, 2, 3]
    expect(pageOf(rows, LIST_PAGE_SIZE)).toEqual({ rows, hidden: 0 })
    expect(pageOf(rows, Infinity)).toEqual({ rows, hidden: 0 })
  })

  it('keeps a row past the page in sight when asked, and counts it as shown', () => {
    const rows = Array.from({ length: 60 }, (_, i) => i)
    const page = pageOf(rows, LIST_PAGE_SIZE, r => r === 40)
    expect(page.rows).toEqual([...rows.slice(0, LIST_PAGE_SIZE), 40])
    expect(page.hidden).toBe(60 - LIST_PAGE_SIZE - 1)
  })

  it('keeps the order of the column when a kept row is already on the page', () => {
    const rows = Array.from({ length: 30 }, (_, i) => i)
    expect(pageOf(rows, LIST_PAGE_SIZE, r => r === 3)).toEqual({ rows: rows.slice(0, LIST_PAGE_SIZE), hidden: 5 })
  })

  it('holds back a page of 25, so 210 tasks are not one long scroll', () => {
    expect(LIST_PAGE_SIZE).toBe(25)
  })
})

describe('runBulk', () => {
  it('runs every item, collects each failure with its reason, and keeps the input order', async () => {
    const items = ['a', 'b', 'c', 'd']
    const outcomes = await runBulk(items, async item => {
      if (item === 'b') throw Object.assign(new Error('You do not have permission'), { status: 403 })
      if (item === 'd') throw new Error('API Error: 500')
    })
    expect(outcomes.map(o => [o.item, o.ok])).toEqual([['a', true], ['b', false], ['c', true], ['d', false]])
    expect(outcomes[1].error).toBe('You do not have permission to change tasks in this organisation.')
    expect(outcomes[3].error).toBe('The task could not be changed.')
  })

  it('never has more than the limit in flight at once', async () => {
    let inFlight = 0
    let most = 0
    await runBulk(Array.from({ length: 10 }, (_, i) => i), async () => {
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise(resolve => setTimeout(resolve, 1))
      inFlight -= 1
    }, 3)
    expect(most).toBeLessThanOrEqual(3)
    expect(most).toBeGreaterThan(1)
  })
})

describe('bulkSummary', () => {
  it('says how many changed when all of them did', () => {
    expect(bulkSummary(3, 0, 'Completed')).toBe('3 tasks marked completed.')
    expect(bulkSummary(1, 0, "Won't do")).toBe("1 task marked won't do.")
  })

  it('says how many changed and how many did not when some failed', () => {
    expect(bulkSummary(2, 1, 'In progress')).toBe('2 of 3 tasks marked in progress. 1 could not be changed.')
    expect(bulkSummary(0, 2, 'Completed')).toBe('None of the 2 tasks could be changed.')
  })
})
