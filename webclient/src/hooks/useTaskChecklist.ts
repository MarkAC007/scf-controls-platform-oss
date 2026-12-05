// SPDX-License-Identifier: AGPL-3.0-only
/**
 * useTaskChecklist — one task's checklist steps, read and changed.
 *
 * Viewers may read; editors and admins add, tick, untick, reword and remove.
 * The API enforces the role either way.
 *
 * A tick shows at once. If the API refuses it, the steps are read again so the
 * page shows what the server has, not what was hoped for; if that read fails
 * too, the step goes back to how it was. Every refusal is reported as `error`
 * for the page to show; nothing fails quietly.
 *
 * Completing a task with steps unticked is allowed (decided 2026-12-04); the
 * screens ask first. This hook only keeps the steps.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { apiClient } from '../data/apiClient'
import { taskErrorMessage } from '../data/taskModel'

export interface ChecklistItem {
  id: string
  task_id: string
  position: number
  text: string
  done: boolean
  done_by_user_id?: string | null
  done_by_name?: string | null
  done_at?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export interface TaskChecklistState {
  items: ChecklistItem[]
  /** True once the first read has answered, either way. */
  loaded: boolean
  /** True when the first read failed: the steps are unknown, not absent. */
  loadFailed: boolean
  /** What the last refused change said, until the next change or `clearError`. */
  error: string | null
  /** A change in flight: add, reword or remove (a tick does not block the others). */
  busy: boolean
  clearError: () => void
  /** Resolves true when the step was added. */
  add: (text: string) => Promise<boolean>
  setDone: (item: ChecklistItem, done: boolean) => Promise<boolean>
  rename: (item: ChecklistItem, text: string) => Promise<boolean>
  remove: (item: ChecklistItem) => Promise<boolean>
}

const byPosition = (a: ChecklistItem, b: ChecklistItem) => a.position - b.position

export function useTaskChecklist(taskId: string | null | undefined): TaskChecklistState {
  const [items, setItems] = useState<ChecklistItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // The task the answers belong to: an answer for the previous task is dropped.
  const current = useRef(taskId)
  current.current = taskId

  const path = taskId ? `/evidence-tasks/${taskId}/checklist` : null

  const read = useCallback(async (): Promise<ChecklistItem[] | null> => {
    if (!path) return null
    const rows = await apiClient.get<ChecklistItem[]>(path)
    return Array.isArray(rows) ? [...rows].sort(byPosition) : []
  }, [path])

  useEffect(() => {
    setItems([])
    setLoaded(false)
    setLoadFailed(false)
    setError(null)
    if (!taskId) return
    let cancelled = false
    read()
      .then(rows => {
        if (cancelled) return
        setItems(rows ?? [])
        setLoaded(true)
      })
      .catch(err => {
        console.error('Failed to load the checklist:', err)
        if (cancelled) return
        setLoadFailed(true)
        setLoaded(true)
      })
    return () => { cancelled = true }
  }, [taskId, read])

  const clearError = useCallback(() => setError(null), [])

  const add = useCallback(async (text: string): Promise<boolean> => {
    if (!path) return false
    const forTask = taskId
    setBusy(true)
    setError(null)
    try {
      const created = await apiClient.post<ChecklistItem>(path, { text })
      if (current.current !== forTask) return false
      setItems(prev => [...prev, created].sort(byPosition))
      return true
    } catch (err) {
      console.error('Failed to add a checklist step:', err)
      if (current.current === forTask) setError(taskErrorMessage(err, 'The step could not be added.'))
      return false
    } finally {
      setBusy(false)
    }
  }, [path, taskId])

  const replace = (saved: ChecklistItem) =>
    setItems(prev => prev.map(row => (row.id === saved.id ? saved : row)))

  const setDone = useCallback(async (item: ChecklistItem, done: boolean): Promise<boolean> => {
    if (!path) return false
    const forTask = taskId
    setError(null)
    // Shown at once; the answer replaces it.
    setItems(prev => prev.map(row => (row.id === item.id ? { ...row, done } : row)))
    try {
      const saved = await apiClient.patch<ChecklistItem>(`${path}/${item.id}`, { done })
      if (current.current === forTask) replace(saved)
      return true
    } catch (err) {
      console.error('Failed to tick a checklist step:', err)
      if (current.current !== forTask) return false
      setError(taskErrorMessage(err, done ? 'The step could not be ticked.' : 'The step could not be unticked.'))
      // What the server has, not what was hoped for.
      try {
        const rows = await read()
        if (current.current === forTask && rows) setItems(rows)
      } catch {
        if (current.current === forTask) {
          setItems(prev => prev.map(row => (row.id === item.id ? { ...row, done: item.done } : row)))
        }
      }
      return false
    }
  }, [path, taskId, read])

  const rename = useCallback(async (item: ChecklistItem, text: string): Promise<boolean> => {
    if (!path) return false
    const forTask = taskId
    setBusy(true)
    setError(null)
    try {
      const saved = await apiClient.patch<ChecklistItem>(`${path}/${item.id}`, { text })
      if (current.current === forTask) replace(saved)
      return true
    } catch (err) {
      console.error('Failed to reword a checklist step:', err)
      if (current.current === forTask) setError(taskErrorMessage(err, 'The step could not be changed.'))
      return false
    } finally {
      setBusy(false)
    }
  }, [path, taskId])

  const remove = useCallback(async (item: ChecklistItem): Promise<boolean> => {
    if (!path) return false
    const forTask = taskId
    setBusy(true)
    setError(null)
    try {
      await apiClient.delete(`${path}/${item.id}`)
      if (current.current === forTask) setItems(prev => prev.filter(row => row.id !== item.id))
      return true
    } catch (err) {
      console.error('Failed to remove a checklist step:', err)
      if (current.current === forTask) setError(taskErrorMessage(err, 'The step could not be removed.'))
      return false
    } finally {
      setBusy(false)
    }
  }, [path, taskId])

  return { items, loaded, loadFailed, error, busy, clearError, add, setDone, rename, remove }
}

export default useTaskChecklist
