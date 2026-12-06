import { execFile } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import { createTargetH2Entry, dialSharedAlpnTls, H2TransportError, openH2Stream, openPage, touchLru, trackClose } from './http-pool.js'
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

function parseLoopbackProxyValue(raw) {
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

export function inspectLoopbackProxy(env = process.env, targetUrl, proxyUrl = '') {
  if (targetUrl && env && typeof env === 'object' && matchesNoProxy(env.NO_PROXY ?? env.no_proxy ?? '', targetUrl.hostname)) {
    return { status: 'unset' }
  }
  if (typeof proxyUrl === 'string' && proxyUrl.trim()) {
    return parseLoopbackProxyValue(proxyUrl)
  }
  if (!env || typeof env !== 'object') return { status: 'unset' }
  const protocol = targetUrl?.protocol === 'http:' ? 'http:' : 'https:'
  const raw = protocol === 'http:'
    ? (env.HTTP_PROXY ?? env.http_proxy ?? '')
    : (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '')
  return parseLoopbackProxyValue(raw)
}

function formatLoopbackHttpCandidate(rawHost, rawPort) {
  if (typeof rawHost !== 'string' || !rawHost.trim()) return ''
  const host = rawHost.trim()
  const portNum = Number(rawPort)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return ''
  const hostPart = host === '::1' ? '[::1]' : host
  const candidate = `http://${hostPart}:${portNum}`
  return parseLoopbackProxyValue(candidate).status === 'ok' ? candidate : ''
}

export function parseScutilProxy(stdout, protocol = 'https:') {
  if (typeof stdout !== 'string' || !stdout.trim()) return ''
  const fields = new Map()
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line)
    if (m) fields.set(m[1], m[2])
  }
  const tryScheme = prefix => {
    if (fields.get(`${prefix}Enable`) !== '1') return ''
    return formatLoopbackHttpCandidate(fields.get(`${prefix}Proxy`) ?? '', fields.get(`${prefix}Port`) ?? '')
  }
  if (protocol === 'http:') return tryScheme('HTTP')
  return tryScheme('HTTPS') || tryScheme('HTTP')
}

export function parseWindowsRegProxy(stdout, protocol = 'https:') {
  if (typeof stdout !== 'string' || !stdout.trim()) return ''
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)\b/im.exec(stdout)
  if (!enableMatch || Number.parseInt(enableMatch[1], 16) !== 1) return ''
  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/im.exec(stdout)
  if (!serverMatch) return ''
  const raw = serverMatch[1].trim()
  if (!raw) return ''
  let selected = ''
  if (raw.includes('=')) {
    const map = new Map()
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      const k = part.slice(0, idx).trim().toLowerCase()
      const v = part.slice(idx + 1).trim()
      if (k && v) map.set(k, v)
    }
    selected = protocol === 'http:' ? (map.get('http') ?? '') : (map.get('https') ?? map.get('http') ?? '')
  } else {
    selected = raw
  }
  if (!selected) return ''
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(selected) ? selected : `http://${selected}`
  return parseLoopbackProxyValue(candidate).status === 'ok' ? candidate : ''
}

export function createSystemProxyDetector({ platform = process.platform, execFileFn, ttlMs = 30_000 } = {}) {
  const exec = execFileFn ?? ((cmd, args, opts) => new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  }))
  let cached = null
  let inflight = null
  let gen = 0

  async function probeNow() {
    try {
      if (platform === 'darwin') {
        const out = await exec('/usr/sbin/scutil', ['--proxy'], { timeout: 800, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 })
        return { httpsUrl: parseScutilProxy(out, 'https:'), httpUrl: parseScutilProxy(out, 'http:') }
      }
      if (platform === 'win32') {
        const out = await exec('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeout: 800, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 })
        return { httpsUrl: parseWindowsRegProxy(out, 'https:'), httpUrl: parseWindowsRegProxy(out, 'http:') }
      }
    } catch {}
    return { httpsUrl: '', httpUrl: '' }
  }

  return {
    async detect(protocol = 'https:') {
      const now = Date.now()
      if (cached && cached.expiresAt > now) {
        return protocol === 'http:' ? cached.httpUrl : cached.httpsUrl
      }
      if (!inflight) {
        const myGen = gen
        inflight = probeNow().then(result => {
          if (gen === myGen) cached = { ...result, expiresAt: Date.now() + ttlMs }
          return result
        }).finally(() => {
          inflight = null
        })
      }
      const res = await inflight
      return protocol === 'http:' ? res.httpUrl : res.httpsUrl
    },
    invalidate() {
      gen++
      cached = null
      inflight = null
    },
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
  if (!isPublicPageUrl(url) || !proxy || proxy.status !== 'ok' || !budget || budget.left <= 0) throw unavailable()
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

  if (url.protocol === 'https:') {
    let tlsSocket
    if (cacheState) {
      const h2Key = `proxy:${proxy.connectHost}:${proxy.port}|${url.hostname}`
      const dialFn = async (dialSignal, dialTrack) => {
        const tunnelSocket = await openConnectTunnel(proxy, url, dialSignal, budget, dialTrack)
        return await upgradeTunnelTls(tunnelSocket, url.hostname, dialSignal, dialTrack)
      }
      let dialed = await dialSharedAlpnTls(cacheState, h2Key, url, dialFn, signal, track)
      if (dialed.kind === 'retry-own') {
        dialed = { kind: 'socket', socket: await dialFn(signal, track) }
      }
      if (dialed.kind === 'h2') {
        const entry = dialed.entry
        try {
          return await openH2Stream(cacheState, h2Key, entry, url, signal, budget, track, accept)
        } catch (error) {
          if (signal.aborted && cacheState.targetH2Sessions.get(h2Key) === entry && entry.active === 0) {
            cacheState.targetH2Sessions.delete(h2Key)
            try { entry.session.close() } catch {}
          }
          throw error
        }
      }
      tlsSocket = dialed.socket
    } else {
      const tunnelSocket = await openConnectTunnel(proxy, url, signal, budget, track)
      tlsSocket = await upgradeTunnelTls(tunnelSocket, url.hostname, signal, track)
    }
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

  const tunnelSocket = await openConnectTunnel(proxy, url, signal, budget, track)
  try {
    return await openPage(url, proxy.connectHost, signal, budget, track, accept, true, tunnelSocket)
  } catch (error) {
    trackClose(tunnelSocket, track)
    try { tunnelSocket.destroy() } catch {}
    throw error
  }
}
