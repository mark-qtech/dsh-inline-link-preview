import http2 from 'node:http2'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { MIMEType } from 'node:util'
import { header, jsonBody } from './charset.js'
import { H2TransportError, openPage, openWithFallback, trackClose } from './http-pool.js'
import {
  DEFAULT_DNS_TTL_MS,
  MAX_DNS_CACHE_ENTRIES,
  MAX_DNS_RESPONSE,
  MAX_DNS_TTL_MS,
  MIN_DNS_TTL_MS,
  SYS_DNS_TTL_MS,
  fakeV4,
  unavailable,
  validateFamilies,
} from './ssrf.js'

export const dnsCacheStates = new WeakMap()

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

// An opaque token holds short-TTL validated DoH results across initial hops only,
// plus pooled HTTP/2 DoH sessions cleared on reset. Redirects always resolve fresh.
export function createDnsCache() {
  const state = {
    entries: new Map(),
    systemDns: new Map(),
    h2Sessions: new Map(),
    targetH2Sessions: new Map(),
    pendingTargetDials: new Map(),
  }
  const token = Object.freeze({
    clear() {
      state.entries.clear()
      state.systemDns.clear()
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
      for (const entry of state.pendingTargetDials.values()) {
        try { entry.abortAll?.() } catch {}
      }
      state.pendingTargetDials.clear()
    },
  })
  dnsCacheStates.set(token, state)
  return token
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

export async function resolveSystem(resolver, host, track) {
  async function records(family) {
    try {
      return await resolver[`resolve${family}`](`${host}.`)
    } catch (error) {
      if (error?.code === 'ENODATA') return []
      throw error
    }
  }
  const [v4, v6] = await Promise.all([track(records(4)), track(records(6))])
  if (!Array.isArray(v4) || !Array.isArray(v6) || (!v4.length && !v6.length) || v4.length + v6.length > 64) throw unavailable()
  const isFakeOnly = v4.length > 0 && v6.length === 0 && v4.every(ip => isIP(ip) === 4 && fakeV4.check(ip, 'ipv4'))
  return { v4, v6, isFakeOnly }
}

export async function resolveSystemCached(resolver, host, track, cacheState, useCache) {
  const sysEntries = cacheState?.systemDns
  if (useCache && sysEntries) {
    const cached = sysEntries.get(host)
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        return { v4: [...cached.v4], v6: [...cached.v6], isFakeOnly: cached.isFakeOnly, fromCache: true }
      }
      sysEntries.delete(host)
    }
  }
  const fresh = await resolveSystem(resolver, host, track)
  if (useCache && sysEntries) {
    sysEntries.delete(host)
    sysEntries.set(host, {
      v4: [...fresh.v4],
      v6: [...fresh.v6],
      isFakeOnly: fresh.isFakeOnly,
      expiresAt: Date.now() + SYS_DNS_TTL_MS,
    })
    if (sysEntries.size > MAX_DNS_CACHE_ENTRIES) {
      sysEntries.delete(sysEntries.keys().next().value)
    }
  }
  return { ...fresh, fromCache: false }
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

export async function connectWithProvider(providerName, url, signal, budget, track, accept, cacheState, cacheKey, useCache) {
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

export async function connectAutoHttps(url, signal, budget, track, accept, cacheState, cacheKey, useCache) {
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
