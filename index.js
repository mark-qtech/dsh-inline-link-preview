import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runFeishuProcess } from './feishu-process.js'
import z from '@deepseek-ai/schemastery'
import { parseLink } from './link-policy.js'
import { createDnsCache, createPublicBudget, isPublicPageUrl, readPublicHtml, readPublicJson, resolvePublicRedirect } from './public-fetch.js'
import { parseNpmPage, extractNpmTitle } from './npm-adapter.js'
import { parseB23ShortUrl, parseBilibiliRedirectTarget, parseVideoPage, extractVideoTitle } from './video-adapter.js'
import { parseWebAdapter, extractWebAdapterTitle } from './web-adapter.js'
import { extractPageTitle } from './title.js'

const ROUTE = '/feishu-link-preview'
const CACHE_TTL_MS = 10 * 60 * 1000
const FAILURE_TTL_MS = 15 * 1000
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

export const inject = ['webServer', 'connection']
// Volatile settings are visible to the host configuration form without a remount.
// Defaulting to true helps fake-IP networks work out of the box without overwriting explicit choices.
export const Config = z.object({
  cloudflareDnsFallback: z.boolean().default(true).volatile(),
  historyMessagePreview: z.boolean().default(false).volatile(),
})
const FEISHU_KINDS = new Set([
  'docx', 'wiki', 'wiki_space', 'minutes', 'doc', 'sheets', 'base', 'slides', 'mindnote', 'file', 'folder', 'task', 'tasklist',
])
const isDoc = kind => FEISHU_KINDS.has(kind)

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

export function buildCliCandidates({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const seen = new Set()
  const candidates = []
  const add = candidate => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  const explicit = typeof env.LARK_CLI_PATH === 'string' ? env.LARK_CLI_PATH.trim() : ''
  if (explicit) {
    add(explicit)
    if (platform === 'win32' && !/\.(?:cmd|exe|bat)$/i.test(explicit)) {
      add(`${explicit}.cmd`)
      add(`${explicit}.exe`)
    }
  }

  if (platform === 'win32') {
    const p = path.win32
    if (env.APPDATA) {
      add(p.join(env.APPDATA, 'npm', 'lark-cli.cmd'))
      add(p.join(env.APPDATA, 'npm', 'lark-cli.exe'))
    }
    if (env.LOCALAPPDATA) {
      add(p.join(env.LOCALAPPDATA, 'pnpm', 'lark-cli.cmd'))
      add(p.join(env.LOCALAPPDATA, 'pnpm', 'lark-cli.exe'))
    }
    if (env.PNPM_HOME) {
      add(p.join(env.PNPM_HOME, 'lark-cli.cmd'))
      add(p.join(env.PNPM_HOME, 'lark-cli.exe'))
    }
    const voltaHome = (typeof env.VOLTA_HOME === 'string' && env.VOLTA_HOME.trim()) || (homedir ? p.join(homedir, '.volta') : '')
    if (voltaHome) {
      add(p.join(voltaHome, 'bin', 'lark-cli.cmd'))
      add(p.join(voltaHome, 'bin', 'lark-cli.exe'))
    }
    if (homedir) {
      add(p.join(homedir, '.local', 'bin', 'lark-cli.cmd'))
      add(p.join(homedir, '.local', 'bin', 'lark-cli.exe'))
      add(p.join(homedir, '.pnpm-global', 'bin', 'lark-cli.cmd'))
      add(p.join(homedir, '.pnpm-global', 'bin', 'lark-cli.exe'))
    }
    const rawPath = env.PATH || env.Path || ''
    for (const dir of rawPath.split(';')) {
      const trimmed = dir.trim()
      if (!trimmed) continue
      add(p.join(trimmed, 'lark-cli.exe'))
      add(p.join(trimmed, 'lark-cli.cmd'))
    }
  } else {
    const p = path.posix
    add('/opt/homebrew/bin/lark-cli')
    add('/home/linuxbrew/.linuxbrew/bin/lark-cli')
    add('/usr/local/bin/lark-cli')
    if (homedir) add(p.join(homedir, '.local', 'bin', 'lark-cli'))
    const voltaHome = (typeof env.VOLTA_HOME === 'string' && env.VOLTA_HOME.trim()) || (homedir ? p.join(homedir, '.volta') : '')
    if (voltaHome) add(p.join(voltaHome, 'bin', 'lark-cli'))
    if (env.PNPM_HOME) add(p.join(env.PNPM_HOME.trim(), 'lark-cli'))
    if (homedir) add(p.join(homedir, '.pnpm-global', 'bin', 'lark-cli'))
    for (const dir of (env.PATH || '').split(':')) {
      const trimmed = dir.trim()
      if (trimmed) add(p.join(trimmed, 'lark-cli'))
    }
  }
  return candidates
}

export function createCliResolver({ env = process.env, platform = process.platform, homedir, probe } = {}) {
  let cachedPath = null
  let inflightProbe = null
  let generation = 0
  const checkCandidate = probe ?? (async candidate => {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) return false
      const mode = /\.cmd$/i.test(candidate) || platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK
      await access(candidate, mode)
      return true
    } catch {
      return false
    }
  })

  async function resolve() {
    if (cachedPath) return cachedPath
    if (inflightProbe) return inflightProbe
    const gen = generation
    const run = (async () => {
      const candidates = buildCliCandidates({ env, platform, homedir: homedir ?? os.homedir() })
      for (const candidate of candidates) {
        if (await checkCandidate(candidate)) {
          if (gen === generation) cachedPath = candidate
          return candidate
        }
      }
      return 'lark-cli'
    })()
    inflightProbe = run
    try {
      return await run
    } finally {
      if (inflightProbe === run) inflightProbe = null
    }
  }

  function invalidate(failedPath) {
    if (!failedPath || cachedPath === failedPath) {
      generation++
      cachedPath = null
      inflightProbe = null
    }
  }

  return { resolve, invalidate }
}

const defaultCliResolver = createCliResolver()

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

async function inspectFeishu(url, signal, { lang } = {}) {
  signal?.throwIfAborted()
  const cli = await defaultCliResolver.resolve()
  signal?.throwIfAborted()
  const spec = feishuInspectCommand(url, lang)
  // The public CLI launcher can itself wait on a native child. Killing just the
  // launcher may orphan that child, so abort releases subscribers but the
  // producer keeps its slot until the launched process closes naturally.
  let stdout
  try {
    stdout = await runFeishuProcess(cli, spec.args, { signal })
  } catch (error) {
    if (error?.code !== 'FEISHU_SPAWN_FAILED') throw error
    defaultCliResolver.invalidate(cli)
    if (cli === 'lark-cli' || signal?.aborted) throw error
    const retryCli = await defaultCliResolver.resolve()
    if (retryCli === cli) throw error
    try {
      stdout = await runFeishuProcess(retryCli, spec.args, { signal })
    } catch (retryError) {
      if (retryError?.code === 'FEISHU_SPAWN_FAILED') defaultCliResolver.invalidate(retryCli)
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

// Per plugin activation, title-only in-memory cache. The public branch gets no lark-cli identity,
// browser state, DSH request headers or fallback that renders/executes the target page.
export function createMetadataLookup({
  inspectDocument = inspectFeishu, readHtml = readPublicHtml, readJson = readPublicJson, resolveRedirect = resolvePublicRedirect, publicDnsFallback = false,
} = {}) {
  const cache = new Map(), inflight = new Map(), verifiedNpm = new Map(), verifiedVideos = new Map(), verifiedWeb = new Map()
  const dnsCache = createDnsCache()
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

  const lookup = async (target, callerSignal, options) => {
    if (callerSignal?.aborted) return unavailable()
    const safeLang = options?.lang === 'en' ? 'en' : 'zh'
    const key = target.kind === 'wiki_space' && safeLang === 'en' ? `${target.lookup}#lang=en` : target.lookup
    const docJob = isDoc(target.kind)
    const cached = cache.get(key)
    if (cached?.expiresAt > Date.now()) return cached.value
    const existing = inflight.get(key)
    if (existing) return subscribe(key, existing, callerSignal)
    if (liveJobs.size >= MAX_INFLIGHT || (docJob && liveFeishuJobs.size >= MAX_FEISHU_INFLIGHT)) return { ok: false, error: 'busy' }
    let jobPublicDnsFallback
    try {
      const rawFallback = typeof publicDnsFallback === 'function' ? publicDnsFallback() : publicDnsFallback
      jobPublicDnsFallback = rawFallback === 'auto'
        ? 'auto'
        : rawFallback === true
          ? true
          : rawFallback === 'cloudflare'
            ? 'cloudflare'
            : false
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
        try { return await inspectDocument(target.lookup, job.controller.signal, { lang: safeLang }) }
        finally { clearTimeout(timer) }
      }
      const allowUrl = url => allowedHop(target.kind, url)
      const npm = target.kind === 'web' ? parseNpmPage(target.ref) : null
      const video = target.kind === 'web' ? parseVideoPage(target.ref) : null
      const b23 = target.kind === 'web' && !npm && !video ? parseB23ShortUrl(target.ref) : null
      const webAdapter = target.kind === 'web' && !npm && !video && !b23 ? parseWebAdapter(target.ref) : null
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
      if (webAdapter) {
        const verified = verifiedWeb.get(webAdapter.metadataUrl)
        if (verified?.expiresAt > Date.now()) {
          job.cacheExpiresAt = verified.expiresAt
          return verified.title
        }
        if (verified) verifiedWeb.delete(webAdapter.metadataUrl)
      }
      const hasAdapter = Boolean(npm || video || b23 || webAdapter)
      const signal = hasAdapter ? AbortSignal.any([job.controller.signal, AbortSignal.timeout(ADAPTER_TIMEOUT_MS)]) : job.controller.signal
      const budget = hasAdapter ? createPublicBudget() : undefined
      if (npm) {
        try {
          // Registry identity is constructed from validated components, never from page metadata.
          // Do not forward the user's query/fragment or follow redirects to another endpoint.
          const data = await readJson(npm.registryUrl, {
            allowUrl: url => url.href === npm.registryUrl,
            publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache,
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
            publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache,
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
      if (b23) {
        const locationHref = await resolveRedirect(b23.lookupUrl, {
          allowUrl: url => url.href === b23.lookupUrl,
          allowRedirectUrl: url => isPublicPageUrl(url) && /^(?:www\.|m\.)?bilibili\.com$/i.test(url.hostname),
          publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache,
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
          publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache,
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
              publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache,
            })
            signal.throwIfAborted()
            title = extractWebAdapterTitle(webAdapter, data)
          } else if (webAdapter.mode === 'html') {
            const page = await readHtml(webAdapter.metadataUrl, {
              allowUrl: url => url.href === webAdapter.metadataUrl,
              publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache, stopAfterHead: true,
            })
            signal.throwIfAborted()
            title = extractPageTitle(page.html, 'web', page.contentType)
          }
          signal.throwIfAborted()
          if (title) {
            const expiresAt = Date.now() + CACHE_TTL_MS
            verifiedWeb.set(webAdapter.metadataUrl, { title, expiresAt })
            job.cacheExpiresAt = expiresAt
            if (verifiedWeb.size > MAX_CACHE_ENTRIES) verifiedWeb.delete(verifiedWeb.keys().next().value)
            return title
          }
        } catch {
          // Non-HTML document targets (e.g. arXiv PDF) must not fall back to binary downloads.
        }
        signal.throwIfAborted()
        if (webAdapter.mode === 'html') throw Error('adapter HTML unavailable')
      }
      const page = await readHtml(key, {
        allowUrl, publicDnsFallback: jobPublicDnsFallback, signal, budget, dnsCache, stopAfterHead: target.kind !== 'wechat',
      })
      signal.throwIfAborted()
      let hostname = ''
      try { hostname = new URL(String(page.url)).hostname } catch {}
      return extractPageTitle(page.html, parseLink(String(page.url))?.kind ?? target.kind, page.contentType, hostname)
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
    verifiedWeb.clear()
    dnsCache.clear()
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

    let requested, lang = 'zh'
    try {
      const parsedUrl = new URL(String(req.url), 'http://dsh.internal')
      requested = parsedUrl.searchParams.get('url')
      if (parsedUrl.searchParams.get('lang') === 'en') lang = 'en'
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
      const result = await metadataFor(target, controller.signal, { lang })
      if (!controller.signal.aborted && !alreadyClosed()) sendJson(res, 200, result)
    } finally {
      req.removeListener?.('aborted', disconnect)
      req.removeListener?.('close', requestClosed)
      res.removeListener?.('close', responseClosed)
    }
  }
}

export function apply(ctx, config = Config({})) {
  // Sample the owning profile's DNS fallback choice (on by default) for each new job.
  const metadataFor = createMetadataLookup({
    publicDnsFallback: () => config.cloudflareDnsFallback.get() === true ? 'auto' : false,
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
