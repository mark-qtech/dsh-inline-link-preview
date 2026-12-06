import { MAX_PATH, ownData, readQueryParamStrict, record, truncateCleanTitle, validUrlText } from './common.js'

const NOTE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/

export function openReviewMetadataUrl(id) {
  if (typeof id !== 'string' || !NOTE_ID_RE.test(id)) return null
  return `https://api2.openreview.net/notes?id=${encodeURIComponent(id)}`
}

export function parseOpenReviewPage(input) {
  try {
    if (!validUrlText(input)) return null
    const match = /^https:\/\/(?:www\.)?openreview\.net(?::443)?(\/[^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(input)
    if (!match) return null
    const path = match[1] ?? '', query = match[2] ?? ''
    if (!path || path.length > MAX_PATH || !/^\/(?:forum|pdf)\/?$/.test(path)) return null
    const id = readQueryParamStrict(query, 'id')
    if (!id || !NOTE_ID_RE.test(id)) return null
    const metadataUrl = openReviewMetadataUrl(id)
    if (!metadataUrl) return null
    return Object.freeze({ provider: 'openreview', mode: 'json', id, metadataUrl })
  } catch {
    return null
  }
}

export function extractOpenReviewTitle(page, data) {
  try {
    if (!record(page) || !record(data)) return null
    const provider = ownData(page, 'provider')
    const mode = ownData(page, 'mode')
    const id = ownData(page, 'id')
    const url = ownData(page, 'metadataUrl')
    if (provider !== 'openreview' || mode !== 'json' || typeof id !== 'string' ||
        openReviewMetadataUrl(id) !== url) return null

    const notes = ownData(data, 'notes')
    if (!Array.isArray(notes) || notes.length < 1 || !record(notes[0])) return null
    const note = notes[0]
    if (ownData(note, 'id') !== id && ownData(note, 'forum') !== id) return null
    const content = ownData(note, 'content')
    if (!record(content)) return null
    const rawTitleField = ownData(content, 'title')
    const rawTitle = record(rawTitleField) ? ownData(rawTitleField, 'value') : rawTitleField
    const clean = truncateCleanTitle(rawTitle)
    if (!clean) return null
    return truncateCleanTitle(`${clean} · OpenReview`)
  } catch {
    return null
  }
}
