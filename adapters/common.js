export const MAX_URL = 16384
export const MAX_PATH = 2048
export const MAX_RAW_TITLE = 1000
export const MAX_TITLE = 200
export const UNSAFE_URL = /[\s\\<>\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
export const UNSAFE_DECODED_URL = /[\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
export const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/
export const UNSAFE_TITLE = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu
export const MISSING = Symbol('missing own data property')
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

export function validUrlText(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL ||
      UNSAFE_URL.test(value) || BAD_ESCAPE.test(value)) return false
  try {
    return !UNSAFE_DECODED_URL.test(decodeURI(value))
  } catch {
    return false
  }
}

export function validSemver(version) {
  if (typeof version !== 'string' || !version || version.length > 128) return false
  const match = SEMVER_RE.exec(version)
  if (!match || !match.slice(1, 4).every(part => Number.isSafeInteger(Number(part)))) return false
  return !match[4] || match[4].split('.').every(part => !/^\d+$/.test(part) || part === '0' || part[0] !== '0')
}

export function hasDotSegment(path) {
  return path.split('/').some(seg => seg === '.' || seg === '..')
}

export function validIgnoredSlug(rawSlug) {
  if (rawSlug === undefined || rawSlug === '') return true
  try {
    const slug = decodeURIComponent(rawSlug)
    return slug !== '.' && slug !== '..' && !slug.includes('/') && !slug.includes('\\') &&
      !UNSAFE_DECODED_URL.test(slug)
  } catch {
    return false
  }
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : MISSING
}

export function cleanExactTitle(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_TITLE) return null
  const text = value.replace(UNSAFE_TITLE, '').replace(/\s+/gu, ' ').trim()
  return text && text.length <= MAX_TITLE ? text : null
}

export function truncateCleanTitle(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_RAW_TITLE) return null
  const text = value.replace(UNSAFE_TITLE, '').replace(/\s+/gu, ' ').trim()
  if (!text) return null
  if (text.length <= MAX_TITLE) return text
  return text.slice(0, MAX_TITLE - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…'
}

const SE_NAMED = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
])

export function decodeBasicEntities(raw) {
  return raw.replace(/&#(?:x([\da-f]+)|(\d+));|&(amp|lt|gt|quot|apos|nbsp);/gi, (whole, hex, dec, name) => {
    if (name) return SE_NAMED.get(name.toLowerCase()) ?? whole
    const code = hex ? Number.parseInt(hex, 16) : Number(dec)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd'
  })
}

export function readQueryParamStrict(query, targetKey) {
  if (typeof query !== 'string' || !query || query.includes(';')) return null
  let found = null
  for (const field of query.split('&')) {
    const equals = field.indexOf('=')
    const key = equals < 0 ? field : field.slice(0, equals)
    if (key.includes('%')) return null
    if (key !== targetKey) continue
    if (found !== null || equals < 0) return null
    found = field.slice(equals + 1)
  }
  return found
}
