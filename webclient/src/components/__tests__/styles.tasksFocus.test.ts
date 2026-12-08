// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Task Management: every control shows where keyboard focus is.
 *
 * Near its top, styles.css takes the outline off every focused input, select and textarea
 * (`input:focus { outline: none }`) and only recolours a bottom border instead. A native
 * checkbox draws no border, so a box without its own :focus-visible rule can be reached by
 * Tab and show nothing at all. Buttons keep the browser's ring only until some later rule
 * restyles them. So each control on the task list, the board and the task page carries its
 * own :focus-visible rule, and this file holds that: the rule must exist and must draw
 * something (an outline or a box-shadow that is not `none`), not merely be named.
 *
 * Source access: as in styles.filterRail.test.ts, the stylesheet is read through node:fs,
 * with the specifier built by concatenation because this tsconfig has no node types.
 */
import { beforeAll, describe, expect, it } from 'vitest'

type Rule = { selectors: string[]; body: string }
let RULES: Rule[] = []

beforeAll(async () => {
  const fs = await import('node' + ':fs')
  const css: string = fs.readFileSync('src/styles.css', 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '')
  // Innermost blocks only: a rule inside @media or @container is read with its own selector.
  RULES = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({
    selectors: m[1].split(',').map(s => s.trim().replace(/\s+/g, ' ')),
    body: m[2],
  }))
})

/** The ring a :focus-visible rule aimed at `target` draws, or null when none draws one. */
function ringFor(target: string): string | null {
  const focused = `${target}:focus-visible`
  for (const rule of RULES) {
    if (!rule.selectors.some(s => s === focused || s.endsWith(` ${focused}`))) continue
    const outline = rule.body.match(/(?:^|[;\s])outline\s*:\s*([^;]+)/)?.[1]?.trim()
    const shadow = rule.body.match(/(?:^|[;\s])box-shadow\s*:\s*([^;]+)/)?.[1]?.trim()
    if (outline && !/^(none|0)(\s|$)/.test(outline)) return outline
    if (shadow && shadow !== 'none') return shadow
  }
  return null
}

const CONTROLS: Array<[string, string]> = [
  // The list
  ['.work-list-check', 'the select box on a row and on a group'],
  ['.work-list-title-btn', 'a row title, which opens the task'],
  ['.tasks-evidence-link', 'the evidence item under a row title'],
  ['.tasks-status-select', 'the status in a row'],
  ['.work-list-group-toggle', 'a group heading that folds the group'],
  ['.work-list-group-more-btn', '"Show 25 more" and "Show all"'],
  ['.work-list-bulk-select', 'the status the bulk bar will set'],
  ['.work-list-bulk-btn', 'the bulk bar buttons'],
  ['.work-list-bulk-failures-close', 'closing the list of tasks a bulk change could not change'],
  ['.tasks-view-switch-btn', 'List and Board'],
  ['.tasks-new-btn', 'New task'],
  ['.tasks-sort-select', 'the sort field'],
  ['.tasks-sort-dir', 'the sort direction'],
  // The board
  ['.work-card-title', 'a card title, which opens the task'],
  ['.work-card-handle', 'the Move handle on a card'],
  ['.work-card-menu-item', 'a column in the Move menu'],
  ['.tasks-card-ref--link', 'the evidence item on a card'],
  ['.work-board-more', 'showing more cards in a column'],
  ['.work-board-fold', 'folding the open Won\'t do column'],
  ['.work-board-rail-btn', 'the Won\'t do rail'],
  // The task page
  ['.task-detail-breadcrumb-back', 'back to the list'],
  ['.task-detail-pager-btn', 'previous and next task'],
  ['.task-detail-page-ctas button', 'Mark completed, Won\'t do, Reopen and More'],
  ['.task-detail-more-item', 'an item in the More menu'],
  ['.task-detail-edit-btn', 'editing a field'],
]

describe('Task Management: every control shows keyboard focus', () => {
  it('reads the stylesheet', () => {
    expect(RULES.length).toBeGreaterThan(1000)
  })

  it.each(CONTROLS)('%s (%s) draws a focus ring', target => {
    expect(ringFor(target), `no :focus-visible rule draws a ring for ${target}`).not.toBeNull()
  })
})
