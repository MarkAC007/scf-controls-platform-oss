// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getDocumentEvidence,
  getDocumentEvidenceSuggestions,
  getEvidenceDocumentSuggestions,
  getEvidenceDocuments,
  linkDocumentEvidence,
  setEvidenceDocuments,
  type DocumentEvidence,
  type DocumentEvidenceSuggestions,
  type EvidenceDocumentSuggestions,
  type EvidenceDocuments,
} from '../data/evidenceDocumentsApi'

/*
 * Both lists are keyed under ['documents', orgId] so the document pages'
 * invalidations (a transition, an edit, a generation) refresh the statuses
 * they show, and a save here refreshes the document side.
 */

export const evidenceDocumentsKey = (orgId: string, evidenceId: string) =>
  ['documents', orgId, 'evidence-links', evidenceId] as const

export function useEvidenceDocuments(orgId: string | null | undefined, evidenceId: string) {
  return useQuery<EvidenceDocuments>({
    queryKey: evidenceDocumentsKey(orgId ?? '', evidenceId),
    queryFn: () => getEvidenceDocuments(orgId!, evidenceId),
    enabled: Boolean(orgId) && Boolean(evidenceId),
  })
}

export function useSetEvidenceDocuments(orgId: string, evidenceId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (documentIds: string[]) => setEvidenceDocuments(orgId, evidenceId, documentIds),
    onSuccess: (data) => {
      queryClient.setQueryData(evidenceDocumentsKey(orgId, evidenceId), data)
      void queryClient.invalidateQueries({ queryKey: ['documents', orgId, 'linked-evidence'] })
      void queryClient.invalidateQueries({ queryKey: ['documents', orgId, 'link-suggestions'] })
    },
  })
}

export function useDocumentEvidence(orgId: string, documentId: string) {
  return useQuery<DocumentEvidence>({
    queryKey: ['documents', orgId, 'linked-evidence', documentId],
    queryFn: () => getDocumentEvidence(orgId, documentId),
    enabled: Boolean(orgId) && Boolean(documentId),
  })
}

/* Suggestions are worked out on every read, so a link made anywhere refreshes both ends. */

export function useEvidenceDocumentSuggestions(orgId: string | null | undefined, evidenceId: string) {
  return useQuery<EvidenceDocumentSuggestions>({
    queryKey: ['documents', orgId ?? '', 'link-suggestions', 'evidence', evidenceId],
    queryFn: () => getEvidenceDocumentSuggestions(orgId!, evidenceId),
    enabled: Boolean(orgId) && Boolean(evidenceId),
  })
}

export function useDocumentEvidenceSuggestions(orgId: string, documentId: string, enabled = true) {
  return useQuery<DocumentEvidenceSuggestions>({
    queryKey: ['documents', orgId, 'link-suggestions', 'document', documentId],
    queryFn: () => getDocumentEvidenceSuggestions(orgId, documentId),
    enabled: enabled && Boolean(orgId) && Boolean(documentId),
  })
}

/** Confirm suggestions: link one document to the given evidence items (source "suggested"). */
export function useLinkDocumentEvidence(orgId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ documentId, evidenceIds }: { documentId: string; evidenceIds: string[] }) =>
      linkDocumentEvidence(orgId, documentId, evidenceIds),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['documents', orgId, 'evidence-links'] })
      void queryClient.invalidateQueries({ queryKey: ['documents', orgId, 'linked-evidence'] })
      void queryClient.invalidateQueries({ queryKey: ['documents', orgId, 'link-suggestions'] })
    },
  })
}
