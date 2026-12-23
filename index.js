import os from 'node:os'
import z from '@deepseek-ai/schemastery'
import { extractGitHubCliTitle, githubCliArgs, parseGitHubResource } from './adapters/github-cli.js'
import { buildBinaryCandidates, createBinaryResolver, runCliProcess } from './cli-process.js'
import { runFeishuProcess } from './feishu-process.js'
import { parseLink } from './link-policy.js'
import { extractNpmTitle, parseNpmPage } from './npm-adapter.js'
import {
  createDnsCache,
  createPublicBudget,
  createSystemProxyDetector,
  inspectLoopbackProxy,
  isPublicPageUrl,
  readPublicHtml,
  readPublicJson,
  resolvePublicRedirect,
} from './public-fetch.js'
import { extractPageTitle } from './title.js'
import {
  extractVideoTitle,
  parseB23ShortUrl,
  parseBilibiliRedirectTarget,
  parseVideoPage,
} from './video-adapter.js'
import { extractWebAdapterTitle, parseWebAdapter } from './web-adapter.js'

const ROUTE = '/feishu-link-preview'
const BATCH_ROUTE = '/feishu-link-preview/batch'
const DIAGNOSTICS_ROUTE = '/feishu-link-preview/diagnostics'
const CACHE_CLEAR_ROUTE = '/feishu-link-preview/cache/clear'
const CACHE_TTL_MS = 10 * 60 * 1000
const FAILURE_TTL_MS = 15 * 1000
const MAX_CACHE_ENTRIES = 200
const MAX_BATCH_URLS = 30
const MAX_BATCH_BODY_BYTES = 32 * 1024
const INSPECT_TIMEOUT_MS = 8000
const GH_TIMEOUT_MS = 6000
const CLI_DIAG_TIMEOUT_MS = 3000
const ADAPTER_TIMEOUT_MS = 8000 // one deadline across registry lookup and optional HTML fallback
const MAX_INFLIGHT = 8
const MAX_SUBSCRIBERS_PER_JOB = 128
const MAX_FEISHU_INFLIGHT = 2
const MAX_GH_INFLIGHT = 2
// Shared by lookup instances while this module is loaded; a timed-out CLI remains
// counted until its wrapper really closes, including across per-profile resets.
const liveFeishuJobs = new Set()
const liveGhJobs = new Set()
const MAX_TITLE = 200

export const inject = ['webServer', 'connection']
// Volatile settings are visible to the host configuration form without a remount.
// Defaulting cloudflareDnsFallback to true helps fake-IP networks work out of the box.
export const Config = z.object({
  cloudflareDnsFallback: z.boolean().default(true).volatile(),
  proxyMode: z.union(['off', 'env']).default('off').volatile(),
  proxyUrl: z.string().default('').volatile(),
  historyMessagePreview: z.boolean().default(false).volatile(),
  githubCliPrivate: z.boolean().default(false).volatile(),
  larkCliPath: z.string().default('').volatile(),
  ignoredDomains: z.string().default('').volatile(),
  atRecentLinks: z.boolean().default(true).volatile(),
  stripTrackingParams: z.boolean().default(true).volatile(),
})

const FEISHU_KINDS = new Set([
  'docx', 'wiki', 'wiki_space', 'minutes', 'doc', 'sheets', 'base', 'slides', 'mindnote', 'file', 'folder', 'task', 'tasklist',
])
const isDoc = kind => FEISHU_KINDS.has(kind)

// Validate every public redirect before connecting. Never upgrade an anonymous lookup into a
// credentialed Feishu call or follow GitHub/WeChat into a login/verification flow.
function allowedHop(originalKind, url, policyOptions) {
  const hop = parseLink(url.href, policyOptions)
  if (!hop || isDoc(hop.kind) || !isPublicPageUrl(url)) return false
  if (originalKind !== 'web' && originalKind !== hop.kind) return false
  return hop.lookup === url.href.split('#')[0]
}

// All sources, including lark-cli/gh titles, are untrusted labels. Do not decode HTML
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

function admitOwner(ctx, req, res, authenticatedPeer) {
  try {
    let peer = authenticatedPeer
    if (!peer) {
      // DSH 0.3 WebServer already authenticates and supplies peer. Keep the
      // old direct-admission fallback for hosts that invoke handlers without it.
      const admission = ctx.connection.admit(req)
      if ('rejection' in admission) {
        sendEmpty(res, admission.rejection)
        return false
      }
      peer = admission.peer
    }
    const site = req.headers?.['sec-fetch-site']
    if (peer?.principal?.kind !== 'owner' || (site !== undefined && site !== 'same-origin')) {
      sendEmpty(res, 403)
      return false
    }
    return true
  } catch {
    sendEmpty(res, 403)
    return false
  }
}

export function buildCliCandidates({ env = process.env, platform = process.platform, homedir = os.homedir(), overridePath } = {}) {
  return buildBinaryCandidates({
    binaryName: 'lark-cli',
    overridePath: overridePath ?? env?.LARK_CLI_PATH ?? '',
    env,
    platform,
    homedir,
  })
}

export function createCliResolver({ env = process.env, platform = process.platform, homedir, probe, getOverridePath } = {}) {
  return createBinaryResolver({
    binaryName: 'lark-cli',
    getOverridePath: getOverridePath ?? (() => env?.LARK_CLI_PATH ?? ''),
    env,
    platform,
    homedir,
    probe,
  })
}

const defaultCliResolver = createCliResolver()
const defaultGhResolver = createBinaryResolver({ binaryName: 'gh' })

export function parseLooseJson(text) {
  if (typeof text !== 'string') return null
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

export function feishuInspectCommand(url, lang = 'zh') {
  const safeLang = lang === 'en' ? 'en' : 'zh'
  let parsedUrl = null
  try { parsedUrl = new URL(url) } catch {}
  const pathname = parsedUrl ? parsedUrl.pathname.replace(/\/$/, '') : ''

  const minutesMatch = /^\/minutes\/([A-Za-z0-9][A-Za-z0-9_-]{7,127})$/.exec(pathname)
  if (minutesMatch) {
    const token = minutesMatch[1]
    return {
      args: ['minutes', 'minutes', 'get', `--minute-token=${token}`, '--as', 'user', '--format', 'json'],
      extractTitle(data) {
        const item = data?.minute
        if (!item || typeof item !== 'object' || Array.isArray(item) || item.token !== token) return ''
        return typeof item.title === 'string' ? item.title.trim() : ''
      },
    }
  }

  const spaceMatch = /^\/wiki\/space\/([A-Za-z0-9][A-Za-z0-9_-]{3,64})$/.exec(pathname)
  if (spaceMatch) {
    const spaceId = spaceMatch[1]
    return {
      args: ['wiki', 'spaces', 'get', `--space-id=${spaceId}`, '--lang', safeLang, '--as', 'user', '--format', 'json'],
      extractTitle(data) {
        const space = data?.space
        if (!space || typeof space !== 'object' || Array.isArray(space) || space.space_id !== spaceId) return ''
        return typeof space.name === 'string' ? space.name.trim() : ''
      },
    }
  }

  const todoMatch = /^\/client\/todo\/(task|tasklist)$/.exec(pathname)
  if (todoMatch && parsedUrl) {
    const guid = parsedUrl.searchParams.get('guid') ?? ''
    if (/^[A-Za-z0-9][A-Za-z0-9_-]{7,64}$/.test(guid)) {
      if (todoMatch[1] === 'task') {
        return {
          args: ['task', 'tasks', 'get', `--task-guid=${guid}`, '--as', 'user', '--format', 'json'],
          extractTitle(data) {
            const task = data?.task
            if (!task || typeof task !== 'object' || Array.isArray(task) || task.guid !== guid) return ''
            return typeof task.summary === 'string' ? task.summary.trim() : ''
          },
        }
      }
      return {
        args: ['task', 'tasklists', 'get', `--tasklist-guid=${guid}`, '--as', 'user', '--format', 'json'],
        extractTitle(data) {
          const list = data?.tasklist
          if (!list || typeof list !== 'object' || Array.isArray(list) || list.guid !== guid) return ''
          return typeof list.name === 'string' ? list.name.trim() : ''
        },
      }
    }
  }

  const aliasMatch = /^\/(docs|sheet|app|slide|mindnotes|folder)\/([A-Za-z0-9][A-Za-z0-9_-]{7,127})$/.exec(pathname)
  if (aliasMatch) {
    const typeMap = {
      docs: 'doc',
      sheet: 'sheet',
      app: 'bitable',
      slide: 'slides',
      mindnotes: 'mindnote',
      folder: 'folder',
    }
    return {
      args: ['drive', '+inspect', '--url', aliasMatch[2], '--type', typeMap[aliasMatch[1]], '--as', 'user', '--format', 'json'],
      extractTitle: data => typeof data?.title === 'string' ? data.title.trim() : '',
    }
  }

  return {
    args: ['drive', '+inspect', '--url', url, '--as', 'user', '--format', 'json'],
    extractTitle: data => typeof data?.title === 'string' ? data.title.trim() : '',
  }
}

async function inspectFeishuWithResolver(resolver, url, signal, { lang } = {}) {
  signal?.throwIfAborted()
  const cli = await resolver.resolve()
  signal?.throwIfAborted()
  const spec = feishuInspectCommand(url, lang)
  let stdout
  try {
    stdout = await runFeishuProcess(cli, spec.args, { signal })
  } catch (error) {
    if (error?.code !== 'FEISHU_SPAWN_FAILED') throw error
    resolver.invalidate(cli)
    if (cli === 'lark-cli' || signal?.aborted) throw error
    const retryCli = await resolver.resolve()
    if (retryCli === cli) throw error
    try {
      stdout = await runFeishuProcess(retryCli, spec.args, { signal })
    } catch (retryError) {
      if (retryError?.code === 'FEISHU_SPAWN_FAILED') resolver.invalidate(retryCli)
      throw retryError
    }
  }
  signal?.throwIfAborted()

  const parsed = parseLooseJson(stdout)
  if (parsed === null) throw new Error('lark-cli did not return JSON')
  if (parsed.ok !== true) {
    const message = parsed?.error?.message ?? parsed?.error?.type ?? 'lark-cli refused the request'
    throw new Error(String(message))
  }

  const title = spec.extractTitle(parsed.data ?? {})
  if (!title) throw new Error('document title unavailable')
  return title
}

async function inspectFeishu(url, signal, options) {
  return inspectFeishuWithResolver(defaultCliResolver, url, signal, options)
}

async function inspectGitHubViaCli(url, signal, resolver = defaultGhResolver) {
  const resource = parseGitHubResource(url)
  const args = resource ? githubCliArgs(resource) : null
  if (!resource || !args) throw new Error('unsupported GitHub resource')
  signal?.throwIfAborted()
  const gh = await resolver.resolve()
  signal?.throwIfAborted()
  const stdout = await runCliProcess(gh, args, {
    signal,
    errorCodePrefix: 'GH',
    errorMessage: 'GitHub CLI unavailable',
  })
  signal?.throwIfAborted()
  const parsed = parseLooseJson(stdout)
  const title = extractGitHubCliTitle(resource, parsed)
  if (!title) throw new Error('GitHub title unavailable')
  return title
}

// Per plugin activation, title-only in-memory cache. The public branch gets no lark-cli identity,
// browser state, DSH request headers or fallback that renders/executes the target page.
export function createMetadataLookup({
  inspectDocument = inspectFeishu,
  inspectGitHub = inspectGitHubViaCli,
  readHtml = readPublicHtml,
  readJson = readPublicJson,
  resolveRedirect = resolvePublicRedirect,
  publicDnsFallback = false,
  proxyMode = 'off',
  proxyUrl = '',
  resolveSystemProxy = null,
  githubCliPrivate = false,
  getPolicyOptions = () => ({}),
} = {}) {
  const cache = new Map(), inflight = new Map(), verifiedNpm = new Map(), verifiedVideos = new Map(), verifiedWeb = new Map()
  const dnsCache = createDnsCache()
  const liveJobs = new Set()
  const unavailable = () => ({ ok: false, error: 'unavailable' })

  function subscribe(key, job, callerSignal, wantDebug, startedAt) {
    if (job.subscribers >= MAX_SUBSCRIBERS_PER_JOB) return Promise.resolve({ ok: false, error: 'busy' })
    job.subscribers++
    return new Promise(resolve => {
      let active = true
      const finish = entry => {
        if (!active) return
        active = false
        callerSignal?.removeEventListener('abort', cancel)
        job.cancelSubscribers.delete(jobCanceled)
        job.finishSubscribers.delete(finish)
        job.subscribers--
        if (wantDebug) {
          resolve({
            ...entry.value,
            debug: { source: entry.source ?? 'unknown', cacheHit: false, elapsedMs: Math.max(0, Date.now() - startedAt) },
          })
        } else {
          resolve(entry.value)
        }
      }
      const cancel = () => {
        if (!active) return
        finish({ value: unavailable(), source: 'aborted' })
        if (job.subscribers === 0 && !job.settled) {
          if (inflight.get(key) === job) inflight.delete(key)
          job.controller.abort()
        }
      }
      const jobCanceled = () => finish({ value: unavailable(), source: 'canceled' })
      callerSignal?.addEventListener('abort', cancel, { once: true })
      job.cancelSubscribers.add(jobCanceled)
      job.finishSubscribers.add(finish)
      if (callerSignal?.aborted) cancel()
      else if (job.controller.signal.aborted) jobCanceled()
    })
  }

  const lookup = async (target, callerSignal, options) => {
    const startedAt = Date.now()
    const wantDebug = options?.debug === true
    if (callerSignal?.aborted) {
      return wantDebug ? { ...unavailable(), debug: { source: 'aborted', cacheHit: false, elapsedMs: 0 } } : unavailable()
    }
    const safeLang = options?.lang === 'en' ? 'en' : 'zh'
    const key = target.kind === 'wiki_space' && safeLang === 'en' ? `${target.lookup}#lang=en` : target.lookup
    const docJob = isDoc(target.kind)
    const cached = cache.get(key)
    if (cached?.expiresAt > Date.now()) {
      if (wantDebug) {
        return {
          ...cached.value,
          debug: { source: cached.source ?? 'cache', cacheHit: true, elapsedMs: Math.max(0, Date.now() - startedAt) },
        }
      }
      return cached.value
    }
    const existing = inflight.get(key)
    if (existing) return subscribe(key, existing, callerSignal, wantDebug, startedAt)
    if (liveJobs.size >= MAX_INFLIGHT || (docJob && liveFeishuJobs.size >= MAX_FEISHU_INFLIGHT)) {
      const busy = { ok: false, error: 'busy' }
      return wantDebug ? { ...busy, debug: { source: 'busy', cacheHit: false, elapsedMs: 0 } } : busy
    }
    let jobPublicDnsFallback, jobProxyMode, jobProxyUrl, jobGhPrivate, policyOptions
    try {
      const rawFallback = typeof publicDnsFallback === 'function' ? publicDnsFallback() : publicDnsFallback
      jobPublicDnsFallback = rawFallback === 'auto'
        ? 'auto'
        : rawFallback === true
          ? true
          : rawFallback === 'cloudflare'
            ? 'cloudflare'
            : false
      const rawProxy = typeof proxyMode === 'function' ? proxyMode() : proxyMode
      jobProxyMode = rawProxy === 'env' ? 'env' : 'off'
      const rawProxyUrl = typeof proxyUrl === 'function' ? proxyUrl() : proxyUrl
      jobProxyUrl = typeof rawProxyUrl === 'string' ? rawProxyUrl.trim() : ''
      const rawGh = typeof githubCliPrivate === 'function' ? githubCliPrivate() : githubCliPrivate
      jobGhPrivate = rawGh === true
      policyOptions = typeof getPolicyOptions === 'function' ? (getPolicyOptions() ?? {}) : {}
    } catch { return unavailable() }

    if (callerSignal?.aborted) return unavailable()
    const reentered = inflight.get(key)
    if (reentered) return subscribe(key, reentered, callerSignal, wantDebug, startedAt)
    if (liveJobs.size >= MAX_INFLIGHT || (docJob && liveFeishuJobs.size >= MAX_FEISHU_INFLIGHT)) {
      const busy = { ok: false, error: 'busy' }
      return wantDebug ? { ...busy, debug: { source: 'busy', cacheHit: false, elapsedMs: 0 } } : busy
    }

    const job = {
      controller: new AbortController(),
      subscribers: 0,
      settled: false,
      source: 'html',
      cancelSubscribers: new Set(),
      finishSubscribers: new Set(),
    }
    job.controller.signal.addEventListener('abort', () => {
      if (inflight.get(key) === job) inflight.delete(key)
      for (const cancel of job.cancelSubscribers) cancel()
    }, { once: true })
    liveJobs.add(job)
    if (docJob) liveFeishuJobs.add(job)
    job.promise = Promise.resolve().then(async () => {
      job.controller.signal.throwIfAborted()
      if (isDoc(target.kind)) {
        job.source = 'feishu-cli'
        const timer = setTimeout(() => job.controller.abort(), INSPECT_TIMEOUT_MS)
        timer.unref?.()
        try { return await inspectDocument(target.lookup, job.controller.signal, { lang: safeLang }) }
        finally { clearTimeout(timer) }
      }
      const allowUrl = url => allowedHop(target.kind, url, policyOptions)
      const npm = target.kind === 'web' ? parseNpmPage(target.ref) : null
      const video = target.kind === 'web' ? parseVideoPage(target.ref) : null
      const b23 = target.kind === 'web' && !npm && !video ? parseB23ShortUrl(target.ref) : null
      const webAdapter = target.kind === 'web' && !npm && !video && !b23 ? parseWebAdapter(target.ref) : null
      if (npm) {
        const verified = verifiedNpm.get(npm.registryUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          job.source = 'npm-registry'
          return verified.title
        }
        if (verified) verifiedNpm.delete(npm.registryUrl)
      }
      if (video) {
        const verified = verifiedVideos.get(video.metadataUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          job.source = `video-${video.provider}`
          return verified.title
        }
        if (verified) verifiedVideos.delete(video.metadataUrl)
      }
      if (webAdapter) {
        const verified = verifiedWeb.get(webAdapter.metadataUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          job.source = `adapter-${webAdapter.provider}`
          return verified.title
        }
        if (verified) verifiedWeb.delete(webAdapter.metadataUrl)
      }
      const hasAdapter = Boolean(npm || video || b23 || webAdapter)
      let effectiveProxyUrl = jobProxyUrl
      if (jobProxyMode === 'env' && !effectiveProxyUrl && typeof resolveSystemProxy === 'function') {
        const envProbeUrl = key.startsWith('http://') && !hasAdapter ? new URL('http://example.com/') : new URL('https://github.com/')
        if (inspectLoopbackProxy(process.env, envProbeUrl).status === 'unset') {
          try {
            effectiveProxyUrl = (await resolveSystemProxy(envProbeUrl.protocol)) || ''
          } catch {}
        }
        job.controller.signal.throwIfAborted()
      }
      const signal = hasAdapter ? AbortSignal.any([job.controller.signal, AbortSignal.timeout(ADAPTER_TIMEOUT_MS)]) : job.controller.signal
      const budget = hasAdapter ? createPublicBudget() : undefined
      if (npm) {
        try {
          const data = await readJson(npm.registryUrl, {
            allowUrl: url => url.href === npm.registryUrl,
            publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache,
          })
          signal.throwIfAborted()
          const title = extractNpmTitle(npm, data)
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedNpm.set(npm.registryUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            job.source = 'npm-registry'
            if (verifiedNpm.size > MAX_CACHE_ENTRIES) verifiedNpm.delete(verifiedNpm.keys().next().value)
            return title
          }
        } catch {}
        signal.throwIfAborted()
      }
      if (video) {
        try {
          const data = await readJson(video.metadataUrl, {
            allowUrl: url => url.href === video.metadataUrl,
            publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache,
          })
          signal.throwIfAborted()
          const title = extractVideoTitle(video, data)
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedVideos.set(video.metadataUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            job.source = `video-${video.provider}`
            if (verifiedVideos.size > MAX_CACHE_ENTRIES) verifiedVideos.delete(verifiedVideos.keys().next().value)
            return title
          }
        } catch {}
        signal.throwIfAborted()
      }
      if (b23) {
        job.source = 'b23-bilibili'
        const locationHref = await resolveRedirect(b23.lookupUrl, {
          allowUrl: url => url.href === b23.lookupUrl,
          allowRedirectUrl: url => isPublicPageUrl(url) && /^(?:www\.|m\.)?bilibili\.com$/i.test(url.hostname),
          publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache,
        })
        signal.throwIfAborted()
        const resolvedVideo = parseBilibiliRedirectTarget(locationHref)
        if (!resolvedVideo) throw Error('unsupported b23 target')
        const verified = verifiedVideos.get(resolvedVideo.metadataUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          return verified.title
        }
        if (verified) verifiedVideos.delete(resolvedVideo.metadataUrl)
        const data = await readJson(resolvedVideo.metadataUrl, {
          allowUrl: url => url.href === resolvedVideo.metadataUrl,
          publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache,
        })
        signal.throwIfAborted()
        const title = extractVideoTitle(resolvedVideo, data)
        signal.throwIfAborted()
        if (!title) throw Error('invalid b23 video metadata')
        const expiresAt = Date.now() + CACHE_TTL_MS
        verifiedVideos.set(resolvedVideo.metadataUrl, { title, expiresAt })
        job.cacheExpiresAt = expiresAt
        if (verifiedVideos.size > MAX_CACHE_ENTRIES) verifiedVideos.delete(verifiedVideos.keys().next().value)
        return title
      }
      if (webAdapter) {
        try {
          let title = null
          if (webAdapter.mode === 'json') {
            const data = await readJson(webAdapter.metadataUrl, {
              allowUrl: url => url.href === webAdapter.metadataUrl,
              publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache,
            })
            signal.throwIfAborted()
            title = extractWebAdapterTitle(webAdapter, data)
          } else if (webAdapter.mode === 'html') {
            const page = await readHtml(webAdapter.metadataUrl, {
              allowUrl: url => url.href === webAdapter.metadataUrl,
              publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache, stopAfterHead: true,
            })
            signal.throwIfAborted()
            title = extractPageTitle(page.html, 'web', page.contentType)
          }
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedWeb.set(webAdapter.metadataUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            job.source = `adapter-${webAdapter.provider}`
            if (verifiedWeb.size > MAX_CACHE_ENTRIES) verifiedWeb.delete(verifiedWeb.keys().next().value)
            return title
          }
        } catch {}
        signal.throwIfAborted()
        if (webAdapter.mode === 'html') throw Error('adapter HTML unavailable')
      }
      try {
        const page = await readHtml(key, {
          allowUrl, publicDnsFallback: jobPublicDnsFallback, proxyMode: jobProxyMode, proxyUrl: effectiveProxyUrl, signal, budget, dnsCache, stopAfterHead: target.kind !== 'wechat',
        })
        signal.throwIfAborted()
        let hostname = ''
        try { hostname = new URL(String(page.url)).hostname } catch {}
        const title = extractPageTitle(page.html, parseLink(String(page.url), policyOptions)?.kind ?? target.kind, page.contentType, hostname)
        if (title) {
          job.source = target.kind === 'wechat' ? 'wechat-html' : target.kind === 'github' ? 'github-html' : 'html'
          return title
        }
      } catch (err) {
        signal.throwIfAborted()
        if (!(target.kind === 'github' && jobGhPrivate)) throw err
      }
      if (target.kind === 'github' && jobGhPrivate) {
        if (liveGhJobs.size >= MAX_GH_INFLIGHT) throw Error('gh busy')
        job.source = 'github-cli'
        const ghSignal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(GH_TIMEOUT_MS)])
        const ghJobToken = {}
        liveGhJobs.add(ghJobToken)
        try {
          return await inspectGitHub(target.ref, ghSignal)
        } finally {
          liveGhJobs.delete(ghJobToken)
        }
      }
      return ''
    }).then(title => {
      job.controller.signal.throwIfAborted()
      const label = safeLabel(title)
      if (!label) throw Error('no usable title')
      return { value: { ok: true, kind: target.kind, title: label }, source: job.source }
    }).catch(() => ({ value: unavailable(), source: 'unavailable' })).then(entry => {
      if (!job.controller.signal.aborted && inflight.get(key) === job) {
        cache.delete(key)
        let expiresAt = Date.now() + (entry.value.ok ? CACHE_TTL_MS : FAILURE_TTL_MS)
        if (entry.value.ok && job.cacheExpiresAt !== undefined) expiresAt = Math.min(expiresAt, job.cacheExpiresAt)
        cache.set(key, { value: entry.value, source: entry.source, expiresAt })
        if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
      }
      return entry
    }).finally(() => {
      job.settled = true
      liveJobs.delete(job)
      if (docJob) liveFeishuJobs.delete(job)
      if (inflight.get(key) === job) inflight.delete(key)
    })
    job.promise.then(
      entry => { for (const finish of [...job.finishSubscribers]) finish(entry) },
      () => { for (const finish of [...job.finishSubscribers]) finish({ value: unavailable(), source: 'unavailable' }) },
    )
    inflight.set(key, job)
    return subscribe(key, job, callerSignal, wantDebug, startedAt)
  }

  lookup.peek = (target, options) => {
    if (!target || typeof target.lookup !== 'string') return null
    const safeLang = options?.lang === 'en' ? 'en' : 'zh'
    const key = target.kind === 'wiki_space' && safeLang === 'en' ? `${target.lookup}#lang=en` : target.lookup
    const cached = cache.get(key)
    if (!(cached?.expiresAt > Date.now())) return null
    if (options?.debug === true) {
      return {
        ...cached.value,
        debug: { source: cached.source ?? 'cache', cacheHit: true, elapsedMs: 0 },
      }
    }
    return cached.value
  }
  lookup.reset = () => {
    cache.clear()
    verifiedNpm.clear()
    verifiedVideos.clear()
    verifiedWeb.clear()
    dnsCache.clear()
    inflight.clear()
    for (const job of [...liveJobs]) job.controller.abort()
  }
  lookup.stats = () => ({
    cacheSize: cache.size,
    verifiedCacheSize: verifiedNpm.size + verifiedVideos.size + verifiedWeb.size,
  })
  return lookup
}

export function createHandler(ctx, metadataFor = createMetadataLookup(), { getPolicyOptions = () => ({}) } = {}) {
  return async (req, res, peer) => {
    if (!admitOwner(ctx, req, res, peer)) return

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (req.method === 'GET' && req.headers?.['x-dsh-inline-preview'] !== '1') return sendEmpty(res, 403)

    let requested, lang = 'zh', debug = false
    try {
      const parsedUrl = new URL(String(req.url), 'http://dsh.internal')
      requested = parsedUrl.searchParams.get('url')
      if (parsedUrl.searchParams.get('lang') === 'en') lang = 'en'
      if (parsedUrl.searchParams.get('debug') === '1') debug = true
    } catch {
      requested = null
    }
    let policyOptions = {}
    try { policyOptions = getPolicyOptions() ?? {} } catch {}
    const target = parseLink(requested, policyOptions)
    if (!target || (!isDoc(target.kind) && !isPublicPageUrl(new URL(target.lookup)))) {
      sendJson(res, 400, debug
        ? { ok: false, error: 'invalid-url', debug: { source: 'rejected-by-policy', cacheHit: false, elapsedMs: 0 } }
        : { ok: false, error: 'invalid-url' })
      return
    }
    if (req.method === 'HEAD') return sendEmpty(res, 200)

    const controller = new AbortController()
    const disconnect = () => controller.abort()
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
      const result = await metadataFor(target, controller.signal, { lang, debug })
      if (!controller.signal.aborted && !alreadyClosed()) sendJson(res, 200, result)
    } finally {
      req.removeListener?.('aborted', disconnect)
      req.removeListener?.('close', requestClosed)
      res.removeListener?.('close', responseClosed)
    }
  }
}

async function readJsonRequestBody(req, limit) {
  if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body, 'utf8')
    if (buf.length > limit) return null
    return JSON.parse(buf.toString('utf8'))
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) return null
    chunks.push(bytes)
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

function waitAbortableDelay(ms, signal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer?.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createBatchHandler(ctx, metadataFor = createMetadataLookup(), { getPolicyOptions = () => ({}) } = {}) {
  return async (req, res, peer) => {
    if (!admitOwner(ctx, req, res, peer)) return

    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (req.headers?.['x-dsh-inline-preview'] !== '1') return sendEmpty(res, 403)

    let parsed
    try {
      parsed = await readJsonRequestBody(req, MAX_BATCH_BODY_BYTES)
    } catch {
      parsed = null
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !Array.isArray(parsed.urls) || parsed.urls.length === 0 || parsed.urls.length > MAX_BATCH_URLS ||
        parsed.urls.some(u => typeof u !== 'string')) {
      sendJson(res, 400, { ok: false, error: 'invalid-body' })
      return
    }

    const lang = parsed.lang === 'en' ? 'en' : 'zh'
    const debug = parsed.debug === true
    const uniqueUrls = []
    const seen = new Set()
    for (const rawUrl of parsed.urls) {
      if (seen.has(rawUrl)) continue
      seen.add(rawUrl)
      uniqueUrls.push(rawUrl)
    }

    let policyOptions = {}
    try { policyOptions = getPolicyOptions() ?? {} } catch {}

    const controller = new AbortController()
    const disconnect = () => controller.abort()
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

      res.statusCode = 200
      res.setHeader('content-type', 'application/x-ndjson; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.flushHeaders?.()

      const writeLine = obj => {
        if (controller.signal.aborted || alreadyClosed()) return
        res.write(JSON.stringify(obj) + '\n')
      }

      const publicTasks = []
      const feishuTasks = []
      for (const rawUrl of uniqueUrls) {
        const target = parseLink(rawUrl, policyOptions)
        let validTarget = false
        if (target) {
          try {
            validTarget = isDoc(target.kind) || isPublicPageUrl(new URL(target.lookup))
          } catch { validTarget = false }
        }
        if (!validTarget) {
          writeLine({
            url: rawUrl,
            ok: false,
            error: 'invalid-url',
            ...(debug ? { debug: { source: 'rejected-by-policy', cacheHit: false, elapsedMs: 0 } } : {}),
          })
          continue
        }
        const cachedHit = typeof metadataFor?.peek === 'function' ? metadataFor.peek(target, { lang, debug }) : null
        if (cachedHit) {
          writeLine({ url: rawUrl, ...cachedHit })
          continue
        }
        if (isDoc(target.kind)) feishuTasks.push({ rawUrl, target })
        else publicTasks.push({ rawUrl, target })
      }

      const runBatchPool = async (tasks, concurrency) => {
        if (!tasks.length || controller.signal.aborted || alreadyClosed()) return
        let nextIdx = 0
        const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
          while (nextIdx < tasks.length && !controller.signal.aborted && !alreadyClosed()) {
            const task = tasks[nextIdx++]
            let result
            for (let attempt = 0; attempt <= 3; attempt++) {
              if (controller.signal.aborted || alreadyClosed()) return
              result = await metadataFor(task.target, controller.signal, { lang, debug })
              if (result?.ok === false && result?.error === 'busy' && attempt < 3 &&
                  !controller.signal.aborted && !alreadyClosed()) {
                await waitAbortableDelay(60, controller.signal)
                continue
              }
              break
            }
            if (!controller.signal.aborted && !alreadyClosed() && result) {
              writeLine({ url: task.rawUrl, ...result })
            }
          }
        })
        await Promise.all(workers)
      }

      await Promise.all([
        runBatchPool(publicTasks, 6),
        runBatchPool(feishuTasks, 2),
      ])

      if (!controller.signal.aborted && !alreadyClosed()) {
        res.end()
      }
    } finally {
      req.removeListener?.('aborted', disconnect)
      req.removeListener?.('close', requestClosed)
      res.removeListener?.('close', responseClosed)
    }
  }
}

async function defaultProbeCli({ resolver, args, authCheck }) {
  try {
    const found = await resolver.isFound()
    if (!found) return { found: false, auth: 'missing' }
    const bin = await resolver.resolve()
    try {
      const stdout = await runCliProcess(bin, args, {
        signal: AbortSignal.timeout(CLI_DIAG_TIMEOUT_MS),
        errorCodePrefix: 'DIAG',
        errorMessage: 'CLI unavailable',
      })
      return { found: true, auth: authCheck(stdout) ? 'authenticated' : 'unauthenticated' }
    } catch {
      return { found: true, auth: 'unauthenticated' }
    }
  } catch {
    return { found: false, auth: 'unknown' }
  }
}

export function createDiagnosticsHandler(ctx, {
  metadataFor,
  getDnsFallback = () => true,
  getProxyMode = () => 'off',
  getProxyUrl = () => '',
  resolveSystemProxy = null,
  getGithubCliPrivate = () => false,
  getEnv = () => process.env,
  probeLarkCli,
  probeGhCli,
} = {}) {
  return async (req, res, peer) => {
    if (!admitOwner(ctx, req, res, peer)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (req.method === 'GET' && req.headers?.['x-dsh-inline-preview'] !== '1') return sendEmpty(res, 403)
    if (req.method === 'HEAD') return sendEmpty(res, 200)

    const [larkCli, ghCli] = await Promise.all([
      typeof probeLarkCli === 'function'
        ? probeLarkCli()
        : defaultProbeCli({
            resolver: defaultCliResolver,
            args: ['auth', 'status'],
            authCheck: out => !/\b(?:not logged in|unauthenticated|expired)\b/i.test(out),
          }),
      typeof probeGhCli === 'function'
        ? probeGhCli()
        : defaultProbeCli({
            resolver: defaultGhResolver,
            args: ['auth', 'status'],
            authCheck: () => true,
          }),
    ])
    const proxyMode = getProxyMode() === 'env' ? 'env' : 'off'
    let proxyStatus = 'off'
    if (proxyMode === 'env') {
      const configuredUrl = String(getProxyUrl?.() ?? '').trim()
      let probed = inspectLoopbackProxy(getEnv(), new URL('https://github.com/'), configuredUrl)
      if (probed.status === 'unset' && !configuredUrl && typeof resolveSystemProxy === 'function') {
        try {
          const detectedUrl = await resolveSystemProxy('https:')
          if (detectedUrl) probed = inspectLoopbackProxy(getEnv(), new URL('https://github.com/'), detectedUrl)
        } catch {}
      }
      proxyStatus = probed.status === 'ok'
        ? 'active-loopback'
        : probed.status === 'rejected'
          ? 'rejected-non-loopback'
          : 'unset'
    }
    const stats = typeof metadataFor?.stats === 'function' ? metadataFor.stats() : { cacheSize: 0, verifiedCacheSize: 0 }
    sendJson(res, 200, {
      ok: true,
      larkCli,
      ghCli,
      dnsFallback: Boolean(getDnsFallback()),
      proxyMode,
      proxyStatus,
      githubCliPrivate: Boolean(getGithubCliPrivate()),
      cacheEntries: stats.cacheSize,
    })
  }
}

export function createCacheClearHandler(ctx, metadataFor) {
  return async (req, res, peer) => {
    if (!admitOwner(ctx, req, res, peer)) return
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (req.headers?.['x-dsh-inline-preview'] !== '1') return sendEmpty(res, 403)
    metadataFor?.reset?.()
    sendJson(res, 200, { ok: true, cleared: true })
  }
}

export function apply(ctx, config = Config({})) {
  const getPolicyOptions = () => ({
    ignoredDomains: typeof config.ignoredDomains?.get === 'function' ? config.ignoredDomains.get() : '',
    stripTrackingParams: typeof config.stripTrackingParams?.get === 'function' ? config.stripTrackingParams.get() !== false : true,
  })
  const profileLarkResolver = createCliResolver({
    getOverridePath: () => typeof config.larkCliPath?.get === 'function' ? config.larkCliPath.get() : '',
  })
  const systemProxyDetector = createSystemProxyDetector()
  const readProxyUrl = () => typeof config.proxyUrl?.get === 'function' ? config.proxyUrl.get() : ''
  const metadataFor = createMetadataLookup({
    inspectDocument: (url, signal, options) => inspectFeishuWithResolver(profileLarkResolver, url, signal, options),
    publicDnsFallback: () => config.cloudflareDnsFallback.get() === true ? 'auto' : false,
    proxyMode: () => typeof config.proxyMode?.get === 'function' && config.proxyMode.get() === 'env' ? 'env' : 'off',
    proxyUrl: readProxyUrl,
    resolveSystemProxy: proto => systemProxyDetector.detect(proto),
    githubCliPrivate: () => typeof config.githubCliPrivate?.get === 'function' && config.githubCliPrivate.get() === true,
    getPolicyOptions,
  })
  const RESET_KEYS = new Set([
    'cloudflareDnsFallback', 'proxyMode', 'proxyUrl', 'githubCliPrivate', 'larkCliPath', 'ignoredDomains', 'stripTrackingParams',
  ])
  ctx.on('loader/volatile-update', paths => {
    if (Array.isArray(paths) && paths.some(path => Array.isArray(path) && RESET_KEYS.has(path[0]))) {
      if (paths.some(path => Array.isArray(path) && path[0] === 'larkCliPath')) {
        profileLarkResolver.invalidate()
      }
      if (paths.some(path => Array.isArray(path) && (path[0] === 'proxyMode' || path[0] === 'proxyUrl'))) {
        systemProxyDetector.invalidate()
      }
      metadataFor.reset()
    }
  })
  ctx.effect(() => () => {
    systemProxyDetector.invalidate()
    metadataFor.reset()
  }, 'link-preview: cancel pending lookups')
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: DIAGNOSTICS_ROUTE,
      handler: createDiagnosticsHandler(ctx, {
        metadataFor,
        getDnsFallback: () => config.cloudflareDnsFallback.get() === true,
        getProxyMode: () => typeof config.proxyMode?.get === 'function' ? config.proxyMode.get() : 'off',
        getProxyUrl: readProxyUrl,
        resolveSystemProxy: proto => systemProxyDetector.detect(proto),
        getGithubCliPrivate: () => typeof config.githubCliPrivate?.get === 'function' && config.githubCliPrivate.get() === true,
        probeLarkCli: () => defaultProbeCli({
          resolver: profileLarkResolver,
          args: ['auth', 'status'],
          authCheck: out => !/\b(?:not logged in|unauthenticated|expired)\b/i.test(out),
        }),
      }),
    }),
    'feishu-link-preview: diagnostics route',
  )
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: CACHE_CLEAR_ROUTE,
      handler: createCacheClearHandler(ctx, metadataFor),
    }),
    'feishu-link-preview: cache clear route',
  )
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: BATCH_ROUTE,
      handler: createBatchHandler(ctx, metadataFor, { getPolicyOptions }),
    }),
    'feishu-link-preview: batch metadata route',
  )
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: ROUTE,
      handler: createHandler(ctx, metadataFor, { getPolicyOptions }),
    }),
    'feishu-link-preview: document metadata route',
  )
}
