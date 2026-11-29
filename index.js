import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import { runFeishuProcess } from './feishu-process.js'
import z from '@deepseek-ai/schemastery'
import { parseLink } from './link-policy.js'
import { createPublicBudget, isPublicPageUrl, readPublicHtml, readPublicJson } from './public-fetch.js'
import { parseNpmPage, extractNpmTitle } from './npm-adapter.js'
import { parseVideoPage, extractVideoTitle } from './video-adapter.js'
import { extractPageTitle } from './title.js'

const ROUTE = '/feishu-link-preview'
const CACHE_TTL_MS = 10 * 60 * 1000
const FAILURE_TTL_MS = 60 * 1000
const MAX_CACHE_ENTRIES = 200
const INSPECT_TIMEOUT_MS = 8000
const ADAPTER_TIMEOUT_MS = 8000 // one deadline across registry lookup and optional HTML fallback
const MAX_INFLIGHT = 8
const MAX_SUBSCRIBERS_PER_JOB = 128
const MAX_FEISHU_INFLIGHT = 2
// Shared by lookup instances while this module is loaded; a timed-out CLI remains
// counted until its wrapper really closes, including across per-profile resets.
const liveFeishuJobs = new Set()
const MAX_TITLE = 200
const CLI_CANDIDATES = [
  process.env.LARK_CLI_PATH,
  '/opt/homebrew/bin/lark-cli',
  '/usr/local/bin/lark-cli',
].filter((candidate) => typeof candidate === 'string' && candidate.length > 0)

let cliPathPromise

export const inject = ['webServer', 'connection']
// Volatile settings are visible to the host configuration form without a remount.
// Never infer privacy consent from environment variables or another profile.
export const Config = z.object({
  cloudflareDnsFallback: z.boolean().default(false).volatile(),
})
const isDoc = kind => kind === 'docx' || kind === 'wiki'

// Validate every public redirect before connecting. Never upgrade an anonymous lookup into a
// credentialed Feishu call or follow GitHub/WeChat into a login/verification flow.
function allowedHop(originalKind, url) {
  const hop = parseLink(url.href)
  if (!hop || isDoc(hop.kind) || !isPublicPageUrl(url)) return false
  if (originalKind !== 'web' && originalKind !== hop.kind) return false
  return hop.lookup === url.href.split('#')[0]
}

// All sources, including lark-cli titles, are untrusted labels. Do not decode HTML
// entities here: a document's title is already plain text rather than HTML markup.
function safeLabel(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu, '')
    .replace(/\s+/gu, ' ').trim()
  if (text.length <= MAX_TITLE) return text
  return text.slice(0, MAX_TITLE - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…'
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body)
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(payload)))
  res.end(payload)
}

function sendEmpty(res, statusCode) {
  res.statusCode = statusCode
  res.setHeader('cache-control', 'no-store')
  res.end()
}

async function resolveCliPath() {
  cliPathPromise ??= (async () => {
    for (const candidate of CLI_CANDIDATES) {
      try {
        await access(candidate, fsConstants.X_OK)
        return candidate
      } catch {
        // Try the next candidate.
      }
    }
    return 'lark-cli'
  })()
  return cliPathPromise
}

export function parseLooseJson(text) {
  if (typeof text !== 'string') return null
  // CLI progress may precede the JSON, but malformed output must not trigger
  // an unbounded number of whole-suffix JSON.parse attempts.
  for (let index = text.indexOf('{'), attempts = 0; index !== -1 && attempts < 8; index = text.indexOf('{', index + 1), attempts++) {
    try {
      const value = JSON.parse(text.slice(index))
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // Progress text before the JSON payload: keep scanning.
    }
  }
  return null
}

async function inspectFeishu(url, signal) {
  signal?.throwIfAborted()
  const cli = await resolveCliPath()
  signal?.throwIfAborted()
  // The public CLI launcher can itself wait on a native child. Killing just the
  // launcher may orphan that child, so abort releases subscribers but the
  // producer keeps its slot until the launched process closes naturally.
  const stdout = await runFeishuProcess(cli, ['drive', '+inspect', '--url', url, '--as', 'user', '--format', 'json'], { signal })
  signal?.throwIfAborted()

  const parsed = parseLooseJson(stdout)
  if (parsed === null) throw new Error('lark-cli did not return JSON')
  if (parsed.ok !== true) {
    const message = parsed?.error?.message ?? parsed?.error?.type ?? 'lark-cli refused the request'
    throw new Error(String(message))
  }

  const data = parsed.data ?? {}
  const title = typeof data.title === 'string' ? data.title.trim() : ''
  if (!title) throw new Error('document title unavailable')
  return title
}

// Per plugin activation, title-only in-memory cache. The public branch gets no lark-cli identity,
// browser state, DSH request headers or fallback that renders/executes the target page.
export function createMetadataLookup({
  inspectDocument = inspectFeishu, readHtml = readPublicHtml, readJson = readPublicJson, publicDnsFallback = false,
} = {}) {
  const cache = new Map(), inflight = new Map(), verifiedNpm = new Map(), verifiedVideos = new Map()
  // Canceled jobs leave the joinable map immediately but retain capacity until their
  // underlying operation actually settles, even if a dependency ignores abort.
  const liveJobs = new Set()
  const unavailable = () => ({ ok: false, error: 'unavailable' })

  // A caller without a signal remains subscribed until completion, preserving the
  // original lookup(target) contract. One caller's abort never cancels its peers.
  function subscribe(key, job, callerSignal) {
    if (job.subscribers >= MAX_SUBSCRIBERS_PER_JOB) return Promise.resolve({ ok: false, error: 'busy' })
    job.subscribers++
    return new Promise(resolve => {
      let active = true
      const finish = value => {
        if (!active) return
        active = false
        callerSignal?.removeEventListener('abort', cancel)
        job.cancelSubscribers.delete(jobCanceled)
        job.finishSubscribers.delete(finish)
        job.subscribers--
        resolve(value)
      }
      const cancel = () => {
        if (!active) return
        finish(unavailable())
        if (job.subscribers === 0 && !job.settled) {
          // A retry can create a distinct job only if a physical slot is available.
          if (inflight.get(key) === job) inflight.delete(key)
          job.controller.abort()
        }
      }
      // Reset must release subscribers immediately even if the producer ignores abort.
      const jobCanceled = () => finish(unavailable())
      callerSignal?.addEventListener('abort', cancel, { once: true })
      job.cancelSubscribers.add(jobCanceled)
      job.finishSubscribers.add(finish)
      if (callerSignal?.aborted) cancel()
      else if (job.controller.signal.aborted) jobCanceled()
    })
  }

  const lookup = async (target, callerSignal) => {
    if (callerSignal?.aborted) return unavailable()
    const key = target.lookup
    const docJob = isDoc(target.kind)
    const cached = cache.get(key)
    if (cached?.expiresAt > Date.now()) return cached.value
    const existing = inflight.get(key)
    if (existing) return subscribe(key, existing, callerSignal)
    if (liveJobs.size >= MAX_INFLIGHT || (docJob && liveFeishuJobs.size >= MAX_FEISHU_INFLIGHT)) return { ok: false, error: 'busy' }
    let jobPublicDnsFallback
    try {
      jobPublicDnsFallback = (typeof publicDnsFallback === 'function' ? publicDnsFallback() : publicDnsFallback) === true
    } catch { return unavailable() }
    // A user-supplied getter can synchronously reenter lookup or reset.
    if (callerSignal?.aborted) return unavailable()
    const reentered = inflight.get(key)
    if (reentered) return subscribe(key, reentered, callerSignal)
    if (liveJobs.size >= MAX_INFLIGHT || (docJob && liveFeishuJobs.size >= MAX_FEISHU_INFLIGHT)) return { ok: false, error: 'busy' }
    const job = { controller: new AbortController(), subscribers: 0, settled: false, cancelSubscribers: new Set(), finishSubscribers: new Set() }
    job.controller.signal.addEventListener('abort', () => {
      if (inflight.get(key) === job) inflight.delete(key)
      for (const cancel of job.cancelSubscribers) cancel()
    }, { once: true })
    liveJobs.add(job)
    if (docJob) liveFeishuJobs.add(job)
    job.promise = Promise.resolve().then(async () => {
      job.controller.signal.throwIfAborted()
      if (isDoc(target.kind)) {
        // The caller deadline is independent of reaping: an unkillable child must
        // not hang subscribers, but continues occupying its physical slot.
        const timer = setTimeout(() => job.controller.abort(), INSPECT_TIMEOUT_MS)
        timer.unref?.()
        try { return await inspectDocument(key, job.controller.signal) }
        finally { clearTimeout(timer) }
      }
      const allowUrl = url => allowedHop(target.kind, url)
      const npm = target.kind === 'web' ? parseNpmPage(target.ref) : null
      const video = target.kind === 'web' ? parseVideoPage(target.ref) : null
      if (npm) {
        // Query/fragment variants can identify the same package and version. Reuse
        // only a previously verified registry result; HTML fallback stays page-specific.
        const verified = verifiedNpm.get(npm.registryUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          return verified.title
        }
        if (verified) verifiedNpm.delete(npm.registryUrl)
      }
      if (video) {
        // Share only verified identity results across supported share-URL variants.
        const verified = verifiedVideos.get(video.metadataUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          return verified.title
        }
        if (verified) verifiedVideos.delete(video.metadataUrl)
      }
      const signal = npm || video ? AbortSignal.any([job.controller.signal, AbortSignal.timeout(ADAPTER_TIMEOUT_MS)]) : job.controller.signal
      const budget = npm || video ? createPublicBudget() : undefined
      if (npm) {
        try {
          // Registry identity is constructed from validated components, never from page metadata.
          // Do not forward the user's query/fragment or follow redirects to another endpoint.
          const data = await readJson(npm.registryUrl, {
            allowUrl: url => url.href === npm.registryUrl,
            publicDnsFallback: jobPublicDnsFallback, signal, budget,
          })
          signal.throwIfAborted()
          const title = extractNpmTitle(npm, data)
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedNpm.set(npm.registryUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            if (verifiedNpm.size > MAX_CACHE_ENTRIES) verifiedNpm.delete(verifiedNpm.keys().next().value)
            return title
          }
        } catch {
          // A normal HTML page may still work when registry metadata is unavailable.
        }
        signal.throwIfAborted()
      }
      if (video) {
        try {
          // Both URL and video identity come from a strict allowlisted parser.
          // The transport follows no redirects and never forwards the share query.
          const data = await readJson(video.metadataUrl, {
            allowUrl: url => url.href === video.metadataUrl,
            publicDnsFallback: jobPublicDnsFallback, signal, budget,
          })
          signal.throwIfAborted()
          const title = extractVideoTitle(video, data)
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedVideos.set(video.metadataUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            if (verifiedVideos.size > MAX_CACHE_ENTRIES) verifiedVideos.delete(verifiedVideos.keys().next().value)
            return title
          }
        } catch {
          // Public HTML may still be usable if the official JSON is unavailable.
        }
        signal.throwIfAborted()
      }
      const page = await readHtml(key, { allowUrl, publicDnsFallback: jobPublicDnsFallback, signal, budget })
      signal.throwIfAborted()
      return extractPageTitle(page.html, parseLink(String(page.url))?.kind ?? target.kind, page.contentType)
    }).then(title => {
      job.controller.signal.throwIfAborted()
      const label = safeLabel(title)
      if (!label) throw Error('no usable title')
      return { ok: true, kind: target.kind, title: label }
    }).catch(unavailable).then(value => {
      // An abandoned, late job must neither poison a retry nor replace its cache.
      if (!job.controller.signal.aborted && inflight.get(key) === job) {
        cache.delete(key)
        let expiresAt = Date.now() + (value.ok ? CACHE_TTL_MS : FAILURE_TTL_MS)
        // A page derived from verified npm data must not outlive that data.
        if (value.ok && job.cacheExpiresAt !== undefined) expiresAt = Math.min(expiresAt, job.cacheExpiresAt)
        cache.set(key, { value, expiresAt })
        if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
      }
      return value
    }).finally(() => {
      job.settled = true
      liveJobs.delete(job)
      if (docJob) liveFeishuJobs.delete(job)
      if (inflight.get(key) === job) inflight.delete(key)
    })
    // One settlement handler per physical job, not per subscriber: canceled
    // waiters can be removed without leaving closures on an unresolved promise.
    job.promise.then(
      value => { for (const finish of [...job.finishSubscribers]) finish(value) },
      () => { for (const finish of [...job.finishSubscribers]) finish(unavailable()) },
    )
    inflight.set(key, job)
    return subscribe(key, job, callerSignal)
  }
  lookup.reset = () => {
    cache.clear()
    verifiedNpm.clear()
    verifiedVideos.clear()
    inflight.clear()
    // Snapshot first: abort listeners may synchronously start a new job.
    for (const job of [...liveJobs]) job.controller.abort()
  }
  return lookup
}

export function createHandler(ctx, metadataFor = createMetadataLookup()) {
  return async (req, res) => {
    try {
      const admission = ctx.connection.admit(req)
      if ('rejection' in admission) return sendEmpty(res, admission.rejection)
      const site = req.headers?.['sec-fetch-site']
      if (admission.peer.principal.kind !== 'owner' || (site !== undefined && site !== 'same-origin')) return sendEmpty(res, 403)
    } catch { return sendEmpty(res, 403) }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // Same-site pages can send Strict cookies through <img> without an Origin.
    // This non-simple header requires cross-origin browser fetches to preflight;
    // OPTIONS is not permitted above. It supplements, never replaces, owner auth.
    if (req.method === 'GET' && req.headers?.['x-dsh-inline-preview'] !== '1') return sendEmpty(res, 403)

    let requested
    try {
      requested = new URL(String(req.url), 'http://dsh.internal').searchParams.get('url')
    } catch {
      requested = null
    }
    const target = parseLink(requested)
    if (!target || (!isDoc(target.kind) && !isPublicPageUrl(new URL(target.lookup)))) {
      sendJson(res, 400, { ok: false, error: 'invalid-url' })
      return
    }
    if (req.method === 'HEAD') return sendEmpty(res, 200)

    const controller = new AbortController()
    const disconnect = () => controller.abort()
    // IncomingMessage 'close' also occurs for a normally completed request. A
    // premature ServerResponse 'close', however, means no consumer remains.
    const requestClosed = () => { if (req.aborted === true || req.complete === false) disconnect() }
    const responseClosed = () => { if (res.writableFinished !== true) disconnect() }
    const alreadyClosed = () => req.aborted === true ||
      (req.complete === false && req.destroyed === true) ||
      (res.destroyed === true && res.writableFinished !== true)
    req.once?.('aborted', disconnect)
    req.once?.('close', requestClosed)
    res.once?.('close', responseClosed)
    try {
      if (alreadyClosed()) disconnect()
      if (controller.signal.aborted) return
      const result = await metadataFor(target, controller.signal)
      if (!controller.signal.aborted && !alreadyClosed()) sendJson(res, 200, result)
    } finally {
      req.removeListener?.('aborted', disconnect)
      req.removeListener?.('close', requestClosed)
      res.removeListener?.('close', responseClosed)
    }
  }
}

export function apply(ctx, config = Config({})) {
  // Sample the owning profile's explicit, default-off choice for each new job.
  const metadataFor = createMetadataLookup({
    publicDnsFallback: () => config.cloudflareDnsFallback.get() === true,
  })
  ctx.on('loader/volatile-update', paths => {
    if (Array.isArray(paths) && paths.some(path => Array.isArray(path) && path[0] === 'cloudflareDnsFallback')) {
      // Stop work using the old choice and never retain its positive or negative cache.
      metadataFor.reset()
    }
  })
  ctx.effect(() => () => metadataFor.reset(), 'link-preview: cancel pending lookups')
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        handler: createHandler(ctx, metadataFor),
      }),
    'feishu-link-preview: document metadata route',
  )
}
