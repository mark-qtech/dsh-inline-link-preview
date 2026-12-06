import { BlockList, isIP } from 'node:net'
import { types } from 'node:util'

export const TOTAL_MS = 8_000
export const MAX_URL = 4_096
export const MAX_REDIRECTS = 3
export const MAX_PREFIX = 128 * 1024
export const MAX_DNS_RESPONSE = 16 * 1024
export const MAX_WIRE = 512 * 1024 // HTTP bytes across all hops, including headers and chunk framing
export const MAX_IP_TRIES = 2
export const PER_IP_CONNECT_MS = 2_000
export const HAPPY_EYEBALLS_DELAY_MS = 250
export const PRIMARY_SNIFF_BYTES = 1024
export const EXTENDED_SNIFF_BYTES = 4096
export const MAX_DNS_CACHE_ENTRIES = 256
export const MAX_TARGET_H2_SESSIONS = 32
export const TARGET_H2_IDLE_MS = 45_000
export const MIN_DNS_TTL_MS = 5_000
export const DEFAULT_DNS_TTL_MS = 30_000
export const MAX_DNS_TTL_MS = 60_000
export const SYS_DNS_TTL_MS = 10_000
export const USER_AGENT = 'dsh-inline-link-preview/0.5 (+https://github.com/mark-qtech/dsh-inline-link-preview)'
export const TARGET_ACCEPT_ENCODING = 'gzip, deflate, br'
export const REDIRECT = new Set([301, 302, 303, 307, 308])

const SPECIAL_TLDS = new Set('alt arpa bit corp domain example home i2p internal intra intranet invalid lan local localdomain localhost localnet mail onion private test workgroup'.split(' '))
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const unavailable = () => new Error('public HTML unavailable')
export const budgetStates = new WeakMap()

// An opaque token lets sequential attempts share the same immutable 512 KiB cap.
export function createPublicBudget() {
  const token = Object.freeze({})
  budgetStates.set(token, { left: MAX_WIRE })
  return token
}

// This is a cheap lexical filter, not authorization to connect. A and AAAA are checked per hop.
export function isPublicPageUrl(url) {
  if (!(url instanceof URL) || url.href.length > MAX_URL || !['http:', 'https:'].includes(url.protocol)) return false
  if (url.username || url.password || url.port || url.hostname.length > 253 || isIP(url.hostname)) return false
  const labels = url.hostname.split('.'), tld = labels.at(-1)
  return labels.length > 1 && labels.every(label => LABEL.test(label)) &&
    /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(tld) && !SPECIAL_TLDS.has(tld)
}

// An asynchronous policy result is never authorization. Observe native promise
// rejections and visit a foreign thenable at most once, without assimilating a
// self-resolving thenable or using its result to make a network decision.
function discardPolicyResult(value) {
  const observe = candidate => {
    if (types.isPromise(candidate)) {
      try { Promise.prototype.then.call(candidate, undefined, () => {}) } catch {}
    }
  }
  if (types.isPromise(value)) return observe(value)
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return
  let then
  try { then = value.then } catch { return }
  if (typeof then !== 'function') { observe(then); return }
  queueMicrotask(() => {
    try { observe(Reflect.apply(then, value, [observe, observe])) } catch {}
  })
}

export function checkedUrl(input, base, allowUrl) {
  const raw = input instanceof URL ? input.href : input
  if (typeof raw !== 'string' || !raw.length || raw.length > MAX_URL) throw unavailable()
  const url = new URL(raw, base)
  if (!isPublicPageUrl(url)) throw unavailable()
  if (allowUrl !== undefined) {
    const result = allowUrl(new URL(url.href))
    if (result !== true) { discardPolicyResult(result); throw unavailable() }
  }
  return url
}

// Exclude special-purpose networks, even the globally reachable protocol/anycast exceptions.
// IPv6 must also be in 2000::/3; that excludes mapped, NAT64, ULA, link-local and multicast.
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const denied = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24',
  '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/3', '168.63.129.16/32', // multicast/reserved; Azure's platform virtual IP
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3ffe::/16', '3fff::/20',
]) {
  const [address, bits] = cidr.split('/')
  denied.addSubnet(address, Number(bits), address.includes(':') ? 'ipv6' : 'ipv4')
}

export const fakeV4 = new BlockList()
fakeV4.addSubnet('198.18.0.0', 15, 'ipv4')

export function validateFamilies(v4, v6) {
  if (!Array.isArray(v4) || !Array.isArray(v6) || (!v4.length && !v6.length) || v4.length + v6.length > 64) {
    throw unavailable()
  }
  for (const [family, answers] of [[4, v4], [6, v6]]) {
    for (const ip of answers) {
      if (typeof ip !== 'string' || isIP(ip) !== family || ip.includes('%') || (family === 6 && !globalV6.check(ip, 'ipv6')) ||
        denied.check(ip, family === 4 ? 'ipv4' : 'ipv6')) throw unavailable()
    }
  }
  if (!v4.length) return [...v6]
  if (!v6.length) return [...v4]
  const interleaved = []
  const max = Math.max(v4.length, v6.length)
  for (let i = 0; i < max; i++) {
    if (i < v4.length) interleaved.push(v4[i])
    if (i < v6.length) interleaved.push(v6[i])
  }
  return interleaved
}
