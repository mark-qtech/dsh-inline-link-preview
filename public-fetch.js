import dns from 'node:dns/promises'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Transform } from 'node:stream'
import tls from 'node:tls'
import { MIMEType, types } from 'node:util'
import zlib from 'node:zlib'

const TOTAL_MS = 8_000
const MAX_URL = 4_096
const MAX_REDIRECTS = 3
const MAX_PREFIX = 128 * 1024
const MAX_DNS_RESPONSE = 16 * 1024
const MAX_WIRE = 512 * 1024 // HTTP bytes across all hops, including headers and chunk framing
const MAX_IP_TRIES = 2
const PER_IP_CONNECT_MS = 2_800
const PRIMARY_SNIFF_BYTES = 1024
const EXTENDED_SNIFF_BYTES = 4096
const MAX_DNS_CACHE_ENTRIES = 256
const MAX_TARGET_H2_SESSIONS = 32
const TARGET_H2_IDLE_MS = 45_000
const MIN_DNS_TTL_MS = 5_000
const DEFAULT_DNS_TTL_MS = 30_000
const MAX_DNS_TTL_MS = 60_000
const USER_AGENT = 'dsh-inline-link-preview/0.5 (+https://github.com/mark-qtech/dsh-inline-link-preview)'
const TARGET_ACCEPT_ENCODING = 'gzip, deflate, br'
const SPECIAL_TLDS = new Set('alt arpa bit corp domain example home i2p internal intra intranet invalid lan local localdomain localhost localnet mail onion private test workgroup'.split(' '))
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const REDIRECT = new Set([301, 302, 303, 307, 308])
const unavailable = () => new Error('public HTML unavailable')
const budgetStates = new WeakMap()
const dnsCacheStates = new WeakMap()

const DOH_PROVIDERS = {
  cloudflare: {
    address: '1.1.1.1',
    host: 'cloudflare-dns.com',
    path: '/dns-query',
    contentTypes: new Set(['application/dns-json']),
  },
  alidns: {
    address: '223.5.5.5',
    host: 'dns.alidns.com',
    path: '/resolve',
    contentTypes: new Set(['application/dns-json', 'application/json']),
  },
}

// An opaque token lets sequential attempts share the same immutable 512 KiB cap.
export function createPublicBudget() {
  const token = Object.freeze({})
  budgetStates.set(token, { left: MAX_WIRE })
  return token
}

// An opaque token holds short-TTL validated DoH results across initial hops only,
// plus pooled HTTP/2 DoH sessions cleared on reset. Redirects always resolve fresh.
export function createDnsCache() {
  const state = { entries: new Map(), h2Sessions: new Map(), targetH2Sessions: new Map() }
  const token = Object.freeze({
    clear() {
      state.entries.clear()
      for (const entry of state.h2Sessions.values()) {
        try { entry.session.close() } catch {}
        try { entry.session.destroy() } catch {}
      }
      state.h2Sessions.clear()
      for (const entry of state.targetH2Sessions.values()) {
        try { entry.session?.close() } catch {}
        try { entry.session?.destroy() } catch {}
        try { entry.socket?.destroy() } catch {}
      }
      state.targetH2Sessions.clear()
    },
  })
  dnsCacheStates.set(token, state)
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

function checkedUrl(input, base, allowUrl) {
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

const fakeV4 = new BlockList()
fakeV4.addSubnet('198.18.0.0', 15, 'ipv4')

function validateFamilies(v4, v6) {
  if (!Array.isArray(v4) || !Array.isArray(v6) || (!v4.length && !v6.length) || v4.length + v6.length > 64) {
    throw unavailable()
  }
  for (const [family, answers] of [[4, v4], [6, v6]]) {
    for (const ip of answers) {
      if (typeof ip !== 'string' || isIP(ip) !== family || ip.includes('%') || (family === 6 && !globalV6.check(ip, 'ipv6')) ||
        denied.check(ip, family === 4 ? 'ipv4' : 'ipv6')) throw unavailable()
    }
  }
  return [...v4, ...v6]
}

function setDnsCache(cacheEntries, key, v4, v6, ttlMs) {
  cacheEntries.delete(key)
  cacheEntries.set(key, {
    v4: [...v4],
    v6: [...v6],
    expiresAt: Date.now() + ttlMs,
  })
  if (cacheEntries.size > MAX_DNS_CACHE_ENTRIES) {
    cacheEntries.delete(cacheEntries.keys().next().value)
  }
}

class H2TransportError extends Error {}

function parseDohAnswers(data, family) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.Status !== 0 ||
    (data.Answer !== undefined && !Array.isArray(data.Answer)) || (data.Answer?.length ?? 0) > 128) throw unavailable()
  const answers = []
  let minTtl = Infinity
  for (const item of data.Answer ?? []) {
    if (item?.type !== 1 && item?.type !== 28) continue // e.g. a CNAME in the validated DNS chain
    if (item.type !== (family === 4 ? 1 : 28) || typeof item.data !== 'string') throw unavailable()
    answers.push(item.data)
    if (typeof item.TTL === 'number' && Number.isFinite(item.TTL) && item.TTL >= 0) {
      minTtl = Math.min(minTtl, item.TTL)
    }
  }
  return { answers, minTtl }
}

function getOrCreateH2Entry(cacheState, providerName) {
  const existing = cacheState.h2Sessions.get(providerName)
  if (existing && !existing.session.closed && !existing.session.destroyed) return existing
  cacheState.h2Sessions.delete(providerName)
  const provider = DOH_PROVIDERS[providerName]
  const entry = { session: null, rawSocket: undefined, active: 0, syncRef() {} }
  entry.syncRef = () => {
    if (entry.active > 0) {
      entry.session?.ref?.()
      entry.rawSocket?.ref?.()
    } else {
      entry.session?.unref?.()
      entry.rawSocket?.unref?.()
    }
  }
  const session = http2.connect(`https://${provider.host}`, {
    createConnection: () => {
      const socket = tls.connect({
        host: provider.address,
        port: 443,
        servername: provider.host,
        ALPNProtocols: ['h2'],
        rejectUnauthorized: true,
      })
      entry.rawSocket = socket
      return socket
    },
  })
  entry.session = session
  session.setMaxListeners?.(64)
  const drop = () => {
    if (cacheState.h2Sessions.get(providerName) === entry) cacheState.h2Sessions.delete(providerName)
  }
  session.setTimeout?.(60_000, () => {
    drop()
    try { session.close() } catch {}
  })
  session.on('connect', () => entry.syncRef())
  session.on('close', drop)
  session.on('goaway', drop)
  session.on('error', drop)
  cacheState.h2Sessions.set(providerName, entry)
  return entry
}

function queryDoHOverH2(cacheState, providerName, host, family, signal, budget, track) {
  signal.throwIfAborted()
  const provider = DOH_PROVIDERS[providerName]
  let entry
  try {
    entry = getOrCreateH2Entry(cacheState, providerName)
  } catch {
    return Promise.reject(new H2TransportError('h2 connect failed'))
  }
  const { session } = entry
  const queryPath = `${provider.path}?name=${encodeURIComponent(host)}&type=${family === 4 ? 'A' : 'AAAA'}`
  return new Promise((resolve, reject) => {
    let settled = false
    let req
    let released = false
    const releaseActive = () => {
      if (released) return
      released = true
      entry.active = Math.max(0, entry.active - 1)
      entry.syncRef()
    }
    const fail = err => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      session.off('error', onSessionError)
      session.off('close', onSessionError)
      reject(err)
    }
    const onAbort = () => {
      settled = true
      signal.removeEventListener('abort', onAbort)
      session.off('error', onSessionError)
      session.off('close', onSessionError)
      try { req?.destroy() } catch {}
      reject(unavailable())
    }
    const onSessionError = () => {
      if (cacheState.h2Sessions.get(providerName) === entry) cacheState.h2Sessions.delete(providerName)
      fail(new H2TransportError('h2 session unavailable'))
    }
    if (signal.aborted) { fail(unavailable()); return }
    entry.active++
    entry.syncRef()
    signal.addEventListener('abort', onAbort, { once: true })
    session.once('error', onSessionError)
    session.once('close', onSessionError)
    try {
      req = session.request({
        ':method': 'GET',
        ':path': queryPath,
        ':authority': provider.host,
        accept: 'application/dns-json',
        'accept-encoding': 'identity',
      })
    } catch {
      releaseActive()
      onSessionError()
      return
    }
    req.once('close', releaseActive)
    trackClose(req, track)
    let headersOk = false
    let size = 0
    const chunks = []
    req.on('response', headers => {
      if (settled) return
      try {
        signal.throwIfAborted()
        const status = headers[':status']
        const ce = headers['content-encoding']
        const ct = headers['content-type']
        if (status !== 200 || Array.isArray(ce) || Array.isArray(ct) ||
            (ce ?? 'identity').trim().toLowerCase() !== 'identity' ||
            !provider.contentTypes.has(new MIMEType(ct ?? '').essence)) {
          try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
          fail(unavailable())
          return
        }
        headersOk = true
      } catch {
        try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
        fail(unavailable())
      }
    })
    req.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      budget.left -= bytes.length
      if (budget.left < 0) {
        try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
        fail(unavailable())
        return
      }
      if (!headersOk || settled) return
      size += bytes.length
      if (size > MAX_DNS_RESPONSE) {
        try { req.close(http2.constants.NGHTTP2_CANCEL) } catch {}
        fail(unavailable())
        return
      }
      chunks.push(bytes)
    })
    req.on('end', () => {
      if (settled) return
      if (!headersOk) { fail(unavailable()); return }
      try {
        signal.throwIfAborted()
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
        const parsed = parseDohAnswers(data, family)
        settled = true
        signal.removeEventListener('abort', onAbort)
        session.off('error', onSessionError)
        session.off('close', onSessionError)
        resolve(parsed)
      } catch {
        fail(unavailable())
      }
    })
    req.on('error', () => {
      if (settled) return
      if (!headersOk) onSessionError()
      else fail(unavailable())
    })
    req.end()
  })
}

// Opt-in/default-on DoH is only used when *all* local answers are fake IPv4 addresses.
// The DoH origin and public address are constants: never send paths, queries or credentials.
async function publicAnswers(providerName, host, signal, budget, track, cacheState) {
  const provider = DOH_PROVIDERS[providerName]
  if (!provider) throw unavailable()
  async function query(family) {
    signal.throwIfAborted()
    if (cacheState) {
      try {
        return await queryDoHOverH2(cacheState, providerName, host, family, signal, budget, track)
      } catch (error) {
        if (!(error instanceof H2TransportError)) throw error
        signal.throwIfAborted()
        if (budget.left <= 0) throw unavailable()
      }
    }
    const url = new URL(`https://${provider.host}${provider.path}`)
    url.searchParams.set('name', host)
    url.searchParams.set('type', family === 4 ? 'A' : 'AAAA')
    const res = await openPage(url, provider.address, signal, budget, track, 'application/dns-json')
    try {
      signal.throwIfAborted()
      if (res.statusCode !== 200 || (header(res, 'content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity' ||
        !provider.contentTypes.has(new MIMEType(header(res, 'content-type') ?? '').essence)) throw unavailable()
      const data = await jsonBody(res, MAX_DNS_RESPONSE, false)
      return parseDohAnswers(data, family)
    } finally {
      res.destroy()
    }
  }
  const [res4, res6] = await Promise.all([track(query(4)), track(query(6))])
  const v4 = res4.answers
  const v6 = res6.answers
  const ips = validateFamilies(v4, v6)
  const rawMinTtl = Math.min(res4.minTtl, res6.minTtl)
  const ttlMs = Number.isFinite(rawMinTtl)
    ? Math.min(MAX_DNS_TTL_MS, Math.max(MIN_DNS_TTL_MS, rawMinTtl * 1000))
    : DEFAULT_DNS_TTL_MS
  return { v4, v6, ips, ttlMs }
}

async function resolveSystem(resolver, host, track) {
  async function records(family) {
    try {
      // Absolute names: never expand a public-looking name using a local search domain.
      return await resolver[`resolve${family}`](`${host}.`)
    } catch (error) {
      if (error?.code === 'ENODATA') return [] // No records of this family. Other DNS failures fail closed.
      throw error
    }
  }
  const [v4, v6] = await Promise.all([track(records(4)), track(records(6))])
  if (!Array.isArray(v4) || !Array.isArray(v6) || (!v4.length && !v6.length) || v4.length + v6.length > 64) throw unavailable()
  const isFakeOnly = v4.length > 0 && v6.length === 0 && v4.every(ip => isIP(ip) === 4 && fakeV4.check(ip, 'ipv4'))
  return { v4, v6, isFakeOnly }
}

// A request or response can finish before its unpooled socket closes; retain all until close.
function trackClose(emitter, track) {
  track(new Promise(resolve => {
    if (emitter.closed) resolve()
    else emitter.once('close', resolve)
  }))
}

function touchLru(map, key, value, max, onEvict) {
  map.delete(key)
  map.set(key, value)
  if (map.size <= max) return
  for (const [candidateKey, candidateEntry] of map) {
    if (candidateEntry.active === 0) {
      map.delete(candidateKey)
      onEvict(candidateEntry)
      return
    }
  }
  const firstKey = map.keys().next().value
  const firstEntry = map.get(firstKey)
  map.delete(firstKey)
  onEvict(firstEntry)
}

function closeTargetH2Entry(entry) {
  try { entry?.session?.close() } catch {}
}

function createTargetH2Entry(cacheState, key, url, socket) {
  const existing = cacheState.targetH2Sessions.get(key)
  if (existing && !existing.session.closed && !existing.session.destroyed) {
    try { socket.destroy() } catch {}
    touchLru(cacheState.targetH2Sessions, key, existing, MAX_TARGET_H2_SESSIONS, closeTargetH2Entry)
    return existing
  }
  const entry = { session: null, socket, active: 0, syncRef() {} }
  entry.syncRef = () => {
    if (entry.active > 0) {
      entry.session?.ref?.()
      entry.socket?.ref?.()
    } else {
      entry.session?.unref?.()
      entry.socket?.unref?.()
    }
  }
  const session = http2.connect(`https://${url.host}`, {
    createConnection: () => socket,
  })
  entry.session = session
  session.setMaxListeners?.(64)
  const drop = () => {
    if (cacheState.targetH2Sessions.get(key) === entry) cacheState.targetH2Sessions.delete(key)
  }
  session.setTimeout?.(TARGET_H2_IDLE_MS, () => {
    if (entry.active > 0) return
    drop()
    try { session.close() } catch {}
  })
  session.on('connect', () => entry.syncRef())
  session.on('close', drop)
  session.on('goaway', drop)
  session.on('error', drop)
  touchLru(cacheState.targetH2Sessions, key, entry, MAX_TARGET_H2_SESSIONS, closeTargetH2Entry)
  return entry
}

function connectAlpnTls(ip, servername, signal, track) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(unavailable()); return }
    let settled = false
    const socket = tls.connect({
      host: ip,
      port: 443,
      servername,
      ALPNProtocols: ['h2', 'http/1.1'],
      rejectUnauthorized: true,
    })
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      socket.off('secureConnect', onSecureConnect)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      trackClose(socket, track)
      try { socket.destroy() } catch {}
      reject(err)
    }
    const onAbort = () => fail(unavailable())
    const onError = err => fail(err)
    const onClose = () => fail(unavailable())
    const onSecureConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('secureConnect', onSecureConnect)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

function openH2Stream(cacheState, key, entry, url, signal, budget, track, accept = 'text/html, application/xhtml+xml') {
  signal.throwIfAborted()
  const { session } = entry
  return new Promise((resolve, reject) => {
    let settled = false
    let req
    let body = null
    let released = false
    let reqEnded = false
    const releaseActive = () => {
      if (released) return
      released = true
      entry.active = Math.max(0, entry.active - 1)
      entry.syncRef()
    }
    const cleanupPreResponse = () => {
      signal.removeEventListener('abort', onAbort)
      session.off('error', onSessionError)
      session.off('close', onSessionError)
    }
    const fail = err => {
      if (settled) return
      settled = true
      cleanupPreResponse()
      reject(err)
    }
    const onSessionError = () => {
      if (cacheState.targetH2Sessions.get(key) === entry) {
        cacheState.targetH2Sessions.delete(key)
        if (entry.active === 0) try { entry.session.close() } catch {}
      }
      fail(new H2TransportError('h2 target session unavailable'))
    }
    const onAbort = () => {
      settled = true
      cleanupPreResponse()
      try { req?.destroy() } catch {}
      reject(unavailable())
    }
    if (signal.aborted) { fail(unavailable()); return }
    entry.active++
    entry.syncRef()
    signal.addEventListener('abort', onAbort, { once: true })
    session.once('error', onSessionError)
    session.once('close', onSessionError)
    try {
      req = session.request({
        ':method': 'GET',
        ':path': url.pathname + url.search,
        ':authority': url.host,
        accept,
        'accept-encoding': TARGET_ACCEPT_ENCODING,
        'user-agent': USER_AGENT,
      })
    } catch {
      releaseActive()
      onSessionError()
      return
    }
    req.once('end', () => { reqEnded = true })
    req.once('close', () => {
      releaseActive()
      if (!settled) { onSessionError(); return }
      if (body && !reqEnded && !body.destroyed) body.destroy(unavailable())
    })
    trackClose(req, track)
    req.on('error', () => {
      if (settled) return
      onSessionError()
    })
    req.on('response', headers => {
      if (settled) return
      try {
        signal.throwIfAborted()
        const statusCode = Number(headers[':status'])
        if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) throw unavailable()
        const headersDistinct = {}
        let headerBytes = 0
        for (const [rawKey, rawVal] of Object.entries(headers)) {
          if (rawKey.startsWith(':')) continue
          const name = rawKey.toLowerCase()
          const values = Array.isArray(rawVal) ? rawVal.map(String) : (rawVal === undefined ? [] : [String(rawVal)])
          if (values.length) {
            headersDistinct[name] = values
            for (const v of values) headerBytes += name.length + v.length + 4
          }
        }
        if (headerBytes > 16 * 1024) throw unavailable()
        budget.left -= headerBytes
        if (budget.left < 0) throw unavailable()
        settled = true
        cleanupPreResponse()
        body = new Transform({
          highWaterMark: 16 * 1024,
          transform(chunk, _enc, cb) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            budget.left -= bytes.length
            if (budget.left < 0) {
              try { req.destroy() } catch {}
              cb(unavailable())
              return
            }
            cb(null, bytes)
          },
        })
        body.statusCode = statusCode
        body.headersDistinct = headersDistinct
        body._destroy = (err, cb) => {
          try { req.destroy() } catch {}
          cb(err)
        }
        const onStreamErr = err => body.destroy(err)
        const onBodyAbort = () => body.destroy(unavailable())
        req.on('error', onStreamErr)
        req.once('aborted', onBodyAbort)
        signal.addEventListener('abort', onBodyAbort, { once: true })
        body.once('close', () => {
          signal.removeEventListener('abort', onBodyAbort)
          req.off('error', onStreamErr)
          req.off('aborted', onBodyAbort)
        })
        req.pipe(body)
        trackClose(body, track)
        resolve(body)
      } catch {
        settled = true
        cleanupPreResponse()
        try { req.destroy() } catch {}
        reject(unavailable())
      }
    })
    req.end()
  })
}

async function openTargetHttps(url, ip, signal, budget, track, accept = 'text/html, application/xhtml+xml', cacheState) {
  const key = `${ip}|${url.hostname}`
  const existing = cacheState.targetH2Sessions.get(key)
  if (existing && !existing.session.closed && !existing.session.destroyed) {
    touchLru(cacheState.targetH2Sessions, key, existing, MAX_TARGET_H2_SESSIONS, closeTargetH2Entry)
    try {
      return await openH2Stream(cacheState, key, existing, url, signal, budget, track, accept)
    } catch (error) {
      if (!(error instanceof H2TransportError)) {
        if (signal.aborted && cacheState.targetH2Sessions.get(key) === existing && existing.active === 0) {
          cacheState.targetH2Sessions.delete(key)
          try { existing.session.close() } catch {}
        }
        throw error
      }
      signal.throwIfAborted()
      if (budget.left <= 0) throw unavailable()
      if (cacheState.targetH2Sessions.get(key) === existing) cacheState.targetH2Sessions.delete(key)
    }
  }
  const socket = await connectAlpnTls(ip, url.hostname, signal, track)
  if (signal.aborted || socket.destroyed || !socket.readable || !socket.writable) {
    trackClose(socket, track)
    try { socket.destroy() } catch {}
    throw unavailable()
  }
  if (socket.alpnProtocol === 'h2') {
    const entry = createTargetH2Entry(cacheState, key, url, socket)
    try {
      return await openH2Stream(cacheState, key, entry, url, signal, budget, track, accept)
    } catch (error) {
      if (signal.aborted && cacheState.targetH2Sessions.get(key) === entry && entry.active === 0) {
        cacheState.targetH2Sessions.delete(key)
        try { entry.session.close() } catch {}
      }
      throw error
    }
  }
  try {
    return await openPage(url, ip, signal, budget, track, accept, true, socket)
  } catch (error) {
    trackClose(socket, track)
    try { socket.destroy() } catch {}
    throw error
  }
}

// Identification is opt-in for target HTML/JSON; fixed DoH requests keep the private default.
function openPage(url, address, signal, budget, track, accept = 'text/html, application/xhtml+xml', identify = false, existingSocket) {
  const secure = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    // Connect to the validated literal: no second lookup (including autoSelectFamily), proxy or pooled socket.
    // The original DNS name is still the HTTP authority and the identity verified by TLS.
    const req = (secure ? https : http).get({
      protocol: url.protocol, hostname: address, path: url.pathname + url.search, signal,
      ...(existingSocket ? { createConnection: () => existingSocket } : { agent: false }),
      ...(secure && { servername: url.hostname, rejectUnauthorized: true }),
      maxHeaderSize: 16 * 1024,
      headers: {
        Host: url.host,
        Accept: accept,
        'Accept-Encoding': identify ? TARGET_ACCEPT_ENCODING : 'identity',
        ...(identify && { 'User-Agent': USER_AGENT }),
        ...(existingSocket && { Connection: 'close' }),
      },
    }, res => { trackClose(res, track); resolve(res) })
    req.on('error', reject)
    req.once('close', () => reject(unavailable()))
    if (existingSocket) req.once('close', () => { if (!existingSocket.destroyed) existingSocket.destroy() })
    trackClose(req, track)
    req.once('upgrade', (_res, socket) => { socket.destroy(); reject(unavailable()) })
    req.once('socket', socket => {
      trackClose(socket, track)
      const count = chunk => {
        budget.left -= chunk.length
        if (budget.left < 0) req.destroy(unavailable())
      }
      socket.prependListener('data', count)
      req.once('close', () => socket.off('data', count))
    })
  })
}

async function openWithFallback(url, ips, signal, budget, track, accept, identify, attempted, cacheState) {
  let tried = 0
  for (let idx = 0; idx < ips.length; idx++) {
    const ip = ips[idx]
    if (tried >= MAX_IP_TRIES) break
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    if (attempted) {
      if (attempted.has(ip)) continue
      attempted.add(ip)
    }
    tried++
    const hasFallback = tried < MAX_IP_TRIES && ips.slice(idx + 1).some(nextIp => !attempted || !attempted.has(nextIp))
    let ipControl, ipTimer
    const attemptSignal = hasFallback
      ? (() => {
        ipControl = new AbortController()
        ipTimer = setTimeout(() => ipControl.abort(), PER_IP_CONNECT_MS)
        ipTimer?.unref?.()
        return AbortSignal.any([signal, ipControl.signal])
      })()
      : signal
    try {
      if (identify && cacheState && url.protocol === 'https:') {
        return await openTargetHttps(url, ip, attemptSignal, budget, track, accept, cacheState)
      }
      return await openPage(url, ip, attemptSignal, budget, track, accept, identify)
    } catch (error) {
      signal.throwIfAborted()
      if (budget.left < 0) throw unavailable()
      if (!hasFallback || tried >= MAX_IP_TRIES) throw error
    } finally {
      if (ipTimer !== undefined) clearTimeout(ipTimer)
    }
  }
  throw unavailable()
}

async function openFromCache(url, cacheState, cacheKey, signal, budget, track, accept) {
  const cacheEntries = cacheState?.entries
  const cached = cacheEntries?.get(cacheKey)
  if (!cached) return null
  if (cached.expiresAt <= Date.now()) {
    cacheEntries.delete(cacheKey)
    return null
  }
  const ips = validateFamilies(cached.v4, cached.v6)
  try {
    return await openWithFallback(url, ips, signal, budget, track, accept, true, undefined, cacheState)
  } catch {
    cacheEntries.delete(cacheKey)
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    return null
  }
}

async function connectWithProvider(providerName, url, signal, budget, track, accept, cacheState, cacheKey, useCache) {
  const cacheEntries = cacheState?.entries
  if (useCache && cacheEntries) {
    const cachedRes = await openFromCache(url, cacheState, cacheKey, signal, budget, track, accept)
    if (cachedRes) return cachedRes
  }
  const resolved = await publicAnswers(providerName, url.hostname, signal, budget, track, cacheState)
  signal.throwIfAborted()
  if (budget.left <= 0) throw unavailable()
  const res = await openWithFallback(url, resolved.ips, signal, budget, track, accept, true, undefined, cacheState)
  if (useCache && cacheEntries && !signal.aborted) {
    setDnsCache(cacheEntries, cacheKey, resolved.v4, resolved.v6, resolved.ttlMs)
  }
  return res
}

// Plain HTTP never uses AliDNS because there is no TLS verification to catch poisoned answers.
// HTTPS races AliDNS (fast domestic CDN selection) and Cloudflare; TLS servername verification
// ensures any poisoned answer fails immediately while the clean branch completes.
async function connectAutoHttps(url, signal, budget, track, accept, cacheState, cacheKey, useCache) {
  const cacheEntries = cacheState?.entries
  if (useCache && cacheEntries) {
    const cachedRes = await openFromCache(url, cacheState, cacheKey, signal, budget, track, accept)
    if (cachedRes) return cachedRes
  }
  const attempted = new Set()
  const branchControls = {
    alidns: new AbortController(),
    cloudflare: new AbortController(),
  }
  let winner = null

  async function runProvider(providerName) {
    const otherName = providerName === 'alidns' ? 'cloudflare' : 'alidns'
    const branchSignal = AbortSignal.any([signal, branchControls[providerName].signal])
    try {
      const resolved = await publicAnswers(providerName, url.hostname, branchSignal, budget, track, cacheState)
      branchSignal.throwIfAborted()
      if (budget.left <= 0) throw unavailable()
      const candidates = resolved.ips.filter(ip => !attempted.has(ip))
      if (!candidates.length) throw unavailable()
      const res = await openWithFallback(url, candidates, branchSignal, budget, track, accept, true, attempted, cacheState)
      if (winner !== null) {
        res.destroy()
        throw unavailable()
      }
      winner = providerName
      branchControls[otherName].abort()
      if (useCache && cacheEntries && !signal.aborted) {
        setDnsCache(cacheEntries, cacheKey, resolved.v4, resolved.v6, resolved.ttlMs)
      }
      return res
    } catch (error) {
      if (winner !== providerName) branchControls[providerName].abort()
      throw error
    }
  }

  try {
    return await Promise.any([
      runProvider('alidns'),
      runProvider('cloudflare'),
    ])
  } catch {
    throw unavailable()
  }
}

function header(res, name) {
  const values = res.headersDistinct[name]
  if (values && values.length !== 1) throw unavailable()
  return values?.[0]
}

// A MIME declaration alone is not enough: reject binary/control bytes and ordinary non-markup text.
function startsWithHtml(text) {
  let rest = text.trimStart()
  if (/^<\?xml\s/i.test(rest)) {
    const end = rest.indexOf('?>')
    if (end === -1) return false
    rest = rest.slice(end + 2).trimStart()
  }
  while (rest.startsWith('<!--')) {
    const end = rest.indexOf('-->', 4)
    if (end === -1) return false
    rest = rest.slice(end + 3).trimStart()
  }
  return /^<(?:!doctype\s+html|html|head|body|title|meta|base|link|script|style)(?=[\s/>])/i.test(rest)
}

// Script data can enter escaped and double-escaped states. An apparent close
// in the double-escaped state is script text, not the end of the element.
function scriptClose(sniff, start) {
  const tokens = /<!--|-->|<\/?script(?=[\t\n\f\r />])/ig
  let state = 'data', match
  tokens.lastIndex = start
  while ((match = tokens.exec(sniff))) {
    const token = match[0].toLowerCase()
    if (token === '<!--') {
      if (state === 'data') state = 'escaped'
      while (sniff[tokens.lastIndex] === '-') tokens.lastIndex++
      if (sniff[tokens.lastIndex] === '>') { tokens.lastIndex++; state = 'data' }
    } else if (token === '-->' && state !== 'data') state = 'data'
    else if (token === '<script' && state === 'escaped') state = 'double'
    else if (token === '</script') {
      if (state !== 'double') return match.index
      state = 'escaped'
    }
  }
  return -1
}

// XHTML uses XML CDATA and comment delimiters instead of HTML script states.
function xmlScriptClose(sniff, start, name) {
  const tokens = new RegExp(`<!\\[CDATA\\[|<!--|</${name}(?=[\\t\\n\\f\\r />])`, 'g')
  tokens.lastIndex = start
  let match
  while ((match = tokens.exec(sniff))) {
    if (match[0].startsWith('</')) return match.index
    const cdata = match[0] === '<![CDATA['
    const end = sniff.indexOf(cdata ? ']]>' : '-->', tokens.lastIndex)
    if (end < 0) return -1
    tokens.lastIndex = end + 3
  }
  return -1
}

// Preserve the whole declared label for TextDecoder to validate. A charset in
// a content attribute is a declaration only with the content-type pragma.
function charsetFromContent(content, raw = false) {
  // The raw byte prescan can look for "charset" within a larger word. Keep
  // that conservative check separate from visible declarations we accept.
  const pattern = raw
    ? /charset[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ;]+))/i
    : /(?:^|[;\t\n\f\r ])charset[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ;]+))/i
  const value = pattern.exec(content)
  if (value) return value[1] ?? value[2] ?? value[3]
}

function charsetFromAttrs(attrs) {
  if (attrs.has('charset')) return attrs.get('charset')
  if (attrs.get('http-equiv')?.toLowerCase() !== 'content-type') return
  return charsetFromContent(attrs.get('content') ?? '')
}

function declaredMetaCharset(tag) {
  if (!/^<meta(?=[\t\n\f\r />])/i.test(tag)) return
  const attrs = new Map()
  const pattern = /([^\t\n\f\r "'<>\/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g
  for (const [, name, double, single, plain] of tag.slice(5, tag.endsWith('>') ? -1 : undefined).matchAll(pattern)) {
    const key = name.toLowerCase()
    if (!attrs.has(key)) attrs.set(key, double ?? single ?? plain ?? '')
  }
  return charsetFromAttrs(attrs)
}

// The HTML byte prescanner may see meta tags inside script/raw text even when
// the DOM tokenizer will not. Refuse the ambiguity rather than guess a charset.
// Skip comments and quoted attribute values, including partial tags at the cap.
function hiddenMetaCharset(sniff, start, end) {
  const space = char => char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r'
  let i = start, crossingCommentEnd = 0
  while (i < end) {
    if (sniff[i] !== '<') { i++; continue }
    if (sniff.startsWith('<!--', i)) {
      const close = sniff.indexOf('-->', i + 4)
      const commentEnd = close < 0 ? sniff.length : close + 3
      if (commentEnd > end) crossingCommentEnd = commentEnd
      i = commentEnd
      continue
    }
    const closing = sniff[i + 1] === '/'
    let j = i + (closing ? 2 : 1)
    if (!/[a-z]/i.test(sniff[j] ?? '')) { i++; continue }
    const nameStart = j
    while (j < sniff.length && !space(sniff[j]) && sniff[j] !== '/' && sniff[j] !== '>') j++
    const name = sniff.slice(nameStart, j).toLowerCase()
    let directCharset = false, pragma = false, contentCharset = false
    while (j < sniff.length) {
      while (j < sniff.length && (space(sniff[j]) || sniff[j] === '/')) j++
      if (j === sniff.length) break
      if (sniff[j] === '>') { j++; break }
      const attrStart = j
      while (j < sniff.length && !space(sniff[j]) && sniff[j] !== '/' && sniff[j] !== '>' && sniff[j] !== '=') j++
      if (j === attrStart) { j++; continue }
      const key = sniff.slice(attrStart, j).toLowerCase()
      while (space(sniff[j])) j++
      let value = ''
      if (sniff[j] === '=') {
        j++
        while (space(sniff[j])) j++
        const quote = sniff[j] === '"' || sniff[j] === "'" ? sniff[j++] : ''
        const valueStart = j
        if (quote) {
          while (j < sniff.length && sniff[j] !== quote) j++
        } else {
          while (j < sniff.length && !space(sniff[j]) && sniff[j] !== '>') j++
        }
        value = sniff.slice(valueStart, j)
        if (quote && sniff[j] === quote) j++
      }
      if (key === 'charset' && value.trim()) directCharset = true
      if (key === 'http-equiv' && value.toLowerCase() === 'content-type') pragma = true
      if (key === 'content' && charsetFromContent(value, true)?.trim()) contentCharset = true
    }
    // Be conservative with duplicates and conflicting declaration forms.
    if (!closing && name === 'meta' && (directCharset || (pragma && contentCharset))) return { charset: true, crossingCommentEnd }
    i = j
  }
  return { charset: false, crossingCommentEnd }
}

// Template contents are inert but still visible to the byte prescanner. Track
// nesting and skip raw text so an apparent </template> in script data does not
// expose a later hidden declaration as visible.
function templateClose(sniff, start) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<\/?[a-z][a-z0-9:-]*(?=[\t\n\f\r />])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi
  tags.lastIndex = start
  let depth = 1, match
  while ((match = tags.exec(sniff))) {
    const tag = match[0], parsed = /^<(\/?)([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/i.exec(tag)
    if (!parsed) continue
    const closing = parsed[1] === '/', name = parsed[2].toLowerCase()
    if (name === 'template') {
      if (closing && --depth === 0) return match.index
      if (!closing) depth++
      continue
    }
    if (closing || !['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext'].includes(name)) continue
    if (name === 'plaintext') return -1
    let closeAt
    if (name === 'script') closeAt = scriptClose(sniff, tags.lastIndex)
    else {
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')
      close.lastIndex = tags.lastIndex
      closeAt = close.exec(sniff)?.index ?? -1
    }
    if (closeAt < 0) return -1
    tags.lastIndex = closeAt
    const closingTag = tags.exec(sniff)
    if (!closingTag || closingTag.index !== closeAt) return -1
  }
  return -1
}

// Prescan only complete visible meta tags; the byte scan is capped by caller.
function metaCharset(sniff, xml) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<\/?[a-z][a-z0-9:-]*(?=[\t\n\f\r />])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi
  let match, crossingScriptCommentEnd = 0
  while ((match = tags.exec(sniff))) {
    const tag = match[0]
    const rawName = /^<(script|style|title|textarea|xmp|iframe|noembed|noframes|noscript|plaintext|template)(?=[\t\n\f\r />])/i.exec(tag)?.[1]
    const raw = rawName?.toLowerCase()
    if (raw && !(xml && (raw === 'noscript' || raw === 'template' || tag.endsWith('/>')))) {
      let closeAt = -1
      if (raw === 'script') closeAt = xml ? xmlScriptClose(sniff, tags.lastIndex, rawName) : scriptClose(sniff, tags.lastIndex)
      else if (raw === 'template') closeAt = templateClose(sniff, tags.lastIndex)
      else if (raw !== 'plaintext') {
        const close = new RegExp(`</${raw}(?=[\\t\\n\\f\\r />])`, 'ig')
        close.lastIndex = tags.lastIndex
        closeAt = close.exec(sniff)?.index ?? -1
      }
      if (!xml) {
        const hidden = hiddenMetaCharset(sniff, tags.lastIndex, closeAt < 0 ? sniff.length : closeAt)
        if (hidden.charset) throw unavailable()
        if (raw === 'script') crossingScriptCommentEnd = Math.max(crossingScriptCommentEnd, hidden.crossingCommentEnd)
      }
      if (closeAt < 0) break
      tags.lastIndex = closeAt
      const closingTag = tags.exec(sniff)
      if (!closingTag || closingTag.index !== closeAt) break
      continue
    }
    const charset = declaredMetaCharset(tag)
    if (charset !== undefined) {
      // A byte-prescan comment started in script can hide a later DOM-visible
      // declaration. Do not guess between the two interpretations.
      if (!xml && match.index < crossingScriptCommentEnd) throw unavailable()
      return charset
    }
  }
}

function decodeBodyStream(res, limit, allowCompressed = true) {
  const encoding = (header(res, 'content-encoding') ?? 'identity').trim().toLowerCase()
  if (encoding === '' || encoding === 'identity') {
    return { stream: res, close() {} }
  }
  if (!allowCompressed) throw unavailable()
  const opts = { chunkSize: 16 * 1024, maxOutputLength: limit + 64 * 1024 }
  let decomp
  if (encoding === 'gzip' || encoding === 'x-gzip') decomp = zlib.createGunzip(opts)
  else if (encoding === 'deflate') decomp = zlib.createInflate(opts)
  else if (encoding === 'br') decomp = zlib.createBrotliDecompress(opts)
  else throw unavailable()

  const onResError = err => decomp.destroy(err)
  const onResClose = () => { if (!res.readableEnded) decomp.destroy(unavailable()) }
  res.on('error', onResError)
  res.once('close', onResClose)
  res.pipe(decomp)
  return {
    stream: decomp,
    close() {
      res.off('error', onResError)
      res.off('close', onResClose)
      res.unpipe(decomp)
      decomp.on('error', () => {})
      decomp.destroy()
    },
  }
}

const HEAD_END_RE = /<\/head[\t\n\f\r >]/i
const MIN_HEAD_CUTOFF_BYTES = 32 * 1024

async function htmlPrefix(res, mime, stopAfterHead = false) {
  const prefix = Buffer.alloc(MAX_PREFIX)
  let size = 0
  let truncated = false
  let seenHeadEnd = false
  const decoded = decodeBodyStream(res, MAX_PREFIX, true)
  try {
    for await (const chunk of decoded.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const prevSize = size
      size += bytes.copy(prefix, size)
      if (size === MAX_PREFIX) {
        truncated = true
        break // do not drain/reject a large page just because its body is long
      }
      if (stopAfterHead && !seenHeadEnd) {
        const scanFrom = Math.max(0, prevSize - 8)
        if (HEAD_END_RE.test(prefix.toString('latin1', scanFrom, size))) seenHeadEnd = true
      }
      if (stopAfterHead && seenHeadEnd && size >= MIN_HEAD_CUTOFF_BYTES) {
        truncated = true
        break
      }
    }
  } finally {
    decoded.close()
  }
  const xml = mime.essence === 'application/xhtml+xml'
  let charset = mime.params.get('charset')
  if (charset == null) {
    const sniff = prefix.toString('latin1', 0, Math.min(size, PRIMARY_SNIFF_BYTES))
    charset = metaCharset(sniff, xml)
    if (charset === undefined && size > PRIMARY_SNIFF_BYTES) {
      const extended = prefix.toString('latin1', 0, Math.min(size, EXTENDED_SNIFF_BYTES))
      charset = metaCharset(extended, xml)
    }
  }
  const decoder = new TextDecoder(charset ?? 'utf-8', { fatal: true })
  if (!['utf-8', 'gbk', 'gb18030', 'windows-1252', 'shift_jis', 'big5', 'euc-kr', 'windows-1251'].includes(decoder.encoding)) throw unavailable()
  // A capped/early-stopped prefix may end halfway through a character; don't replace it or discard the valid head.
  const html = decoder.decode(prefix.subarray(0, size), { stream: truncated })
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(html) || !startsWithHtml(html)) throw unavailable()
  return html
}

// JSON is only used for bounded service metadata, never exposed as a raw response to clients.
async function jsonBody(res, limit, allowCompressed = true) {
  let size = 0
  const chunks = []
  const decoded = decodeBodyStream(res, limit, allowCompressed)
  try {
    for await (const chunk of decoded.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > limit) throw unavailable()
      chunks.push(bytes)
    }
  } finally {
    decoded.close()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

function normalizeFallbackMode(value) {
  if (value === 'auto') return 'auto'
  if (value === true || value === 'cloudflare') return 'cloudflare'
  return false
}

async function readChain(url, allowUrl, allowRedirectUrl, resolver, signal, publicDnsFallback, mode, budget, track, cacheState, stopAfterHead = false) {
  const fallbackMode = normalizeFallbackMode(publicDnsFallback)
  const accept = mode === 'json' ? 'application/json' : 'text/html, application/xhtml+xml'
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    const { v4, v6, isFakeOnly } = await resolveSystem(resolver, url.hostname, track)
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    const useCache = hop === 0
    let res
    if (isFakeOnly && fallbackMode) {
      if (fallbackMode === 'auto' && url.protocol === 'https:') {
        res = await connectAutoHttps(url, signal, budget, track, accept, cacheState, `auto:${url.hostname}`, useCache)
      } else {
        res = await connectWithProvider('cloudflare', url, signal, budget, track, accept, cacheState, `cf:${url.hostname}`, useCache)
      }
    } else {
      const ips = validateFamilies(v4, v6)
      res = await openWithFallback(url, ips, signal, budget, track, accept, true, undefined, cacheState)
    }
    try {
      signal.throwIfAborted()
      if (budget.left < 0) throw unavailable()
      if (mode === 'redirect') {
        if (!REDIRECT.has(res.statusCode)) throw unavailable()
        const next = checkedUrl(header(res, 'location'), url, allowRedirectUrl ?? allowUrl)
        if (next.protocol !== 'https:') throw unavailable()
        return next.href
      }
      if (REDIRECT.has(res.statusCode)) {
        if (mode === 'json' || hop >= MAX_REDIRECTS) throw unavailable()
        const next = checkedUrl(header(res, 'location'), url, allowUrl)
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw unavailable()
        url = next
        continue
      }
      if (res.statusCode !== 200 || /^\s*attachment\b/i.test(header(res, 'content-disposition') ?? '')) throw unavailable()
      const mime = new MIMEType(header(res, 'content-type') ?? '')
      if (mode === 'json') {
        const jsonCharset = (mime.params.get('charset') ?? 'utf-8').toLowerCase()
        if (mime.essence !== 'application/json' || (jsonCharset !== 'utf-8' && jsonCharset !== 'utf8')) throw unavailable()
        const data = await jsonBody(res, MAX_PREFIX, true)
        if (budget.left < 0) throw unavailable()
        return data
      }
      if (mime.essence !== 'text/html' && mime.essence !== 'application/xhtml+xml') throw unavailable()
      const html = await htmlPrefix(res, mime, stopAfterHead)
      if (budget.left < 0) throw unavailable()
      return { html, url: url.href, contentType: mime.essence }
    } finally {
      res.destroy() // includes redirects, refused responses, truncated reads and decode errors
    }
  }
}

async function readPublic(input, options, mode) {
  const control = new AbortController(), activity = []
  const track = promise => { activity.push(promise); return promise }
  let resolver, timer, signal, abortListener, callerSignal, work, expired = false
  try {
    const { allowUrl, allowRedirectUrl, publicDnsFallback = false, signal: requestedSignal, budget: token, dnsCache, stopAfterHead = false } = options
    callerSignal = requestedSignal
    const budget = token === undefined ? { left: MAX_WIRE } : budgetStates.get(token)
    const cacheState = dnsCache === undefined ? undefined : dnsCacheStates.get(dnsCache)
    if (!budget || budget.left <= 0 || (dnsCache !== undefined && !cacheState)) throw unavailable()
    signal = callerSignal ? AbortSignal.any([control.signal, callerSignal]) : control.signal
    signal.throwIfAborted()
    const url = checkedUrl(input, undefined, allowUrl)
    if ((mode === 'json' || mode === 'redirect') && url.protocol !== 'https:') throw unavailable()
    resolver = new dns.Resolver({ timeout: 3_000, tries: 1 })
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(unavailable()) }, TOTAL_MS) })
    const aborted = new Promise((_, reject) => {
      abortListener = () => reject(unavailable())
      signal.addEventListener('abort', abortListener, { once: true })
    })
    work = readChain(url, allowUrl, allowRedirectUrl, resolver, signal, publicDnsFallback, mode, budget, track, cacheState, stopAfterHead)
    return await Promise.race([work, deadline, aborted])
  } catch {
    throw unavailable() // never propagate remote text, addresses, paths or DNS/HTTP/TLS error details
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener)
    // Cancellation starts immediately; a caller must not release its slot while
    // DNS, sibling DoH work, responses, requests or sockets can still be active.
    try { control.abort() } catch {}
    try { resolver?.cancel() } catch {}
    if (work) await work.catch(() => {})
    for (let i = 0; i < activity.length;) {
      const end = activity.length
      await Promise.allSettled(activity.slice(i, end))
      i = end // a request may have acquired a socket while the previous batch settled
    }
    clearTimeout(timer)
    let interrupted = expired
    try { interrupted ||= callerSignal?.aborted === true } catch { interrupted = true }
    if (interrupted) throw unavailable()
  }
}

/** Anonymous HTML prefix for server-side metadata extraction only; never serve this HTML to clients. */
export function readPublicHtml(input, options = {}) {
  return readPublic(input, options, 'html')
}

/** Anonymous, bounded HTTPS JSON without redirects; callers restrict their allowed fixed origin and path. */
export function readPublicJson(input, options = {}) {
  return readPublic(input, options, 'json')
}

/** Resolve at most one HTTPS redirect hop without reading any body bytes. */
export function resolvePublicRedirect(input, options = {}) {
  return readPublic(input, options, 'redirect')
}
