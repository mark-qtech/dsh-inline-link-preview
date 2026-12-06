import net from 'node:net'
import tls from 'node:tls'
import { createTargetH2Entry, H2TransportError, openH2Stream, openPage, touchLru, trackClose } from './http-pool.js'
import { isPublicPageUrl, MAX_TARGET_H2_SESSIONS, unavailable } from './ssrf.js'

const MAX_PROXY_HEADER_BYTES = 8 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function matchesNoProxy(noProxyRaw, targetHostname) {
  if (typeof noProxyRaw !== 'string' || !noProxyRaw.trim()) return false
  const target = targetHostname.toLowerCase()
  for (const item of noProxyRaw.split(',')) {
    const trimmed = item.trim().toLowerCase()
    if (!trimmed) continue
    if (trimmed === '*') return true
    const bare = trimmed.replace(/:\d+$/, '').replace(/^\./, '')
    if (!bare) continue
    if (target === bare || target.endsWith('.' + bare)) return true
  }
  return false
}

export function inspectLoopbackProxy(env = process.env, targetUrl) {
  if (!env || typeof env !== 'object') return { status: 'unset' }
  if (targetUrl && matchesNoProxy(env.NO_PROXY ?? env.no_proxy ?? '', targetUrl.hostname)) {
    return { status: 'unset' }
  }
  const protocol = targetUrl?.protocol === 'http:' ? 'http:' : 'https:'
  const raw = protocol === 'http:'
    ? (env.HTTP_PROXY ?? env.http_proxy ?? '')
    : (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '')
  if (typeof raw !== 'string' || !raw.trim()) return { status: 'unset' }
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    return { status: 'rejected' }
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password ||
      (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
    return { status: 'rejected' }
  }
  const host = parsed.hostname.toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) return { status: 'rejected' }
  const port = parsed.port ? Number(parsed.port) : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { status: 'rejected' }
  return {
    status: 'ok',
    host,
    connectHost: host === '[::1]' || host === '::1' ? '::1' : '127.0.0.1',
    port,
  }
}

function openConnectTunnel(proxy, targetUrl, signal, budget, track) {
  return new Promise((resolve, reject) => {
    if (signal.aborted || !isPublicPageUrl(targetUrl)) { reject(unavailable()); return }
    const targetPort = targetUrl.protocol === 'https:' ? 443 : 80
    let settled = false
    const socket = net.connect({ host: proxy.connectHost, port: proxy.port })
    const chunks = []
    let size = 0

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      socket.off('connect', onConnect)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const fail = () => {
      if (settled) return
      settled = true
      cleanup()
      trackClose(socket, track)
      try { socket.destroy() } catch {}
      reject(unavailable())
    }
    const onAbort = fail
    const onError = fail
    const onClose = fail
    const onConnect = () => {
      if (settled) return
      try {
        socket.write(`CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\nHost: ${targetUrl.hostname}:${targetPort}\r\nConnection: close\r\n\r\n`)
      } catch {
        fail()
      }
    }
    const onData = chunk => {
      if (settled) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      budget.left -= bytes.length
      size += bytes.length
      if (budget.left < 0 || size > MAX_PROXY_HEADER_BYTES) { fail(); return }
      chunks.push(bytes)
      const combined = Buffer.concat(chunks, size)
      const endIdx = combined.indexOf('\r\n\r\n')
      if (endIdx < 0) return
      const headText = combined.subarray(0, endIdx).toString('latin1')
      const statusLine = headText.split('\r\n', 1)[0] ?? ''
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) { fail(); return }
      settled = true
      cleanup()
      const leftover = combined.subarray(endIdx + 4)
      if (leftover.length > 0 && typeof socket.unshift === 'function') socket.unshift(leftover)
      resolve(socket)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', onConnect)
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

function upgradeTunnelTls(tunnelSocket, servername, signal, track) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      trackClose(tunnelSocket, track)
      try { tunnelSocket.destroy() } catch {}
      reject(unavailable())
      return
    }
    let settled = false
    const tlsSocket = tls.connect({
      socket: tunnelSocket,
      servername,
      ALPNProtocols: ['h2', 'http/1.1'],
      rejectUnauthorized: true,
    })
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
      tlsSocket.off('secureConnect', onSecureConnect)
      tlsSocket.off('error', onError)
      tlsSocket.off('close', onClose)
    }
    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      trackClose(tlsSocket, track)
      trackClose(tunnelSocket, track)
      try { tlsSocket.destroy() } catch {}
      try { tunnelSocket.destroy() } catch {}
      reject(err)
    }
    const onAbort = () => fail(unavailable())
    const onError = err => fail(err)
    const onClose = () => fail(unavailable())
    const onSecureConnect = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(tlsSocket)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    tlsSocket.once('secureConnect', onSecureConnect)
    tlsSocket.once('error', onError)
    tlsSocket.once('close', onClose)
  })
}

export async function connectViaLoopbackProxy({ proxy, url, signal, budget, track, accept, cacheState }) {
  if (!isPublicPageUrl(url) || !proxy || proxy.status !== 'ok') throw unavailable()
  if (url.protocol === 'https:' && cacheState) {
    const h2Key = `proxy:${proxy.connectHost}:${proxy.port}|${url.hostname}`
    const existing = cacheState.targetH2Sessions.get(h2Key)
    if (existing && !existing.session.closed && !existing.session.destroyed) {
      touchLru(cacheState.targetH2Sessions, h2Key, existing, MAX_TARGET_H2_SESSIONS, entry => {
        try { entry?.session?.close() } catch {}
      })
      try {
        return await openH2Stream(cacheState, h2Key, existing, url, signal, budget, track, accept)
      } catch (error) {
        if (!(error instanceof H2TransportError)) throw error
        signal.throwIfAborted()
        if (budget.left <= 0) throw unavailable()
        if (cacheState.targetH2Sessions.get(h2Key) === existing) cacheState.targetH2Sessions.delete(h2Key)
      }
    }
  }

  const tunnelSocket = await openConnectTunnel(proxy, url, signal, budget, track)
  if (url.protocol === 'https:') {
    const tlsSocket = await upgradeTunnelTls(tunnelSocket, url.hostname, signal, track)
    if (signal.aborted || tlsSocket.destroyed) {
      trackClose(tlsSocket, track)
      try { tlsSocket.destroy() } catch {}
      throw unavailable()
    }
    if (tlsSocket.alpnProtocol === 'h2' && cacheState) {
      const h2Key = `proxy:${proxy.connectHost}:${proxy.port}|${url.hostname}`
      const entry = createTargetH2Entry(cacheState, h2Key, url, tlsSocket)
      return await openH2Stream(cacheState, h2Key, entry, url, signal, budget, track, accept)
    }
    try {
      return await openPage(url, proxy.connectHost, signal, budget, track, accept, true, tlsSocket)
    } catch (error) {
      trackClose(tlsSocket, track)
      try { tlsSocket.destroy() } catch {}
      throw error
    }
  }

  try {
    return await openPage(url, proxy.connectHost, signal, budget, track, accept, true, tunnelSocket)
  } catch (error) {
    trackClose(tunnelSocket, track)
    try { tunnelSocket.destroy() } catch {}
    throw error
  }
}
