// SPDX-License-Identifier: AGPL-3.0-only
/**
 * taskModel — the one set of task rules the list, the task page and the forms share.
 *
 * The date tests set the browser's zone and clock together. Each zone switch is
 * checked (the `clockAt` guard), so a runtime that ignores `TZ` fails here
 * instead of passing every case in UTC, where most of these boundaries vanish.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  asksBeforeCompleting,
  checklistMark,
  checklistMarkLabel,
  countTasksByStatus,
  countTasksWithUncheckedSteps,
  dueText,
  formatTaskDate,
  formatTaskMoment,
  getDaysUntilDue,
  initialsOf,
  isTaskOverdue,
  personName,
  reopenedStatus,
  taskErrorMessage,
  taskMatchesSearch,
  uncheckedSteps,
  type SearchableTask,
} from '../taskModel'

/** Sets the browser's zone and clock. Node re-reads TZ when it is assigned; the check proves Date follows it. */
function clockAt(zone: string, utc: string) {
  vi.stubEnv('TZ', zone)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(utc))
  const hour = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(new Date())
  expect(new Date().getHours()).toBe(Number(hour))
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('getDaysUntilDue', () => {
  it('is 0 today, -1 yesterday and 1 tomorrow', () => {
    clockAt('Europe/London', '2026-12-04T12:00:00Z')
    expect(getDaysUntilDue('2026-12-04')).toBe(0)
    expect(getDaysUntilDue('2026-12-03')).toBe(-1)
    expect(getDaysUntilDue('2026-12-05')).toBe(1)
    expect(getDaysUntilDue('2026-12-31')).toBe(27)
  })

  it('counts from the viewer’s date, not UTC’s, just before local midnight', () => {
    // 23:30 on 3 Dec in New York is already 4 Dec in UTC.
    clockAt('America/New_York', '2026-12-04T04:30:00Z')
    expect(getDaysUntilDue('2026-12-03')).toBe(0)
    expect(getDaysUntilDue('2026-12-04')).toBe(1)
    expect(getDaysUntilDue('2026-12-02')).toBe(-1)
  })

  it('counts from the viewer’s date just after local midnight ahead of UTC', () => {
    // 00:30 on 4 Dec in Auckland is still 3 Dec in UTC.
    clockAt('Pacific/Auckland', '2026-12-03T11:30:00Z')
    expect(getDaysUntilDue('2026-12-04')).toBe(0)
    expect(getDaysUntilDue('2026-12-03')).toBe(-1)
  })

  it('reads only the date part of a timestamp', () => {
    clockAt('America/Los_Angeles', '2026-12-04T20:00:00Z')
    // 23:00 UTC on the 5th is the 5th as a due date, whatever the viewer's zone.
    expect(getDaysUntilDue('2026-12-05T23:00:00Z')).toBe(1)
  })

  it('counts whole days across the spring-forward change (a 23-hour day)', () => {
    // The UK clocks go forward at 01:00 UTC on 29 Mar 2026.
    clockAt('Europe/London', '2026-03-29T10:00:00Z')
    expect(getDaysUntilDue('2026-03-30')).toBe(1)
    expect(getDaysUntilDue('2026-04-05')).toBe(7)
    expect(getDaysUntilDue('2026-03-28')).toBe(-1)
  })

  it('counts whole days across the autumn change (a 25-hour day)', () => {
    // The UK clocks go back at 01:00 UTC on 25 Oct 2026; 00:30 UTC is 01:30 BST.
    clockAt('Europe/London', '2026-10-25T00:30:00Z')
    expect(getDaysUntilDue('2026-10-25')).toBe(0)
    expect(getDaysUntilDue('2026-10-26')).toBe(1)
    expect(getDaysUntilDue('2026-10-24')).toBe(-1)
    expect(getDaysUntilDue('2026-11-01')).toBe(7)
  })

  it('is NaN with no due date', () => {
    expect(getDaysUntilDue(null)).toBeNaN()
    expect(getDaysUntilDue(undefined)).toBeNaN()
    expect(getDaysUntilDue('')).toBeNaN()
  })
})

describe('isTaskOverdue', () => {
  it('is overdue only when open and due before today', () => {
    clockAt('Europe/London', '2026-12-04T12:00:00Z')
    expect(isTaskOverdue({ due_date: '2026-12-03', status: 'not_started' })).toBe(true)
    expect(isTaskOverdue({ due_date: '2026-12-03', status: 'in_progress' })).toBe(true)
    expect(isTaskOverdue({ due_date: '2026-12-04', status: 'not_started' })).toBe(false)
    expect(isTaskOverdue({ due_date: '2026-12-05', status: 'not_started' })).toBe(false)
  })

  it('never calls a closed task overdue', () => {
    clockAt('Europe/London', '2026-12-04T12:00:00Z')
    expect(isTaskOverdue({ due_date: '2021-01-01', status: 'completed' })).toBe(false)
    expect(isTaskOverdue({ due_date: '2021-01-01', status: 'wont_do' })).toBe(false)
  })

  it('never calls a task with no date overdue', () => {
    expect(isTaskOverdue({ due_date: null, status: 'not_started' })).toBe(false)
    expect(isTaskOverdue({ status: 'in_progress' })).toBe(false)
  })
})

describe('dueText', () => {
  it('words each distance the way a person would say it', () => {
    expect(dueText(-1, false)).toEqual({ text: '1 day overdue', tone: 'overdue' })
    expect(dueText(-2, false)).toEqual({ text: '2 days overdue', tone: 'overdue' })
    expect(dueText(0, false)).toEqual({ text: 'Due today', tone: 'soon' })
    expect(dueText(1, false)).toEqual({ text: 'Due tomorrow', tone: 'soon' })
    expect(dueText(5, false)).toEqual({ text: 'Due in 5 days', tone: 'soon' })
    expect(dueText(7, false)).toEqual({ text: 'Due in 7 days', tone: 'soon' })
    expect(dueText(8, false)).toEqual({ text: 'Due in 8 days', tone: 'later' })
  })

  it('never says "1 days" or "0 days"', () => {
    for (let d = -400; d <= 400; d += 1) {
      const { text } = dueText(d, false)
      expect(text).not.toMatch(/\b1 days\b/)
      expect(text).not.toMatch(/\b0 days?\b/)
    }
  })

  it('says nothing for a closed task or a task with no date', () => {
    expect(dueText(-3, true)).toEqual({ text: '', tone: 'none' })
    expect(dueText(4, true)).toEqual({ text: '', tone: 'none' })
    expect(dueText(Number.NaN, false)).toEqual({ text: '', tone: 'none' })
  })
})

describe('taskMatchesSearch', () => {
  const task: SearchableTask = {
    title: 'Export the CloudTrail logs',
    description: 'Monthly, from the security account',
    evidence_id: 'E-MON-01',
    status: 'wont_do',
    priority: 'critical',
    task_type: 'documentation',
  }

  it('finds the task by title, description and evidence id, ignoring case', () => {
    expect(taskMatchesSearch(task, 'cloudtrail')).toBe(true)
    expect(taskMatchesSearch(task, 'MONTHLY')).toBe(true)
    expect(taskMatchesSearch(task, 'e-mon-01')).toBe(true)
  })

  it('finds the task by the status, priority and type as they are shown', () => {
    expect(taskMatchesSearch(task, "won't do")).toBe(true)
    expect(taskMatchesSearch(task, 'critical')).toBe(true)
    expect(taskMatchesSearch(task, 'documentation')).toBe(true)
    expect(taskMatchesSearch({ ...task, status: 'in_progress' }, 'in progress')).toBe(true)
  })

  it('finds the task by its short id, in full or by its digits', () => {
    const numbered = { ...task, display_id: 'TSK-0142' }
    expect(taskMatchesSearch(numbered, 'TSK-0142')).toBe(true)
    expect(taskMatchesSearch(numbered, 'tsk-0142')).toBe(true)
    expect(taskMatchesSearch(numbered, '0142')).toBe(true)
    expect(taskMatchesSearch(numbered, 'TSK-0143')).toBe(false)
    // A task that came without an id is not found by one.
    expect(taskMatchesSearch(task, 'TSK-0142')).toBe(false)
    expect(taskMatchesSearch({ ...task, display_id: null }, 'tsk')).toBe(false)
  })

  it('finds the task by its owning team’s name', () => {
    expect(taskMatchesSearch(task, 'security operations', 'Security Operations')).toBe(true)
    expect(taskMatchesSearch(task, 'grc', 'Security Operations')).toBe(false)
  })

  it('needs every word to match somewhere', () => {
    expect(taskMatchesSearch(task, 'cloudtrail critical')).toBe(true)
    expect(taskMatchesSearch(task, 'cloudtrail low')).toBe(false)
    expect(taskMatchesSearch(task, '  export   E-MON-01  ')).toBe(true)
  })

  it('matches everything on a blank query', () => {
    expect(taskMatchesSearch(task, '')).toBe(true)
    expect(taskMatchesSearch(task, '   ')).toBe(true)
  })

  it('copes with missing optional fields', () => {
    const bare: SearchableTask = { status: 'not_started', task_type: 'review' }
    expect(taskMatchesSearch(bare, 'review not started')).toBe(true)
    expect(taskMatchesSearch(bare, 'null')).toBe(false)
  })
})

describe('countTasksByStatus', () => {
  it('sums the four status counts to the total and counts only open, past-due tasks as overdue', () => {
    clockAt('Europe/London', '2026-12-04T12:00:00Z')
    const rows = [
      { status: 'not_started', due_date: '2026-12-01' }, // overdue
      { status: 'not_started', due_date: '2026-12-04' }, // due today: not overdue
      { status: 'in_progress', due_date: '2026-11-30' }, // overdue
      { status: 'in_progress', due_date: null },
      { status: 'completed', due_date: '2026-11-01' }, // closed: never overdue
      { status: 'wont_do', due_date: '2026-11-01' }, // closed: never overdue
      { status: 'completed', due_date: '2026-12-10' },
    ]
    const counts = countTasksByStatus(rows)

    expect(counts).toEqual({
      total: 7,
      not_started: 2,
      in_progress: 2,
      completed: 2,
      wont_do: 1,
      overdue: 2,
    })
    expect(counts.not_started + counts.in_progress + counts.completed + counts.wont_do).toBe(counts.total)
  })

  it('is all zeros for no tasks', () => {
    expect(countTasksByStatus([])).toEqual({
      total: 0, not_started: 0, in_progress: 0, completed: 0, wont_do: 0, overdue: 0,
    })
  })
})

describe('reopenedStatus', () => {
  it('resumes finished work and restarts work never begun', () => {
    expect(reopenedStatus('completed')).toBe('in_progress')
    expect(reopenedStatus('wont_do')).toBe('not_started')
  })
})

describe('taskErrorMessage', () => {
  const FALLBACK = 'The task could not be saved.'

  it('keeps the API’s own words', () => {
    expect(taskErrorMessage(new Error('Evidence tracking not found'), FALLBACK)).toBe('Evidence tracking not found')
    const unprocessable = Object.assign(new Error('Title is too long'), { status: 422 })
    expect(taskErrorMessage(unprocessable, FALLBACK)).toBe('Title is too long')
  })

  it('replaces a bare status line with the fallback', () => {
    expect(taskErrorMessage(new Error('API Error: 500 Internal Server Error'), FALLBACK)).toBe(FALLBACK)
    expect(taskErrorMessage(new Error('API Error: 502'), FALLBACK)).toBe(FALLBACK)
  })

  it('says the person lacks permission on a 403, whatever the message', () => {
    const forbidden = Object.assign(new Error('Forbidden'), { status: 403 })
    expect(taskErrorMessage(forbidden, FALLBACK)).toBe(
      'You do not have permission to change tasks in this organisation.'
    )
  })

  it('falls back on anything that is not an Error with words in it', () => {
    expect(taskErrorMessage(new Error('   '), FALLBACK)).toBe(FALLBACK)
    expect(taskErrorMessage('boom', FALLBACK)).toBe(FALLBACK)
    expect(taskErrorMessage(null, FALLBACK)).toBe(FALLBACK)
    expect(taskErrorMessage(undefined, FALLBACK)).toBe(FALLBACK)
  })
})

describe('formatTaskDate', () => {
  it('prints a calendar date in the app’s short style', () => {
    expect(formatTaskDate('2026-12-04')).toBe('Dec 4, 2026')
    expect(formatTaskDate('2027-01-31')).toBe('Jan 31, 2027')
  })

  it('never moves the date a day in a zone behind UTC', () => {
    clockAt('America/Los_Angeles', '2026-12-04T20:00:00Z')
    expect(formatTaskDate('2026-12-04')).toBe('Dec 4, 2026')
    expect(formatTaskDate('2026-12-04T00:00:00Z')).toBe('Dec 4, 2026')
  })

  it('prints a dash for no date and returns anything unreadable as it came', () => {
    expect(formatTaskDate(null)).toBe('—')
    expect(formatTaskDate(undefined)).toBe('—')
    expect(formatTaskDate('')).toBe('—')
    expect(formatTaskDate('soon')).toBe('soon')
  })
})

describe('formatTaskMoment', () => {
  it('prints the day a moment fell on where the reader is, not the UTC day', () => {
    clockAt('America/New_York', '2026-12-05T12:00:00Z')
    expect(formatTaskMoment('2026-12-05T02:00:00Z')).toBe('Dec 4, 2026')
    clockAt('Europe/London', '2026-12-05T12:00:00Z')
    expect(formatTaskMoment('2026-12-05T02:00:00Z')).toBe('Dec 5, 2026')
  })

  it('prints a dash for no value and returns anything unreadable as it came', () => {
    expect(formatTaskMoment(null)).toBe('—')
    expect(formatTaskMoment('')).toBe('—')
    expect(formatTaskMoment('soon')).toBe('soon')
  })
})

describe('a person on a task', () => {
  it('is shown by display name, then by email, and is empty when there is nobody', () => {
    expect(personName({ display_name: 'Ada Lovelace', email: 'ada@example.invalid' })).toBe('Ada Lovelace')
    expect(personName({ display_name: '', email: 'ada@example.invalid' })).toBe('ada@example.invalid')
    expect(personName(null)).toBe('')
    expect(personName(undefined)).toBe('')
  })

  it('has up to two initials, from a name or from the part of an email before the @', () => {
    expect(initialsOf('Ada Lovelace')).toBe('AL')
    expect(initialsOf('Ada King Lovelace')).toBe('AL')
    expect(initialsOf('ada')).toBe('A')
    expect(initialsOf('ada.lovelace@example.invalid')).toBe('AL')
    expect(initialsOf('')).toBe('?')
  })

  it('is found by the search, by any part of the name', () => {
    const task = {
      title: 'Collect logs', status: 'not_started', task_type: 'collection',
      assigned_user: { display_name: 'Grace Hopper', email: 'grace@example.invalid' },
    }
    expect(taskMatchesSearch(task, 'grace')).toBe(true)
    expect(taskMatchesSearch(task, 'hopper logs')).toBe(true)
    expect(taskMatchesSearch(task, 'ada')).toBe(false)
    // A task with nobody named is not found by a person's name, and still by everything else.
    expect(taskMatchesSearch({ ...task, assigned_user: null }, 'grace')).toBe(false)
    expect(taskMatchesSearch({ ...task, assigned_user: null }, 'collect')).toBe(true)
  })
})

describe('checklist steps', () => {
  it('counts the steps not ticked, never below none', () => {
    expect(uncheckedSteps({ checklist_total: 5, checklist_done: 2 })).toBe(3)
    expect(uncheckedSteps({})).toBe(0)
    expect(uncheckedSteps({ checklist_total: null, checklist_done: null })).toBe(0)
    expect(uncheckedSteps({ checklist_total: 2, checklist_done: 4 })).toBe(0)
  })

  it('marks a task with steps as "2/5", and a task with none not at all', () => {
    expect(checklistMark({ checklist_total: 5, checklist_done: 2 })).toBe('2/5')
    expect(checklistMark({ checklist_total: 3, checklist_done: 3 })).toBe('3/3')
    expect(checklistMark({ checklist_total: 0, checklist_done: 0 })).toBeNull()
    expect(checklistMark({})).toBeNull()
    expect(checklistMark({ checklist_total: 2, checklist_done: 9 })).toBe('2/2')
  })

  it('says what the mark means', () => {
    expect(checklistMarkLabel({ checklist_total: 5, checklist_done: 2 })).toBe('2 of 5 steps done')
    expect(checklistMarkLabel({ checklist_total: 1, checklist_done: 0 })).toBe('0 of 1 step done')
  })

  it('asks before completing only a move to completed, of an open task, with a step unticked', () => {
    const open = { status: 'in_progress', checklist_total: 3, checklist_done: 1 }
    expect(asksBeforeCompleting(open, 'completed')).toBe(true)
    // Won't do never asks: a task closed undone has no steps to finish.
    expect(asksBeforeCompleting(open, 'wont_do')).toBe(false)
    expect(asksBeforeCompleting(open, 'not_started')).toBe(false)
    expect(asksBeforeCompleting({ ...open, checklist_done: 3 }, 'completed')).toBe(false)
    expect(asksBeforeCompleting({ status: 'not_started' }, 'completed')).toBe(false)
    expect(asksBeforeCompleting({ ...open, status: 'completed' }, 'completed')).toBe(false)
  })

  it('counts, of tasks completed together, those with a step unticked', () => {
    expect(countTasksWithUncheckedSteps([
      { status: 'in_progress', checklist_total: 3, checklist_done: 1 },
      { status: 'not_started', checklist_total: 2, checklist_done: 2 },
      { status: 'not_started' },
      { status: 'completed', checklist_total: 4, checklist_done: 0 },
      // Closed as won't do, and now being completed: its unticked step is asked about too.
      { status: 'wont_do', checklist_total: 1, checklist_done: 0 },
    ])).toBe(2) // the in-progress task and the won't-do one
  })
})
