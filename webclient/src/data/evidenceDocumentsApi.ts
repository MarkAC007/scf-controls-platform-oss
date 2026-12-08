// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generated documents linked to evidence items, from both ends.
 *
 * A link carries no status of its own: each read returns the document's
 * lifecycle status as it is now.
 */
import { apiFetch } from './apiClient'
import type { LifecycleStatus } from './documentsApi'

/** How a link was made: by hand, from a suggestion, or carried from the retired control link. */
export type LinkSource = 'manual' | 'suggested' | 'migrated'

export interface LinkedDocument {
  document_id: string
  title: string
  document_type: string
  lifecycle_status: LifecycleStatus
  domain_id: string
  generation_version: number
  updated_at: string | null
  source: LinkSource
  linked_at: string | null
  linked_by_user_id: string | null
  linked_by_name: string | null
}

export interface EvidenceDocuments {
  evidence_id: string
  /** The evidence item's tracking record; null means nothing can be linked yet. */
  tracking_id: string | null
  documents: LinkedDocument[]
}

export interface LinkedEvidence {
  evidence_id: string
  tracking_id: string
  title: string | null
  source: LinkSource
  linked_at: string | null
}

export interface DocumentEvidence {
  document_id: string
  evidence: LinkedEvidence[]
}

const evidencePath = (orgId: string, evidenceId: string) =>
  `/organizations/${orgId}/evidence/${encodeURIComponent(evidenceId)}/documents`

export function getEvidenceDocuments(orgId: string, evidenceId: string): Promise<EvidenceDocuments> {
  return apiFetch<EvidenceDocuments>(evidencePath(orgId, evidenceId))
}

/** Replace the linked set (editor and above). Any document type, any status. */
export function setEvidenceDocuments(
  orgId: string,
  evidenceId: string,
  documentIds: string[],
): Promise<EvidenceDocuments> {
  return apiFetch<EvidenceDocuments>(evidencePath(orgId, evidenceId), {
    method: 'PUT',
    body: JSON.stringify({ document_ids: documentIds }),
  })
}

export function getDocumentEvidence(orgId: string, documentId: string): Promise<DocumentEvidence> {
  return apiFetch<DocumentEvidence>(`/organizations/${orgId}/documents/${documentId}/evidence`)
}

/** A document the matching rule suggests for one evidence item. */
export interface SuggestedDocument {
  document_id: string
  title: string
  document_type: string
  lifecycle_status: LifecycleStatus
  domain_id: string
  generation_version: number
  updated_at: string | null
  /** The controls the document and the evidence item have in common. */
  shared_controls: string[]
}

export interface EvidenceDocumentSuggestions {
  evidence_id: string
  tracking_id: string | null
  suggestions: SuggestedDocument[]
}

/** A tracked evidence item the matching rule suggests for one document. */
export interface SuggestedEvidence {
  evidence_id: string
  tracking_id: string
  title: string | null
  shared_controls: string[]
}

export interface DocumentEvidenceSuggestions {
  document_id: string
  /** Why the document is never suggested: no scope key, or built from over half the scope. */
  excluded_reason: 'no_scope_key' | 'superseded' | 'too_broad' | null
  control_count: number
  suggestions: SuggestedEvidence[]
}

export function getEvidenceDocumentSuggestions(
  orgId: string,
  evidenceId: string,
): Promise<EvidenceDocumentSuggestions> {
  return apiFetch<EvidenceDocumentSuggestions>(`${evidencePath(orgId, evidenceId)}/suggestions`)
}

export function getDocumentEvidenceSuggestions(
  orgId: string,
  documentId: string,
): Promise<DocumentEvidenceSuggestions> {
  return apiFetch<DocumentEvidenceSuggestions>(
    `/organizations/${orgId}/documents/${documentId}/evidence/suggestions`,
  )
}

/** Link one document to several evidence items as confirmed suggestions. Adds only. */
export function linkDocumentEvidence(
  orgId: string,
  documentId: string,
  evidenceIds: string[],
): Promise<DocumentEvidence> {
  return apiFetch<DocumentEvidence>(`/organizations/${orgId}/documents/${documentId}/evidence`, {
    method: 'POST',
    body: JSON.stringify({ evidence_ids: evidenceIds }),
  })
}

export const LINK_SOURCE_LABELS: Record<LinkSource, string> = {
  manual: 'linked by hand',
  suggested: 'linked from a suggestion',
  migrated: 'carried from the control',
}

/** One document type, as a row names it. */
export const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  soa: 'Statement of Applicability',
  isms: 'ISMS core',
  policy: 'Policy',
  standard: 'Standard',
  procedure: 'Procedure',
  plan: 'Plan',
  register: 'Register',
  report: 'Report',
}

/** Group headings in the picker, in the library's order and words. */
export const DOCUMENT_TYPE_GROUPS: ReadonlyArray<[string, string]> = [
  ['soa', 'Statement of Applicability'],
  ['isms', 'ISMS Core (ISO/IEC 27001)'],
  ['policy', 'Policies'],
  ['standard', 'Standards'],
  ['procedure', 'Procedures'],
  ['plan', 'Plans'],
  ['register', 'Registers'],
  ['report', 'Reports'],
]
