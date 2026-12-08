// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The Task Management list's own URL state: board or list, scope, filters, sort and search.
 *
 * What these protect: a bare `?tab=tasks` stays the address of the default
 * list, every setting survives a reload or a shared link, junk in the address
 * bar degrades to the default rather than reaching a filter, opening and
 * closing a task keeps the list it came from, and leaving the tab takes all of
 * it along so `status=` or `team=` cannot leak onto a tab that reads the same
 * literal for something else.
 */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TASK_LIST_STATE,
  TAB_OWNED_PARAMS,
  readAppLocation,
  withTab,
  withTaskItem,
  withTaskList,
  type TaskListState,
} from '../appUrl'

const TEAM = '3f2b8c1e-1234-4abc-9def-0123456789ab'
const TASK = '7d1e2f3a-aaaa-4bbb-8ccc-0123456789cd'

const list = (search: string) => readAppLocation(search).taskList
const keys = (search: string) => [...new URLSearchParams(search).keys()].sort()
const state = (over: Partial<TaskListState>): TaskListState => ({ ...DEFAULT_TASK_LIST_STATE, ...over })

describe('reading the task list state', () => {
  it('reads a bare ?tab=tasks as the default list', () => {
    expect(list('tab=tasks')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('?tab=tasks')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(DEFAULT_TASK_LIST_STATE).toEqual({
      view: 'list', scope: 'mine', status: 'all', type: 'all', team: 'all', sort: null, dir: 'asc', search: '',
    })
  })

  it('falls back on junk instead of passing it to a filter', () => {
    expect(list('tab=tasks&scope=everyone')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&status=blocked')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&type=audit')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&team=security-ops')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list(`tab=tasks&team=${TEAM}x`)).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&sort=owner')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&sort=due&dir=sideways')).toEqual(state({ sort: 'due', dir: 'asc' }))
    expect(list('tab=tasks&view=calendar')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&view=workspace')).toEqual(DEFAULT_TASK_LIST_STATE)
  })

  it('reads the board or the list from view', () => {
    expect(list('tab=tasks&view=board').view).toBe('board')
    expect(list('tab=tasks&view=list').view).toBe('list')
    expect(list('tab=tasks').view).toBe('list')
  })

  it('ignores a direction with no sort key', () => {
    expect(list('tab=tasks&dir=desc')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=tasks&sort=junk&dir=desc')).toEqual(DEFAULT_TASK_LIST_STATE)
  })

  it('accepts a team id in any case and with stray spaces', () => {
    expect(list(`tab=tasks&team=${TEAM.toUpperCase()}`).team).toBe(TEAM.toUpperCase())
    expect(list(`tab=tasks&team=%20${TEAM}%20`).team).toBe(TEAM)
  })

  it('is the default off the tasks tab, even when the URL carries task-list-shaped params', () => {
    // `status` and `team` are the ISMS metrics filters on the Analytics tab.
    const analytics = 'tab=capability-posture&view=isms-metrics&status=completed&team=' + TEAM
    expect(list(analytics)).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('tab=evidence&status=in_progress&q=cloudtrail&scope=all')).toEqual(DEFAULT_TASK_LIST_STATE)
    // `view` is the evidence and analytics tabs' own literal too.
    expect(list('tab=evidence&view=board')).toEqual(DEFAULT_TASK_LIST_STATE)
    expect(list('status=in_progress')).toEqual(DEFAULT_TASK_LIST_STATE)
  })
})

describe('writing the task list state', () => {
  it('round-trips each setting on its own', () => {
    const cases: Partial<TaskListState>[] = [
      { scope: 'all' },
      { view: 'board' },
      { status: 'not_started' },
      { status: 'in_progress' },
      { status: 'completed' },
      { status: 'wont_do' },
      { type: 'feasibility' },
      { type: 'measurement' },
      { team: TEAM },
      { sort: 'due' },
      { sort: 'team', dir: 'desc' },
      { sort: 'evidence', dir: 'asc' },
      { search: 'cloudtrail export' },
    ]
    for (const over of cases) {
      const written = withTaskList('tab=tasks', state(over))
      expect(list(written), JSON.stringify(over)).toEqual(state(over))
    }
  })

  it('round-trips everything at once', () => {
    const full: TaskListState = {
      view: 'board', scope: 'all', status: 'in_progress', type: 'review', team: TEAM, sort: 'priority', dir: 'desc', search: 'q4 sign off',
    }
    expect(list(withTaskList('tab=tasks', full))).toEqual(full)
  })

  it('leaves every default out of the URL', () => {
    expect(withTaskList('tab=tasks', DEFAULT_TASK_LIST_STATE)).toBe('tab=tasks')
    // Back to the defaults after a full state: the address is the bare tab again.
    const full = withTaskList('tab=tasks', state({ view: 'board', scope: 'all', status: 'completed', team: TEAM, sort: 'due', dir: 'desc', search: 'x' }))
    expect(withTaskList(full, DEFAULT_TASK_LIST_STATE)).toBe('tab=tasks')
  })

  it('writes no direction without a sort, and no blank search', () => {
    expect(withTaskList('tab=tasks', state({ dir: 'desc' }))).toBe('tab=tasks')
    expect(withTaskList('tab=tasks', state({ search: '   ' }))).toBe('tab=tasks')
    expect(withTaskList('tab=tasks', state({ sort: 'due', dir: 'asc' }))).toBe('tab=tasks&sort=due')
    expect(withTaskList('tab=tasks', state({ view: 'list' }))).toBe('tab=tasks')
    expect(withTaskList('tab=tasks', state({ view: 'board' }))).toBe('tab=tasks&view=board')
  })

  it('keeps an open task and unrelated session params', () => {
    const written = withTaskList(`tab=tasks&task=${TASK}&invite_type=team`, state({ status: 'completed' }))
    expect(readAppLocation(written).taskItem).toBe(TASK)
    expect(new URLSearchParams(written).get('invite_type')).toBe('team')
    expect(list(written).status).toBe('completed')
  })

  it('arriving from another tab, drops what that tab owned', () => {
    const written = withTaskList('tab=evidence&view=workspace&item=E-GOV-01', state({ scope: 'all' }))
    expect(keys(written)).toEqual(['scope', 'tab'])
    expect(readAppLocation(written).tab).toBe('tasks')
  })
})

describe('opening and closing a task', () => {
  const filtered = withTaskList('tab=tasks', {
    view: 'board', scope: 'all', status: 'in_progress', type: 'setup', team: TEAM, sort: 'due', dir: 'desc', search: 'export',
  })

  it('keeps the list state while a task is open, and after it closes', () => {
    const opened = withTaskItem(filtered, TASK)
    expect(readAppLocation(opened).taskItem).toBe(TASK)
    expect(list(opened)).toEqual(list(filtered))

    const closed = withTaskItem(opened, null)
    expect(readAppLocation(closed).taskItem).toBeNull()
    expect(list(closed)).toEqual(list(filtered))
    expect(closed).toBe(filtered)
  })

  it('from another tab, drops that tab’s params and lands on the default list', () => {
    const fromEvidence = withTaskItem('tab=evidence&view=workspace&item=E-GOV-01', TASK)
    expect(keys(fromEvidence)).toEqual(['tab', 'task'])
    expect(readAppLocation(fromEvidence).taskItem).toBe(TASK)

    // The ISMS dashboard's `status`/`team` are not the task list's and must not become its filters.
    const fromAnalytics = withTaskItem(`tab=capability-posture&view=isms-metrics&status=overdue&team=${TEAM}`, TASK)
    expect(keys(fromAnalytics)).toEqual(['tab', 'task'])
    expect(list(fromAnalytics)).toEqual(DEFAULT_TASK_LIST_STATE)
  })
})

describe('leaving the tasks tab', () => {
  it('takes every task list param and the open task with it', () => {
    const busy = withTaskItem(
      withTaskList('tab=tasks&invite_type=team', {
        view: 'board', scope: 'all', status: 'wont_do', type: 'issue', team: TEAM, sort: 'title', dir: 'desc', search: 'q',
      }),
      TASK
    )
    const left = withTab(busy, 'evidence')
    expect(keys(left)).toEqual(['invite_type', 'tab'])
    expect(readAppLocation(left).tab).toBe('evidence')
  })

  it('the tasks tab owns exactly the item, full and the eight list params', () => {
    expect([...(TAB_OWNED_PARAMS.tasks ?? [])].sort()).toEqual(
      ['dir', 'full', 'q', 'scope', 'sort', 'status', 'task', 'team', 'type', 'view'].sort()
    )
  })
})
