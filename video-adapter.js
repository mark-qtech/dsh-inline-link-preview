// Pure video-page adapter. The caller must fetch only metadataUrl using a public,
// exact-URL-pinned transport without redirects, cookies, or other credentials.
const MAX_URL = 16384 // UTF-16 code units, including ignored query and fragment
const MAX_TITLE = 200 // UTF-16 code units, before and after normalization
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/
const BILIBILI_ID = /^BV[A-Za-z0-9]{10}$/
const UNSAFE_URL = /[\s\\<>\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
const UNSAFE_DECODED_URL = /[\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/
const UNSAFE_TITLE = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu
const MISSING = Symbol('missing own data property')

function validUrlText(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL ||
      UNSAFE_URL.test(value) || BAD_ESCAPE.test(value)) return false
  try {
    // Validate UTF-8 escapes, without using this decoded string for identity.
    // Encoded spaces in unrelated values are allowed; encoded controls are not.
    return !UNSAFE_DECODED_URL.test(decodeURI(value))
  } catch {
    return false
  }
}

function metadataUrl(provider, id) {
  if (provider === 'youtube' && YOUTUBE_ID.test(id)) {
    const watchUrl = `https://www.youtube.com/watch?v=${id}`
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`
  }
  if (provider === 'bilibili' && BILIBILI_ID.test(id)) {
    return `https://api.bilibili.com/x/web-interface/view?bvid=${id}`
  }
  return null
}

// Parse the raw query rather than allowing URL/search-param normalization to
// conceal an encoded key or identifier. Other values are never forwarded.
function queryId(query, watch) {
  let id = null
  if (query === undefined) return watch ? null : true
  if (query.includes(';')) return null // ambiguous parameter separator
  for (const field of query.split('&')) {
    const equals = field.indexOf('=')
    const key = equals < 0 ? field : field.slice(0, equals)
    // Encoded keys, even doubly encoded ones, can hide a second "v".
    if (key.includes('%')) return null
    if (key !== 'v') continue
    if (!watch || id !== null || equals < 0) return null
    const value = field.slice(equals + 1)
    if (!YOUTUBE_ID.test(value)) return null
    id = value
  }
  return watch ? id : true
}

/** Recognize only supported public HTTPS page shapes; never perform I/O. */
export function parseVideoPage(input) {
  try {
    if (!validUrlText(input)) return null

    // Match the original authority and path. URL normalization must not erase
    // dot-segments, userinfo, encoded hosts, an extra path, or an unusual port.
    const match = /^https:\/\/(youtube\.com|www\.youtube\.com|m\.youtube\.com|youtu\.be|bilibili\.com|www\.bilibili\.com)(?::443)?(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i.exec(input)
    if (!match) return null
    const host = match[1].toLowerCase(), path = match[2] ?? '', query = match[3]
    let provider, id
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      provider = 'youtube'
      if (path === '/watch') {
        id = queryId(query, true)
        if (!id) return null
      } else {
        const short = /^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(path)
        if (!short || !queryId(query, false)) return null
        id = short[1]
      }
    } else if (host === 'youtu.be') {
      const share = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(path)
      if (!share || !queryId(query, false)) return null
      provider = 'youtube'
      id = share[1]
    } else {
      const video = /^\/video\/(BV[A-Za-z0-9]{10})\/?$/.exec(path)
      if (!video || !queryId(query, false)) return null
      provider = 'bilibili'
      id = video[1]
    }
    return Object.freeze({ provider, id, metadataUrl: metadataUrl(provider, id) })
  } catch {
    return null
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// JSON records have own data properties. Do not invoke hostile getters or trust
// inherited properties; a throwing proxy is handled by the outer fail-closed guard.
function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : MISSING
}

function youtubeThumbnail(value, id) {
  if (!validUrlText(value)) return false
  const match = /^https:\/\/i\.ytimg\.com(?::443)?(\/[^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(value)
  if (!match) return false
  const prefix = `/vi/${id}/`
  if (!match[1].startsWith(prefix)) return false
  const parts = match[1].slice(prefix.length).split('/')
  return parts.every(part => part !== '.' && part !== '..' && /^[A-Za-z0-9._~-]+$/.test(part))
}

function cleanTitle(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_TITLE) return null
  const title = value.replace(UNSAFE_TITLE, '').replace(/\s+/gu, ' ').trim()
  return title && title.length <= MAX_TITLE ? title : null
}

/** Return a normalized plain-text title only from matching official JSON, or null. */
export function extractVideoTitle(page, data) {
  try {
    if (!record(page) || !record(data)) return null
    const provider = ownData(page, 'provider')
    const id = ownData(page, 'id')
    const url = ownData(page, 'metadataUrl')
    if (typeof provider !== 'string' || typeof id !== 'string' || typeof url !== 'string' ||
        metadataUrl(provider, id) !== url) return null

    if (provider === 'youtube') {
      if (ownData(data, 'type') !== 'video' || ownData(data, 'provider_name') !== 'YouTube' ||
          !youtubeThumbnail(ownData(data, 'thumbnail_url'), id)) return null
      return cleanTitle(ownData(data, 'title'))
    }
    if (provider === 'bilibili') {
      if (ownData(data, 'code') !== 0) return null
      const video = ownData(data, 'data')
      if (!record(video) || ownData(video, 'bvid') !== id) return null
      return cleanTitle(ownData(video, 'title'))
    }
    return null
  } catch {
    return null
  }
}
