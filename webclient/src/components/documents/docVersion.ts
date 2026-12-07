/**
 * The version label for stored generation N (1 → "1.0", 4 → "1.3").
 *
 * The generator writes the Document Control table with the generation number
 * from before the save increments it, so stored generation N says
 * "1.(N - 1)" in its own body. Every label in the app goes through here so the
 * header, lists and history say the same thing the document says.
 * Backend twin: display_doc_version in backend/services/doc_gen/tier2.py.
 */
export function docVersionLabel(storedVersion: number | null | undefined): string {
  if (!storedVersion || storedVersion < 1) return ''
  return `1.${storedVersion - 1}`
}
