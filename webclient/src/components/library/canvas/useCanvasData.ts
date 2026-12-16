// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Everything the canvas reads, joined once.
 *
 * The catalogue (controls and evidence requests) is already in the browser and
 * arrives as props. The organisation's side comes from three reads: the canvas
 * record (scope, status, teams, collection), evidence freshness (owned by
 * `/evidence-health`), and the saved views. The join runs in `buildModel`,
 * memoised on its inputs, so filtering never re-joins.
 */
import { useCallback, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { EnrichedControl, ERLFile, FrameworkNameMap } from '../../../types'
import {
  getEvidenceHealth,
  getLibraryCanvas,
  listLibraryViews,
  type LibrarySavedView,
} from '../../../data/apiClient'
import { getCatalogStatusExtended } from '../../../data/catalogUpgradeApi'
import { buildModel, type CanvasModel } from './canvasModel'

export const libraryCanvasKey = (orgId: string) => ['library-canvas', orgId] as const
export const libraryViewsKey = (orgId: string) => ['library-views', orgId] as const
export const libraryCanvasHealthKey = (orgId: string) => ['library-canvas-health', orgId] as const

export interface CanvasData {
  model: CanvasModel | null
  views: LibrarySavedView[]
  /** The canvas record and the saved views have both answered (or failed). */
  ready: boolean
  /** The canvas record could not be read: nothing to show. */
  error: boolean
  /** Freshness could not be read: every item reads "Not tracked". */
  healthError: boolean
  /** The SCF release the catalogue came from, when known. */
  catalogVersion: string | null
  refresh: () => Promise<void>
}

export function useCanvasData(
  orgId: string,
  controls: EnrichedControl[],
  erlData: ERLFile | undefined,
  frameworkNames: FrameworkNameMap,
): CanvasData {
  const queryClient = useQueryClient()
  const enabled = Boolean(orgId)

  const canvas = useQuery({
    queryKey: libraryCanvasKey(orgId),
    queryFn: () => getLibraryCanvas(orgId),
    enabled,
    staleTime: 60 * 1000,
    // The canvas is taken off the page while a control or the list is open, and
    // either can change what it shows: read again each time it comes back.
    refetchOnMount: 'always',
  })
  const health = useQuery({
    queryKey: libraryCanvasHealthKey(orgId),
    queryFn: () => getEvidenceHealth(orgId),
    enabled,
    staleTime: 60 * 1000,
  })
  const views = useQuery({
    queryKey: libraryViewsKey(orgId),
    queryFn: () => listLibraryViews(orgId),
    enabled,
    staleTime: 60 * 1000,
  })
  // The sidebar's own key: the version chip already holds this answer.
  const catalogStatus = useQuery({
    queryKey: ['catalog-status-sidebar'],
    queryFn: getCatalogStatusExtended,
    staleTime: 10 * 60 * 1000,
    retry: false,
  })

  const model = useMemo(
    () => (canvas.data && controls.length
      ? buildModel({ controls, erl: erlData, canvas: canvas.data, health: health.data, frameworkNames })
      : null),
    [canvas.data, controls, erlData, frameworkNames, health.data],
  )

  const refresh = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: libraryCanvasKey(orgId) }),
      queryClient.invalidateQueries({ queryKey: libraryCanvasHealthKey(orgId) }),
      // The list and the control page hold the same records under their own keys.
      queryClient.invalidateQueries({
        predicate: (q) => typeof q.queryKey[0] === 'string' && q.queryKey[0].startsWith('scoped-controls') && q.queryKey[1] === orgId,
      }),
    ])
  }, [orgId, queryClient])

  const healthSettled = health.isSuccess || health.isError
  return {
    model,
    views: views.data ?? [],
    ready: Boolean(model) && healthSettled && (views.isSuccess || views.isError),
    error: canvas.isError,
    healthError: health.isError,
    catalogVersion: catalogStatus.data?.catalog_version ?? null,
    refresh,
  }
}
