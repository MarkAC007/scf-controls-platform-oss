// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Documents workspace — the library, the reader and the editor.
 *
 * The page owns where the workspace is (which document is open, and in which
 * mode) and the notices that concern every document. The list itself, with
 * generation, the control search and delete, is `DocumentLibrary`.
 */
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getDocGenSettings, listDocuments } from '../../data/documentsApi'
import DocumentEditor from './DocumentEditor'
import DocumentLibrary from './DocumentLibrary'
import DocumentReader from './DocumentReader'

interface Props {
  organizationId: string
  onOpenSettings?: () => void
}

export const DOC_GEN_USER_DOC_URL =
  'https://docs.scfcontrolsplatform.app/user-guide/document-generation/'

/** Where the workspace is, as the URL records it. */
interface DocLocation {
  /** The open document's id, or null for the library list. */
  doc: string | null
  /** True when the URL asks for the editor rather than the reader. */
  editing: boolean
}

/**
 * Read the workspace's position out of the query string.
 *
 * `mode` is honoured only alongside a `doc`. "Editor, no document" is not a
 * place in this app, and treating it as one would open the editor on nothing.
 * Anything other than `mode=editor` — including a missing or misspelt value —
 * means the reader, which is the deliberate default everywhere else here.
 */
function readDocLocation(): DocLocation {
  const params = new URLSearchParams(window.location.search)
  const doc = params.get('doc')
  return { doc, editing: doc !== null && params.get('mode') === 'editor' }
}

export default function DocumentsPage({ organizationId, onOpenSettings }: Props) {
  // Seeded from the URL so a reload, a bookmark or a pasted link lands back on
  // the same document in the same mode instead of dumping the reader at the
  // top of the library. See the sync effect below for why this is parameter
  // sync and not a router.
  const [openDocument, setOpenDocument] = useState<string | null>(
    () => readDocLocation().doc,
  )
  const [editing, setEditing] = useState(() => readDocLocation().editing)
  const [editSection, setEditSection] = useState<string | null>(null)

  /**
   * Keep `?doc=…&mode=…` in step with what is open.
   *
   * `replaceState`, not `pushState`: opening a document is a change of view
   * within this screen, not a destination. (Since #785 the evidence workspace
   * is URL-aware too, and EvidenceReview does push — one entry per evidence
   * item the user selects. Both screens write only their own parameters; see
   * `data/appUrl.ts` for who owns what.)
   */
  useEffect(() => {
    const url = new URL(window.location.href)
    if (openDocument) {
      url.searchParams.set('doc', openDocument)
      url.searchParams.set('mode', editing ? 'editor' : 'reader')
    } else {
      url.searchParams.delete('doc')
      url.searchParams.delete('mode')
    }
    // Guarded because replaceState on an unchanged URL still churns history
    // state, and this effect runs on every mount.
    if (url.toString() === window.location.href) return
    window.history.replaceState(window.history.state, '', url.toString())
  }, [openDocument, editing])

  /**
   * Browser Back and Forward.
   *
   * Fires when the user returns from elsewhere in their history, and — since
   * #785 added pushed entries for evidence-item selections — when they Back
   * through those. Either way the screen has to match the URL they arrived at
   * rather than whatever was mounted when they left. Reads only `doc`/`mode`,
   * which nothing outside this file writes.
   */
  useEffect(() => {
    const onPopState = () => {
      const next = readDocLocation()
      setOpenDocument(next.doc)
      setEditing(next.editing)
      setEditSection(null)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const { data: settings } = useQuery({
    queryKey: ['docgen-settings', organizationId],
    queryFn: () => getDocGenSettings(organizationId),
  })

  // Unfiltered: the library filters by status itself, so its counts cover
  // every document and the reader's pager does not change with a filter.
  const { data: documents = [], isLoading } = useQuery({
    queryKey: ['documents', organizationId, ''],
    queryFn: () => listDocuments(organizationId, {}),
  })

  const totalConflicts = documents.reduce((sum, d) => sum + d.conflict_count, 0)

  // Pager: find the current document's position in the flat documents list.
  // `documents` is the query result in its natural order (same as the cards).
  const docIndex = openDocument
    ? documents.findIndex((d) => d.id === openDocument)
    : -1
  const docPosition =
    openDocument && documents.length > 0
      ? { index: docIndex === -1 ? null : docIndex, total: documents.length }
      : null

  function navigateToDoc(id: string) {
    setOpenDocument(id)
    setEditing(false)
    setEditSection(null)
  }

  function pagerPrev() {
    if (docIndex <= 0) return
    navigateToDoc(documents[docIndex - 1].id)
  }

  function pagerNext() {
    if (docIndex < 0 || docIndex >= documents.length - 1) return
    navigateToDoc(documents[docIndex + 1].id)
  }

  if (openDocument) {
    const currentDoc = documents.find((d) => d.id === openDocument)
    // Reading is the default; editing is entered deliberately and returns
    // here rather than dumping you back out to the list.
    return editing ? (
      <DocumentEditor
        organizationId={organizationId}
        documentId={openDocument}
        initialSectionId={editSection}
        onBack={() => setEditing(false)}
      />
    ) : (
      <DocumentReader
        organizationId={organizationId}
        documentId={openDocument}
        documentTitle={currentDoc?.title}
        position={docPosition}
        onPrev={pagerPrev}
        onNext={pagerNext}
        onBack={() => {
          setOpenDocument(null)
          setEditing(false)
          setEditSection(null)
        }}
        onEdit={(sectionId) => {
          setEditSection(sectionId)
          setEditing(true)
        }}
      />
    )
  }

  return (
    <div className="docs-list-page">
      <div className="docs-list-intro">
        <p className="docs-list-description">
          ISMS documents generated from your scoped controls. Edit them here —
          regeneration keeps what you have written. The{' '}
          <a href={DOC_GEN_USER_DOC_URL} target="_blank" rel="noreferrer">
            generated documents guide
          </a>{' '}
          explains how edits survive a regeneration.
        </p>
      </div>

      {settings && !settings.enabled && (
        <div className="doc-notice doc-notice-warning">
          <strong>Document generation is not enabled.</strong> An administrator
          can enable it in Org Settings, where the SCF licence position is
          confirmed.{' '}
          {onOpenSettings && (
            <button type="button" className="btn-link" onClick={onOpenSettings}>
              Open settings
            </button>
          )}
        </div>
      )}

      {totalConflicts > 0 && (
        <div className="doc-notice doc-notice-warning">
          {/* Verb agrees with the count, and the words are the reader's:
              DocumentReader says "1 section needs your decision." A library
              that says "1 of your documents need a decision" about the same
              fact is two defects, not one. */}
          <strong>
            {totalConflicts} section{totalConflicts === 1 ? '' : 's'} across your
            documents {totalConflicts === 1 ? 'needs' : 'need'} your decision.
          </strong>{' '}
          These are places where you edited a section and a regeneration also
          changed it. Your text is what the document currently says.
        </div>
      )}

      <DocumentLibrary
        organizationId={organizationId}
        documents={documents}
        isLoading={isLoading}
        settings={settings}
        onOpenDocument={setOpenDocument}
        onOpenSettings={onOpenSettings}
      />
    </div>
  )
}
