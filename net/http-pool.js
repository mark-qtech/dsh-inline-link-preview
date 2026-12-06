import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { Transform } from 'node:stream'
import tls from 'node:tls'
import {
  HAPPY_EYEBALLS_DELAY_MS,
  MAX_IP_TRIES,
  MAX_TARGET_H2_SESSIONS,
  PER_IP_CONNECT_MS,
  TARGET_ACCEPT_ENCODING,
  TARGET_H2_IDLE_MS,
  USER_AGENT,
  unavailable,
} from './ssrf.js'

export class H2TransportError extends Error {}

// A request or response can finish before its unpooled socket closes; retain all until close.
export function trackClose(emitter, track) {
  track(new Promise(resolve => {
    if (emitter.closed) resolve()
    else emitter.once('close', resolve)
  }))
}

export function touchLru(map, key, value, max, onEvict) {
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

export function closeTargetH2Entry(entry) {
  try { entry?.session?.close() } catch {}
}

export function createTargetH2Entry(cacheState, key, url, socket) {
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

export function connectAlpnTls(ip, servername, signal, track) {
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

export function openH2Stream(cacheState, key, entry, url, signal, budget, track, accept = 'text/html, application/xhtml+xml') {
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

export async function dialSharedAlpnTls(cacheState, key, url, dialFn, signal, track) {
  signal.throwIfAborted()
  if (!cacheState?.pendingTargetDials) {
    const socket = await dialFn(signal, track)
    return { kind: 'socket', socket }
  }
  const existingH2 = cacheState.targetH2Sessions.get(key)
  if (existingH2 && !existingH2.session.closed && !existingH2.session.destroyed) {
    touchLru(cacheState.targetH2Sessions, key, existingH2, MAX_TARGET_H2_SESSIONS, closeTargetH2Entry)
    return { kind: 'h2', entry: existingH2 }
  }

  let pending = cacheState.pendingTargetDials.get(key)
  if (pending && (pending.settled || pending.controller.signal.aborted)) pending = null
  if (!pending) {
    const controller = new AbortController()
    const dialActivity = []
    const dialTrack = promise => { dialActivity.push(promise); return promise }
    pending = {
      controller,
      waiters: new Set(),
      dialActivity,
      abortAll() { controller.abort() },
      settled: false,
      socket: null,
      error: null,
      h2Entry: null,
      firstAssigned: false,
    }
    cacheState.pendingTargetDials.set(key, pending)
    pending.promise = (async () => {
      try {
        const socket = await dialFn(controller.signal, dialTrack)
        pending.socket = socket
        if (controller.signal.aborted || pending.waiters.size === 0 || socket.destroyed || !socket.readable || !socket.writable) {
          trackClose(socket, dialTrack)
          try { socket.destroy() } catch {}
          throw unavailable()
        }
        if (socket.alpnProtocol === 'h2') {
          pending.h2Entry = createTargetH2Entry(cacheState, key, url, socket)
        }
      } catch (err) {
        pending.error = err ?? unavailable()
      } finally {
        pending.settled = true
        if (cacheState.pendingTargetDials.get(key) === pending) cacheState.pendingTargetDials.delete(key)
      }
    })()
  }

  return await new Promise((resolve, reject) => {
    if (signal.aborted) {
      if (pending.waiters.size === 0 && !pending.settled) {
        if (cacheState.pendingTargetDials.get(key) === pending) cacheState.pendingTargetDials.delete(key)
        pending.controller.abort()
        for (const p of pending.dialActivity) track(p)
        track(pending.promise.then(() => Promise.allSettled(pending.dialActivity)))
      }
      reject(unavailable())
      return
    }
    let done = false
    const waiter = {}
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      pending.waiters.delete(waiter)
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      if (pending.waiters.size === 0 && !pending.settled) {
        if (cacheState.pendingTargetDials.get(key) === pending) cacheState.pendingTargetDials.delete(key)
        pending.controller.abort()
        for (const p of pending.dialActivity) track(p)
        track(pending.promise.then(() => Promise.allSettled(pending.dialActivity)))
      }
      reject(unavailable())
    }
    pending.waiters.add(waiter)
    signal.addEventListener('abort', onAbort, { once: true })

    pending.promise.then(() => {
      if (done) return
      done = true
      cleanup()
      if (!pending.h2Entry) {
        for (const p of pending.dialActivity) track(p)
      }
      if (pending.error || !pending.socket) {
        reject(pending.error ?? unavailable())
        return
      }
      if (pending.h2Entry) {
        if (pending.h2Entry.session.closed || pending.h2Entry.session.destroyed) {
          reject(unavailable())
          return
        }
        resolve({ kind: 'h2', entry: pending.h2Entry })
        return
      }
      if (!pending.firstAssigned) {
        pending.firstAssigned = true
        resolve({ kind: 'socket', socket: pending.socket })
      } else {
        resolve({ kind: 'retry-own' })
      }
    })
  })
}

export async function openTargetHttps(url, ip, signal, budget, track, accept = 'text/html, application/xhtml+xml', cacheState) {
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
  const dialFn = (dialSignal, dialTrack) => connectAlpnTls(ip, url.hostname, dialSignal, dialTrack)
  let dialed = await dialSharedAlpnTls(cacheState, key, url, dialFn, signal, track)
  if (dialed.kind === 'retry-own') {
    dialed = { kind: 'socket', socket: await dialFn(signal, track) }
  }
  if (dialed.kind === 'h2') {
    const entry = dialed.entry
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
  const socket = dialed.socket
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
export function openPage(url, address, signal, budget, track, accept = 'text/html, application/xhtml+xml', identify = false, existingSocket) {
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

export async function openWithFallback(url, ips, signal, budget, track, accept, identify, attempted, cacheState) {
  signal.throwIfAborted()
  if (budget.left <= 0) throw unavailable()

  const triedIps = attempted ?? new Set()
  const pickNextIp = () => {
    for (const ip of ips) {
      if (triedIps.has(ip)) continue
      triedIps.add(ip)
      return ip
    }
    return null
  }
  const hasMoreIps = () => ips.some(ip => !triedIps.has(ip))

  const openOne = (ip, attemptSignal) => {
    if (identify && cacheState && url.protocol === 'https:') {
      return openTargetHttps(url, ip, attemptSignal, budget, track, accept, cacheState)
    }
    return openPage(url, ip, attemptSignal, budget, track, accept, identify)
  }

  const firstIp = pickNextIp()
  if (!firstIp) throw unavailable()

  if (MAX_IP_TRIES <= 1 || !hasMoreIps()) {
    return await openOne(firstIp, signal)
  }

  return await new Promise((resolve, reject) => {
    let settled = false
    let tried = 0
    let finished = 0
    let lastError = null
    let staggerTimer
    const active = []

    const clearStagger = () => {
      if (staggerTimer !== undefined) {
        clearTimeout(staggerTimer)
        staggerTimer = undefined
      }
    }

    const cleanupAll = () => {
      clearStagger()
      signal.removeEventListener('abort', onOuterAbort)
      for (const a of active) {
        if (a.timer !== undefined) {
          clearTimeout(a.timer)
          a.timer = undefined
        }
      }
    }

    const finishWin = (res, winner) => {
      if (settled) {
        try { res.destroy() } catch {}
        return
      }
      settled = true
      cleanupAll()
      for (const a of active) {
        if (a !== winner) {
          try { a.control.abort() } catch {}
        }
      }
      resolve(res)
    }

    const onOuterAbort = () => {
      if (settled) return
      settled = true
      cleanupAll()
      for (const a of active) {
        try { a.control.abort() } catch {}
      }
      reject(unavailable())
    }

    if (signal.aborted) {
      onOuterAbort()
      return
    }
    signal.addEventListener('abort', onOuterAbort, { once: true })

    const launchIp = ip => {
      if (settled || signal.aborted || budget.left <= 0) return false
      tried++
      const control = new AbortController()
      const attemptSignal = AbortSignal.any([signal, control.signal])
      const entry = { ip, control, timer: undefined }
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        control.abort()
      }, PER_IP_CONNECT_MS)
      entry.timer?.unref?.()
      active.push(entry)

      ;(async () => await openOne(ip, attemptSignal))().then(
        res => {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
          finishWin(res, entry)
        },
        err => {
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
          finished++
          lastError = err
          if (settled) return
          if (signal.aborted || budget.left < 0) {
            settled = true
            cleanupAll()
            reject(unavailable())
            return
          }
          if (tried < MAX_IP_TRIES) {
            clearStagger()
            const nextIp = pickNextIp()
            if (nextIp && launchIp(nextIp)) return
          }
          if (finished >= tried) {
            settled = true
            cleanupAll()
            reject(lastError ?? unavailable())
          }
        },
      )
      return true
    }

    launchIp(firstIp)
    if (!settled && tried < MAX_IP_TRIES && hasMoreIps()) {
      staggerTimer = setTimeout(() => {
        staggerTimer = undefined
        if (settled || signal.aborted || budget.left <= 0 || tried >= MAX_IP_TRIES) return
        const nextIp = pickNextIp()
        if (nextIp) launchIp(nextIp)
      }, HAPPY_EYEBALLS_DELAY_MS)
      staggerTimer?.unref?.()
    }
  })
}
