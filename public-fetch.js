import dns from 'node:dns/promises'
import { MIMEType } from 'node:util'
import { header, htmlPrefix, jsonBody } from './net/charset.js'
import { connectAutoHttps, connectWithProvider, dnsCacheStates, resolveSystemCached } from './net/doh.js'
import { openWithFallback } from './net/http-pool.js'
import {
  connectViaLoopbackProxy,
  createSystemProxyDetector,
  inspectLoopbackProxy,
  parseScutilProxy,
  parseWindowsRegProxy,
} from './net/proxy.js'
import {
  MAX_REDIRECTS,
  MAX_WIRE,
  REDIRECT,
  TOTAL_MS,
  budgetStates,
  checkedUrl,
  createPublicBudget,
  isPublicPageUrl,
  unavailable,
  validateFamilies,
} from './net/ssrf.js'

export { createDnsCache } from './net/doh.js'
export { createSystemProxyDetector, inspectLoopbackProxy, parseScutilProxy, parseWindowsRegProxy }
export { createPublicBudget, isPublicPageUrl }

function normalizeFallbackMode(value) {
  if (value === 'auto') return 'auto'
  if (value === true || value === 'cloudflare') return 'cloudflare'
  return false
}

async function readChain(url, allowUrl, allowRedirectUrl, resolver, signal, publicDnsFallback, proxyMode, proxyUrl, env, mode, budget, track, cacheState, stopAfterHead = false) {
  const fallbackMode = normalizeFallbackMode(publicDnsFallback)
  const accept = mode === 'json' ? 'application/json' : 'text/html, application/xhtml+xml'
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    const proxy = proxyMode === 'env' ? inspectLoopbackProxy(env, url, proxyUrl) : { status: 'unset' }
    if (proxy.status === 'rejected') throw unavailable()

    let res
    if (proxy.status === 'ok') {
      res = await connectViaLoopbackProxy({ proxy, url, signal, budget, track, accept, cacheState })
    } else {
      const useCache = hop === 0
      let sys = await resolveSystemCached(resolver, url.hostname, track, cacheState, useCache)
      signal.throwIfAborted()
      if (budget.left <= 0) throw unavailable()
      const connectResolved = async info => {
        if (info.isFakeOnly && fallbackMode) {
          if (fallbackMode === 'auto' && url.protocol === 'https:') {
            return await connectAutoHttps(url, signal, budget, track, accept, cacheState, `auto:${url.hostname}`, useCache)
          }
          return await connectWithProvider('cloudflare', url, signal, budget, track, accept, cacheState, `cf:${url.hostname}`, useCache)
        }
        const ips = validateFamilies(info.v4, info.v6)
        return await openWithFallback(url, ips, signal, budget, track, accept, true, undefined, cacheState)
      }
      try {
        res = await connectResolved(sys)
      } catch (err) {
        if (!sys.fromCache || signal.aborted || budget.left <= 0) throw err
        cacheState?.systemDns?.delete(url.hostname)
        sys = await resolveSystemCached(resolver, url.hostname, track, cacheState, useCache)
        signal.throwIfAborted()
        if (budget.left <= 0) throw unavailable()
        res = await connectResolved(sys)
      }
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
        const data = await jsonBody(res, 128 * 1024, true)
        if (budget.left < 0) throw unavailable()
        return data
      }
      if (mime.essence !== 'text/html' && mime.essence !== 'application/xhtml+xml') throw unavailable()
      const html = await htmlPrefix(res, mime, stopAfterHead)
      if (budget.left < 0) throw unavailable()
      return { html, url: url.href, contentType: mime.essence }
    } finally {
      res.destroy()
    }
  }
}

async function readPublic(input, options, mode) {
  const control = new AbortController(), activity = []
  const track = promise => { activity.push(promise); return promise }
  let resolver, timer, signal, abortListener, callerSignal, work, expired = false
  try {
    const {
      allowUrl,
      allowRedirectUrl,
      publicDnsFallback = false,
      proxyMode = 'off',
      proxyUrl = '',
      env = process.env,
      signal: requestedSignal,
      budget: token,
      dnsCache,
      stopAfterHead = false,
    } = options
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
    work = readChain(url, allowUrl, allowRedirectUrl, resolver, signal, publicDnsFallback, proxyMode, proxyUrl, env, mode, budget, track, cacheState, stopAfterHead)
    return await Promise.race([work, deadline, aborted])
  } catch {
    throw unavailable()
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener)
    try { control.abort() } catch {}
    try { resolver?.cancel() } catch {}
    if (work) await work.catch(() => {})
    for (let i = 0; i < activity.length;) {
      const end = activity.length
      await Promise.allSettled(activity.slice(i, end))
      i = end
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
