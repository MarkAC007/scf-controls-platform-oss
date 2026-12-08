// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Document Generation API client.
 *
 * Follows the catalogUpgradeApi.ts pattern: a small fetch wrapper sharing
 * token resolution with apiClient.ts via ./authToken, with one OIDC
 * refresh-and-retry on 401.
 *
 * Every route is organisation-scoped. The backend resolves the organisation
 * from the caller's membership rather than from the path, so the id here
 * selects which of the caller's organisations to act on — it is not the
 * authorisation.
 */

import { getAuthToken, refreshOidcToken, OIDC_ENABLED } from './authToken'

const API_BASE_URL = '/api'

// ─── Types ───────────────────────────────────────────────────────────────

export type LifecycleStatus = 'draft' | 'in_review' | 'approved' | 'published'

// Named rather than inlined at each call site: the union used to be repeated
// in the API function and in the reader, so adding a format could leave one of
// them half-wired.
export type ExportFormat = 'md' | 'pdf' | 'docx'

export type SectionStatus =
  | 'unchanged'
  | 'updated'
  | 'human_preserved'
  | 'conflict'
  | 'new'
  | 'pending_retirement'

export interface GeneratorInfo {
  name: string
  display_name: string
  tier: number
  document_type: string
  is_derivative: boolean
  domain_scoped: boolean
  description: string
}

/** A domain the org can generate a domain-scoped document for. */
export interface GeneratableDomain {
  identifier: string
  name: string
  control_count: number
}

export interface DocumentSummary {
  id: string
  generator_name: string
  document_type: string
  domain_id: string
  title: string
  lifecycle_status: LifecycleStatus
  tier: number
  is_derivative: boolean
  generation_version: number
  catalog_version: string | null
  section_count: number
  conflict_count: number
  edited_count: number
  updated_at: string | null
  /**
   * Sections whose controls have left scope and are awaiting a deliberate
   * retire-or-keep decision. Optional because the field landed after the first
   * release of this client: an older backend simply omits it, and every reader
   * of it must treat `undefined` as "not reported" rather than as zero.
   */
  pending_retirement_count?: number
  /** The document no longer matches the scope it was generated against. */
  is_stale?: boolean
  /** Why it is stale, in words fit to show a reader. Null when it is not. */
  stale_reason?: string | null
  /** 'domain' | 'bundle' | 'topic', or '' for an organisation-level document. */
  scope_kind?: ScopeKind | ''
  /** Domains the document covered when it was generated. */
  scope_domains?: string[]
  /**
   * Produced under a document profile the organisation no longer uses. Kept,
   * readable and exportable, but no longer its current document.
   */
  superseded?: boolean
  /** For a superseded document: the structure that superseded it. */
  superseded_under?: string | null
  /** For a superseded document: the current documents that now cover it. */
  superseded_by?: PreviewScope[]
  /**
   * Whether the delete route would accept this document. Only the library
   * list reports it; `undefined` (an older backend, or the detail read) means
   * "not reported", and delete is then not offered.
   */
  can_delete?: boolean
  /** Why it cannot be deleted, in words fit to show. Null when it can. */
  delete_blocked_reason?: string | null
}

export interface PreviewScope {
  key: string
  title: string
}

export interface PreviewProcedure extends PreviewScope {
  document_id?: string | null
  lifecycle_status?: string | null
  /** Superseded entries: the target structure's procedures that take over. */
  replaced_by: PreviewScope[]
  /** Created entries: stored procedures whose text the first draft starts from. */
  seeded_from: PreviewScope[]
  /** Kept entries: superseded today, current again under the target. */
  restored: boolean
}

/** What switching to another document structure does to stored documents. */
export interface ProfilePreview {
  current: PreviewScope
  target: PreviewScope
  procedures: {
    superseded: PreviewProcedure[]
    created: PreviewProcedure[]
    kept: PreviewProcedure[]
  }
  counts: Record<string, { superseded: number; signed_off: number }>
  superseded_total: number
  signed_off_total: number
}

export type ScopeKind = 'domain' | 'bundle' | 'topic'
export type ScopeMode = ScopeKind | 'none'

/** One document a profiled generator can produce under the current profile. */
export interface ScopeOption {
  key: string
  kind: ScopeKind
  title: string
  domains: string[]
  control_count: number
  /** A grouped procedure's member topic keys; empty or absent otherwise. */
  topics?: string[]
}

export interface DocumentScopes {
  profile: string
  fold_standards: boolean
  generators: Record<string, { mode: ScopeMode; scopes: ScopeOption[] }>
}

/** One document under the current profile and the in-scope controls it covers. */
export interface MapScope {
  key: string
  kind: string
  title: string
  domains: string[]
  controls: string[]
}

/**
 * Where every in-scope control lands under the organisation's document
 * profile — the answer to "which document is this control in?".
 */
export interface DocumentMap {
  profile: string
  profile_display_name: string
  fold_standards: boolean
  domains: { identifier: string; name: string; control_count: number }[]
  controls: { scf_id: string; name: string; domain: string }[]
  generators: Record<string, { display_name: string; mode: ScopeMode; scopes: MapScope[] }>
}

export interface DocumentProfile {
  name: string
  display_name: string
  description: string
  recommended_for: string
  generators: Record<string, ScopeMode>
  fold_standards: boolean
  bundles: { key: string; title: string; domains: string[] }[]
  /** The procedures the structure produces in topic mode. */
  topics?: { key: string; title: string; topics: string[] }[]
}

export interface DocumentSection {
  section_id: string
  heading_text: string
  heading_level: number
  ordinal: number
  status: SectionStatus
  human_edited: boolean
  control_ids: string[]
  edited_at: string | null
}

export interface TransitionOption {
  to_status: LifecycleStatus
  label: string
}

/** What the signed-in user may do next (#1405). Reasons are shown as titles. */
export interface SignoffActions {
  can_edit: boolean
  edit_blocked_reason: string | null
  can_request_approval: boolean
  can_withdraw: boolean
  can_request_changes: boolean
  can_approve: boolean
  approve_blocked_reason: string | null
  can_publish: boolean
  publish_blocked_reason: string | null
  you_prepared: boolean
  allow_self_approval: boolean
}

export interface ApprovalRequest {
  id: string
  status: 'open' | 'approved' | 'changes_requested' | 'withdrawn'
  requested_by_user_id: string | null
  requested_by_email: string | null
  requested_by_name: string | null
  approvers: Array<{ user_id: string; email: string | null; name: string | null }>
  note: string | null
  resolution_reason: string | null
  created_at: string | null
  resolved_at: string | null
  resolved_by_email: string | null
}

export interface ApproverCandidate {
  user_id: string
  email: string
  name: string
  is_you: boolean
  is_preparer: boolean
  eligible: boolean
}

export interface SignoffRecord {
  prepared: { name: string | null; email: string | null; at: string | null } | null
  approved: {
    name: string | null
    email: string | null
    role: string | null
    at: string | null
    signature_name: string | null
    content_sha256: string | null
    self_approved: boolean
  } | null
  published: {
    name: string | null
    email: string | null
    at: string | null
    label: string
    self_approved: boolean
  } | null
}

/** A published copy (#1404). The live one stays live while a new draft is worked on. */
export interface DocumentPublication {
  id: string
  publication_number: number
  label: string
  title: string
  content_sha256: string
  published_at: string | null
  published_by_email: string | null
  published_by_name: string | null
  approved_at: string | null
  approved_by_email: string | null
  approved_by_name: string | null
  signature_name: string | null
  self_approved: boolean
  prepared_by_email: string | null
  prepared_by_name: string | null
  superseded_at: string | null
}

export interface DocumentDetail extends DocumentSummary {
  merged_content: string
  sections: DocumentSection[]
  available_transitions: TransitionOption[]
  /** Optional: an older backend omits the sign-off fields. */
  available_actions?: SignoffActions
  approval_request?: ApprovalRequest | null
  approver_candidates?: ApproverCandidate[]
  signoff?: SignoffRecord | null
  live_publication?: DocumentPublication | null
  next_version_label?: string | null
  changed_since_publication?: number | null
  /** True when merged_content is the live publication (a viewer, draft open). */
  showing_publication?: boolean
  /** sha256 of the text an approver signs now. */
  content_sha256?: string | null
}

export interface DocGenSettings {
  enabled: boolean
  derivative_generators_enabled: boolean
  licence_acknowledged: boolean
  licence_acknowledged_at: string | null
  licence_acknowledged_by_email: string | null
  licence_text_version: string | null
  daily_generation_limit: number
  platform_disabled: boolean
  acknowledgement_text: string
  /** Optional: an older backend omits both and is treated as granular. */
  document_profile?: string
  profiles?: DocumentProfile[]
  /** #1405: a preparer may approve and publish their own document. */
  allow_self_approval?: boolean
}

export interface GenerationRequestItem {
  generator: string
  domain_id?: string | null
}

export interface GenerationItem {
  generator: string
  display_name: string
  domain_id: string
  state: 'pending' | 'running' | 'created' | 'updated' | 'skipped' | 'failed'
  title?: string
  document_id?: string | null
  conflict_count?: number
  skip_reason?: string | null
  error?: string
}

export interface GenerationStatus {
  /**
   * `partial` means the run stopped at its time limit part-way through. It is
   * a terminal state like `completed`, not a failure: the documents already
   * produced are committed, and re-running finishes the rest.
   */
  status:
    | 'idle'
    | 'queued'
    | 'running'
    | 'completed'
    | 'completed_with_errors'
    | 'partial'
    | 'failed'
  stage?: string
  message?: string
  total?: number
  completed?: number
  generated?: number
  skipped?: number
  failed?: number
  interrupted?: boolean
  error?: string
  /** ISO timestamps of the run's start and, once terminal, its end. */
  started_at?: string
  finished_at?: string
  updated_at?: string
  /** Index into `items` of the document being written. */
  current_index?: number
  /** The current stage's message without the generator prefix. */
  detail?: string
  /** One entry per requested document, in run order. */
  items?: GenerationItem[]
  results?: Array<{
    generator: string
    domain_id: string
    action: 'created' | 'updated' | 'skipped' | 'failed'
    title?: string
    conflict_count?: number
    /** SCF ids the generated text cited that are not in scope. Normally empty. */
    out_of_scope_citations?: string[]
    change_reasons?: string[]
    skip_reason?: string
    error?: string
  }>
}

export interface DocumentHistory {
  transitions: Array<{
    from_status: string | null
    to_status: string
    actor_email: string | null
    reason: string | null
    trigger: string
    created_at: string | null
    actor_role?: string | null
    attestation?: boolean | null
    signature_name?: string | null
    content_sha256?: string | null
    self_approved?: boolean
  }>
  approval_requests?: ApprovalRequest[]
  publications?: DocumentPublication[]
  versions: Array<{
    version: number
    model_id: string | null
    generator_version: string | null
    input_fingerprint: string | null
    created_at: string | null
    /** The snapshot the document currently sits on. Optional: see above. */
    is_current?: boolean
    /**
     * A sentence describing what this generation changed, built server-side so
     * the wording is the same wherever it is read. Empty for every version
     * generated before the summary was recorded -- which means *not recorded*,
     * not *nothing changed*, and must not be rendered as the latter.
     */
    change_description?: string
  }>
}

// ─── Fetch plumbing ──────────────────────────────────────────────────────

async function fetchWithAuthRetry(
  doFetch: (bearer: string) => Promise<Response>
): Promise<Response> {
  let response = await doFetch(getAuthToken())
  if (response.status === 401 && OIDC_ENABLED) {
    const refreshed = await refreshOidcToken()
    if (refreshed) {
      response = await doFetch(refreshed)
    }
  }
  return response
}

/**
 * A non-OK response. `detail` keeps an object detail as sent, so a caller can
 * act on its machine-readable fields (see `sectionBodyRefusal`); `message` is
 * always the human sentence, so every existing `error.message` reader is
 * unchanged.
 */
export class DocApiError extends Error {
  status: number
  detail: Record<string, unknown> | null

  constructor(message: string, status: number, detail: Record<string, unknown> | null) {
    super(message)
    this.name = 'DocApiError'
    this.status = status
    this.detail = detail
  }
}

async function errorFrom(response: Response): Promise<DocApiError> {
  let message = `API Error: ${response.status} ${response.statusText}`
  let objectDetail: Record<string, unknown> | null = null
  try {
    const body = await response.json()
    const detail = body.detail
    if (typeof detail === 'string') {
      message = detail
    } else if (Array.isArray(detail)) {
      message = detail.map((e: { msg?: string }) => e.msg || 'Validation error').join('; ')
    } else if (detail && typeof detail === 'object') {
      objectDetail = detail as Record<string, unknown>
      if (typeof objectDetail.message === 'string') message = objectDetail.message
    }
  } catch {
    // non-JSON error body — keep status text
  }
  return new DocApiError(message, response.status, objectDetail)
}

async function errorMessageFrom(response: Response): Promise<string> {
  return (await errorFrom(response)).message
}

/**
 * Why the backend refused a section body (#1406): a heading line, or a code
 * fence the body never closes. `line` counts from 1, as the editor does.
 */
export interface SectionBodyRefusal {
  code: 'section_body_heading' | 'section_body_unclosed_fence'
  line: number
  text: string
  message: string
}

const SECTION_BODY_CODES = new Set(['section_body_heading', 'section_body_unclosed_fence'])

/** The refusal carried by a save or keep-mine error, or `null` for any other error. */
export function sectionBodyRefusal(error: unknown): SectionBodyRefusal | null {
  if (!(error instanceof DocApiError) || error.status !== 422 || !error.detail) return null
  const { code, line, text } = error.detail
  if (typeof code !== 'string' || !SECTION_BODY_CODES.has(code)) return null
  return {
    code: code as SectionBodyRefusal['code'],
    line: typeof line === 'number' ? line : 0,
    text: typeof text === 'string' ? text : '',
    message: error.message,
  }
}

async function docFetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const response = await fetchWithAuthRetry((bearer) =>
    fetch(`${API_BASE_URL}${endpoint}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bearer}`,
        ...options.headers,
      },
    })
  )
  if (!response.ok) {
    throw await errorFrom(response)
  }
  return response.json()
}

// ─── Generators and settings ─────────────────────────────────────────────

export async function listGenerators(orgId: string): Promise<GeneratorInfo[]> {
  return docFetch(`/organizations/${orgId}/documents/generators`)
}

/**
 * Domains with at least one in-scope control. The generate panel needs this to
 * offer the domain-scoped (Tier 2) generators — without it the picker is empty
 * and no policy, procedure or standard can be started from the UI.
 */
export async function listGeneratableDomains(orgId: string): Promise<GeneratableDomain[]> {
  return docFetch(`/organizations/${orgId}/documents/domains`)
}

export async function listDocumentScopes(orgId: string): Promise<DocumentScopes> {
  return docFetch(`/organizations/${orgId}/documents/scopes`)
}

export async function getDocumentMap(orgId: string): Promise<DocumentMap> {
  return docFetch(`/organizations/${orgId}/documents/map`)
}

export async function getDocGenSettings(orgId: string): Promise<DocGenSettings> {
  return docFetch(`/organizations/${orgId}/documents/settings`)
}

export async function getProfilePreview(orgId: string, profile: string): Promise<ProfilePreview> {
  return docFetch(
    `/organizations/${orgId}/documents/profile-preview?profile=${encodeURIComponent(profile)}`,
  )
}

export async function updateDocGenSettings(
  orgId: string,
  payload: {
    enabled?: boolean
    derivative_generators_enabled?: boolean
    acknowledge_licence?: boolean
    document_profile?: string
    allow_self_approval?: boolean
  }
): Promise<DocGenSettings> {
  return docFetch(`/organizations/${orgId}/documents/settings`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

// ─── Generation ──────────────────────────────────────────────────────────

export async function generateDocuments(
  orgId: string,
  requests: GenerationRequestItem[],
  force = false
): Promise<{ task_id: string; queued: number }> {
  return docFetch(`/organizations/${orgId}/documents/generate`, {
    method: 'POST',
    body: JSON.stringify({ requests, force }),
  })
}

export async function getGenerationStatus(orgId: string): Promise<GenerationStatus> {
  return docFetch(`/organizations/${orgId}/documents/generation-status`)
}

// ─── Documents ───────────────────────────────────────────────────────────

export async function listDocuments(
  orgId: string,
  filters: { status?: string; documentType?: string } = {}
): Promise<DocumentSummary[]> {
  const params = new URLSearchParams()
  if (filters.status) params.set('status', filters.status)
  if (filters.documentType) params.set('document_type', filters.documentType)
  const qs = params.toString()
  return docFetch(`/organizations/${orgId}/documents${qs ? `?${qs}` : ''}`)
}

/**
 * Delete a document that was never relied on (admin). The backend refuses,
 * with the reason, anything in review, approved, published, previously signed
 * off, or linked as evidence; `DocumentSummary.can_delete` says which.
 */
export async function deleteDocument(
  orgId: string,
  documentId: string
): Promise<{ ok: boolean; deleted: string }> {
  return docFetch(`/organizations/${orgId}/documents/${documentId}`, { method: 'DELETE' })
}

export async function getDocument(orgId: string, documentId: string): Promise<DocumentDetail> {
  return docFetch(`/organizations/${orgId}/documents/${documentId}`)
}

export async function saveSection(
  orgId: string,
  documentId: string,
  sectionId: string,
  content: string
): Promise<{ ok: boolean; lifecycle_status: LifecycleStatus }> {
  return docFetch(
    `/organizations/${orgId}/documents/${documentId}/sections/${encodeURIComponent(sectionId)}`,
    { method: 'PUT', body: JSON.stringify({ content }) }
  )
}

/**
 * What a reader can decide about a section the merge could not settle alone.
 *
 * `keep_mine` / `take_generated` answer a conflict; `retire` / `keep` answer a
 * pending retirement. The backend rejects the wrong pair with a 409 rather than
 * silently doing nothing, so the UI never has to guess which pair applies — it
 * offers the pair that matches the section's status and lets the server be the
 * authority.
 */
export type SectionResolveChoice = 'keep_mine' | 'take_generated' | 'retire' | 'keep'

export interface SectionResolveResult {
  ok: boolean
  section_id: string
  status: SectionStatus
  /** True when the section was retired and no longer appears in the document. */
  removed: boolean
  conflict_count: number
  pending_retirement_count: number
  lifecycle_status: LifecycleStatus
}

/**
 * The generator's text for one section, from one snapshot.
 *
 * `available: false` with `content: null` is not an error and not an empty
 * section — it means the generator no longer emits this section at all, which
 * is precisely why a pending-retirement section is retiring. The diff view has
 * to say that in words; rendering an empty pane would read as "the generator
 * wrote nothing here", which is a different and wrong claim.
 *
 * `current_content` is the operative body — what the document says today, with
 * the merge marker comments already stripped by the backend.
 */
export interface SectionGenerated {
  section_id: string
  version: number
  /**
   * `null` whenever `available` is false — which is the defining case for a
   * pending-retirement section, the very path this panel was built for. The
   * backend types it `Optional[str] = None`; claiming `string` here made every
   * consumer's `.trim()`/`.length` a latent throw.
   */
  heading_text: string | null
  content: string | null
  available: boolean
  current_content: string
}

/**
 * Record a decision about one section.
 *
 * `section_id` is hierarchical (`parent.child`) so it contains dots. The route
 * is declared `:path` on the backend for exactly that reason, but it still has
 * to be percent-encoded here or a heading containing `/` or `#` would break the
 * URL. Same treatment as `saveSection`.
 */
export async function resolveSection(
  orgId: string,
  documentId: string,
  sectionId: string,
  choice: SectionResolveChoice
): Promise<SectionResolveResult> {
  return docFetch(
    `/organizations/${orgId}/documents/${documentId}/sections/${encodeURIComponent(
      sectionId
    )}/resolve`,
    { method: 'POST', body: JSON.stringify({ choice }) }
  )
}

/**
 * Fetch the generated alternative for one section so it can be diffed against
 * what the document currently says.
 *
 * Omit `version` to get the latest snapshot. The History panel supplies a
 * specific one when the reader wants to compare against an older generation.
 */
export async function getSectionGenerated(
  orgId: string,
  documentId: string,
  sectionId: string,
  version?: number
): Promise<SectionGenerated> {
  const qs = version === undefined ? '' : `?version=${encodeURIComponent(String(version))}`
  return docFetch(
    `/organizations/${orgId}/documents/${documentId}/sections/${encodeURIComponent(
      sectionId
    )}/generated${qs}`
  )
}

export async function transitionDocument(
  orgId: string,
  documentId: string,
  toStatus: LifecycleStatus,
  reason?: string
): Promise<{
  ok: boolean
  from_status: string
  to_status: string
  available_transitions: TransitionOption[]
}> {
  return docFetch(`/organizations/${orgId}/documents/${documentId}/transition`, {
    method: 'POST',
    body: JSON.stringify({ to_status: toStatus, reason: reason ?? null }),
  })
}

export interface LifecycleStepResult {
  ok: boolean
  action: string
  from_status: string
  to_status: string
  available_transitions: TransitionOption[]
  publication_id?: string
  version_label?: string
}

function signoffPost(orgId: string, documentId: string, path: string, body?: unknown) {
  return docFetch<LifecycleStepResult>(`/organizations/${orgId}/documents/${documentId}/${path}`, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** Ask named admins to approve and sign: draft (or published) -> in review. */
export function requestApproval(
  orgId: string,
  documentId: string,
  approverUserIds: string[],
  note: string,
) {
  return signoffPost(orgId, documentId, 'approval-request', {
    approver_user_ids: approverUserIds,
    note: note || null,
  })
}

export function withdrawApproval(orgId: string, documentId: string) {
  return signoffPost(orgId, documentId, 'approval-request/withdraw')
}

export function requestChanges(orgId: string, documentId: string, reason: string) {
  return signoffPost(orgId, documentId, 'approval-request/request-changes', { reason })
}

export function approveDocument(orgId: string, documentId: string, signatureName: string) {
  return signoffPost(orgId, documentId, 'approve', {
    attestation: true,
    signature_name: signatureName,
  })
}

export function publishDocument(orgId: string, documentId: string) {
  return signoffPost(orgId, documentId, 'publish')
}

export async function previewPublication(
  orgId: string,
  documentId: string,
  publication: string,
): Promise<{ html: string; title: string; lifecycle_status: LifecycleStatus; version_label: string }> {
  return docFetch(
    `/organizations/${orgId}/documents/${documentId}/publications/${encodeURIComponent(publication)}/preview`,
  )
}

export async function getDocumentHistory(
  orgId: string,
  documentId: string
): Promise<DocumentHistory> {
  return docFetch(`/organizations/${orgId}/documents/${documentId}/history`)
}

export async function previewDocument(
  orgId: string,
  documentId: string
): Promise<{ html: string; title: string; lifecycle_status: LifecycleStatus }> {
  return docFetch(`/organizations/${orgId}/documents/${documentId}/preview`)
}

/**
 * Download a document. Goes through fetch rather than a plain link so the
 * bearer token travels with the request — an `<a href>` would send no
 * Authorization header and get a 401.
 */
export async function downloadDocument(
  orgId: string,
  documentId: string,
  format: ExportFormat,
  fallbackName: string,
  /** A publication id or 'live' exports that published copy (#1404). */
  publication?: string
): Promise<void> {
  const pub = publication ? `&publication=${encodeURIComponent(publication)}` : ''
  const response = await fetchWithAuthRetry((bearer) =>
    fetch(`${API_BASE_URL}/organizations/${orgId}/documents/${documentId}/export?format=${format}${pub}`, {
      headers: { Authorization: `Bearer ${bearer}` },
    })
  )
  if (!response.ok) {
    throw new Error(await errorMessageFrom(response))
  }

  const disposition = response.headers.get('Content-Disposition') || ''
  const match = disposition.match(/filename="?([^";]+)"?/)
  const filename = match ? match[1] : `${fallbackName}.${format}`

  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  // Revoke on the next tick: revoking synchronously can cancel the download
  // in some browsers before it has started reading the blob.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

// ─── Presentation helpers ────────────────────────────────────────────────

export const LIFECYCLE_LABELS: Record<LifecycleStatus, string> = {
  draft: 'Draft',
  in_review: 'In Review',
  approved: 'Approved',
  published: 'Published',
}

/** Statuses that count as signed off. An edit sends either back to review;
 *  a linked document in any other status reads "Not signed off". */
export const SIGNED_OFF_STATUSES: readonly LifecycleStatus[] = ['approved', 'published']

export const SECTION_STATUS_LABELS: Record<SectionStatus, string> = {
  unchanged: 'Unchanged',
  updated: 'Updated',
  human_preserved: 'Your edit kept',
  conflict: 'Needs your decision',
  new: 'New',
  pending_retirement: 'Pending retirement',
}

// ─── ISMS profile ────────────────────────────────────────────────────────
//
// The organisation facts the ISO 27001 clause documents are written from. Each
// register row carries a stable `id`; a row created in the browser has none
// until it is saved, and the server assigns one.

export interface IsmsExclusion { id?: string; item: string; justification: string }

export interface IsmsScope {
  organisation_description: string
  boundaries: string
  locations: string[]
  services: string[]
  interfaces: string
  exclusions: IsmsExclusion[]
}

export interface IsmsContextIssue {
  id?: string
  kind: 'internal' | 'external'
  category:
    | 'political' | 'economic' | 'social' | 'technological' | 'legal'
    | 'environmental' | 'organisational'
  issue: string
  effect: string
  response: string
  climate_related: boolean
}

export interface IsmsInterestedParty {
  id?: string
  party: string
  kind: 'internal' | 'external'
  requirements: string
  addressed_through_isms: boolean
  how_addressed: string
}

export interface IsmsObjective {
  id?: string
  objective: string
  measure: string
  target: string
  owner: string
  resources: string
  due_date: string | null
  evaluation: string
  status: 'planned' | 'in_progress' | 'achieved' | 'missed'
}

export interface IsmsCommunication {
  id?: string
  what: string
  when: string
  audience: string
  communicator: string
  method: string
}

export interface IsmsAuditEntry {
  id?: string
  area: string
  criteria: string
  planned_period: string
  /** `YYYY-MM-DD`; null or absent when not dated. The audit measure leaves out an audit dated after today. */
  planned_date?: string | null
  auditor: string
  status: 'planned' | 'in_progress' | 'completed' | 'cancelled'
  findings: string
}

export interface IsmsProfile {
  scope: IsmsScope
  context_issues: IsmsContextIssue[]
  interested_parties: IsmsInterestedParty[]
  objectives: IsmsObjective[]
  communication_plan: IsmsCommunication[]
  audit_programme: IsmsAuditEntry[]
  updated_at: string | null
}

export type IsmsSection = Exclude<keyof IsmsProfile, 'updated_at'>

export async function getIsmsProfile(orgId: string): Promise<IsmsProfile> {
  return docFetch(`/organizations/${orgId}/isms-profile`)
}

export async function updateIsmsSection<S extends IsmsSection>(
  orgId: string,
  section: S,
  data: IsmsProfile[S]
): Promise<IsmsProfile> {
  return docFetch(`/organizations/${orgId}/isms-profile/${section}`, {
    method: 'PUT',
    body: JSON.stringify({ data }),
  })
}

export async function getIsmsStarters(
  orgId: string,
  section: 'interested_parties' | 'communication_plan'
): Promise<IsmsInterestedParty[] | IsmsCommunication[]> {
  return docFetch(`/organizations/${orgId}/isms-profile/starters/${section}`)
}
