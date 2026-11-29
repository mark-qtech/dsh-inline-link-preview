// A pure adapter for npm package pages. It never performs I/O: the caller must obtain
// JSON from the exact registryUrl using an appropriately pinned, no-redirect transport.
const MAX_INPUT = 16384
const MAX_PATH = 2048
const MAX_PACKAGE = 214
const MAX_VERSION = 256
const REGISTRY = 'https://registry.npmjs.org/'
const namePart = /^[A-Za-z0-9~-][A-Za-z0-9._~-]*$/
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function validPackageName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_PACKAGE) return false
  if (name[0] !== '@') return namePart.test(name)
  const slash = name.indexOf('/')
  return slash > 1 && name.indexOf('/', slash + 1) === -1 &&
    namePart.test(name.slice(1, slash)) && namePart.test(name.slice(slash + 1))
}

function validVersion(version) {
  if (typeof version !== 'string' || version.length === 0 || version.length > MAX_VERSION) return false
  const match = semver.exec(version)
  if (!match || !match.slice(1, 4).every(part => Number.isSafeInteger(Number(part)))) return false
  // Numeric prerelease identifiers cannot have leading zeroes in exact SemVer.
  return !match[4] || match[4].split('.').every(part => !/^\d+$/.test(part) || part === '0' || part[0] !== '0')
}

function registryUrl(packageName, version) {
  return REGISTRY + encodeURIComponent(packageName) + '/' + encodeURIComponent(version ?? 'latest')
}

/** Recognize only npm's exact HTTPS package-page routes and return a fixed registry lookup. */
export function parseNpmPage(input) {
  if (typeof input !== 'string' || input.length > MAX_INPUT || /[\s\\<>\u0000-\u001f\u007f\ufffc]/u.test(input)) return null
  // Examine the original path before URL normalization can erase dot-segment tricks.
  // Requiring this exact authority also rejects credentials, host aliases, and odd ports.
  const match = /^https:\/\/(?:www\.)?npmjs\.com(?::443)?(\/[^?#]*)?(?:[?#]|$)/i.exec(input)
  const path = match?.[1]
  if (!path || path.length > MAX_PATH || !path.startsWith('/package/')) return null
  const parts = path.slice('/package/'.length).split('/')
  if (parts.at(-1) === '') parts.pop() // accept one ordinary trailing slash
  if (!parts.length || parts.some(part => !part)) return null

  try {
    const first = decodeURIComponent(parts[0])
    let packageName, consumed
    if (first.startsWith('@') && !first.includes('/')) {
      if (parts.length < 2) return null
      packageName = first + '/' + decodeURIComponent(parts[1])
      consumed = 2
    } else {
      // An encoded slash is permitted only as the single scope/name separator.
      packageName = first
      consumed = 1
    }
    if (!validPackageName(packageName)) return null
    const rest = parts.slice(consumed)
    let version = null
    if (rest.length) {
      if (rest.length !== 2 || rest[0] !== 'v') return null
      version = decodeURIComponent(rest[1])
      if (!validVersion(version)) return null
    }
    return { packageName, version, registryUrl: registryUrl(packageName, version) }
  } catch {
    // Malformed escapes are not a package-page identity.
    return null
  }
}

/** Extract a plain title only when registry JSON proves this exact name and version. */
export function extractNpmTitle(page, data) {
  try {
    if (!page || typeof page !== 'object' || Array.isArray(page) ||
        !Object.hasOwn(page, 'packageName') || !Object.hasOwn(page, 'version') || !Object.hasOwn(page, 'registryUrl')) return null
    // Snapshot each property once, so even a hostile caller's getters cannot change it after validation.
    const { packageName, version, registryUrl: url } = page
    if (!validPackageName(packageName) || (version !== null && !validVersion(version)) ||
        url !== registryUrl(packageName, version)) return null
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Object.hasOwn(data, 'name') || !Object.hasOwn(data, 'version')) return null
    const { name, version: foundVersion } = data
    if (name !== packageName || !validVersion(foundVersion) ||
        (version !== null && foundVersion !== version)) return null
    // Both fields use a restricted ASCII grammar; don't truncate away version or npm identity.
    const title = `${name}@${foundVersion} - npm`
    return title.length <= 200 ? title : null
  } catch {
    return null
  }
}
