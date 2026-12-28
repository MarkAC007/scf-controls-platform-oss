// SPDX-License-Identifier: AGPL-3.0-only
/**
 * RegisterFileControls: the Export and Import buttons of a register.
 *
 * Export is offered to everyone who can read the register. Import is offered
 * to the role the register's own create and edit routes need, which the screen
 * passes in; the API checks it whatever is shown here.
 */
import { useState } from 'react'
import { toast } from 'react-hot-toast'

import { downloadRegister, type RegisterKey } from '../data/apiClient'
import RegisterImportDialog, { REGISTER_WORDS } from './RegisterImportDialog'

interface RegisterFileControlsProps {
  organizationId: string
  register: RegisterKey
  canImport: boolean
  /** Called after an import has written something, so the screen can reload. */
  onImported: () => void
}

export default function RegisterFileControls({
  organizationId,
  register,
  canImport,
  onImported,
}: RegisterFileControlsProps) {
  const [exporting, setExporting] = useState(false)
  const [importing, setImporting] = useState(false)
  const words = REGISTER_WORDS[register]

  const runExport = async () => {
    setExporting(true)
    try {
      await downloadRegister(organizationId, register)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed')
    } finally {
      setExporting(false)
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn-outline btn-sm"
        onClick={() => void runExport()}
        disabled={exporting}
        title={`Export ${words.all} to a spreadsheet`}
      >
        {exporting ? 'Exporting…' : 'Export'}
      </button>
      {canImport && (
        <button
          type="button"
          className="btn-outline btn-sm"
          onClick={() => setImporting(true)}
          title={`Import ${words.all} from a spreadsheet`}
        >
          Import
        </button>
      )}
      {importing && (
        <RegisterImportDialog
          organizationId={organizationId}
          register={register}
          onClose={() => setImporting(false)}
          onImported={onImported}
        />
      )}
    </>
  )
}
