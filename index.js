import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import { promisify } from 'node:util'
import { parseLink } from './link-policy.js'
import { createPublicBudget, isPublicPageUrl, readPublicHtml, readPublicJson } from './public-fetch.js'
import { parseNpmPage, extractNpmTitle } from './npm-adapter.js'
import { extractPageTitle } from './title.js'

const ROUTE = '/feishu-link-preview'
const CACHE_TTL_MS = 10 * 60 * 1000
const FAILURE_TTL_MS = 60 * 1000
const MAX_CACHE_ENTRIES = 200
const INSPECT_TIMEOUT_MS = 8000
const NPM_TIMEOUT_MS = 8000 // one deadline across registry lookup and optional HTML fallback
const MAX_INFLIGHT = 8
const MAX_TITLE = 200
const CLI_CANDIDATES = [
  process.env.LARK_CLI_PATH,
  '/opt/homebrew/bin/lark-cli',
  '/usr/local/bin/lark-cli',
].filter((candidate) => typeof candidate === 'string' && candidate.length > 0)

const execFileAsync = promisify(execFile)
let cliPathPromise

export const inject = ['webServer', 'connection']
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

function parseLooseJson(text) {
  if (typeof text !== 'string') return null
  for (let index = text.indexOf('{'); index !== -1; index = text.indexOf('{', index + 1)) {
    try {
      const value = JSON.parse(text.slice(index))
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // Progress text before the JSON payload: keep scanning.
    }
  }
  return null
}

async function inspectFeishu(url) {
  const cli = await resolveCliPath()
  let stdout = ''
  try {
    const result = await execFileAsync(cli, ['drive', '+inspect', '--url', url, '--as', 'user', '--format', 'json'], {
      timeout: INSPECT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    })
    stdout = result.stdout
  } catch (error) {
    // A non-zero exit can still carry a JSON error body on stdout.
    stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    if (stdout.trim() === '') throw error
  }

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
  const cache = new Map(), inflight = new Map()
  return async target => {
    const key = target.lookup
    const cached = cache.get(key)
    if (cached?.expiresAt > Date.now()) return cached.value
    if (inflight.has(key)) return inflight.get(key)
    if (inflight.size >= MAX_INFLIGHT) return { ok: false, error: 'busy' }
    const job = Promise.resolve().then(async () => {
      if (isDoc(target.kind)) return inspectDocument(key)
      const allowUrl = url => allowedHop(target.kind, url)
      const npm = target.kind === 'web' ? parseNpmPage(target.ref) : null
      const signal = npm ? AbortSignal.timeout(NPM_TIMEOUT_MS) : undefined
      const budget = npm ? createPublicBudget() : undefined
      if (npm) {
        try {
          // Registry identity is constructed from validated components, never from page metadata.
          // Do not forward the user's query/fragment or follow redirects to another endpoint.
          const data = await readJson(npm.registryUrl, {
            allowUrl: url => url.href === npm.registryUrl,
            publicDnsFallback, signal, budget,
          })
          const title = extractNpmTitle(npm, data)
          if (title) return title
        } catch {
          // A normal HTML page may still work when registry metadata is unavailable.
        }
        signal.throwIfAborted()
      }
      const page = await readHtml(key, { allowUrl, publicDnsFallback, signal, budget })
      return extractPageTitle(page.html, parseLink(String(page.url))?.kind ?? target.kind)
    }).then(title => {
      const label = safeLabel(title)
      if (!label) throw Error('no usable title')
      return { ok: true, kind: target.kind, title: label }
    }).catch(() => ({ ok: false, error: 'unavailable' })).then(value => {
      cache.delete(key)
      cache.set(key, { value, expiresAt: Date.now() + (value.ok ? CACHE_TTL_MS : FAILURE_TTL_MS) })
      if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
      return value
    }).finally(() => inflight.delete(key))
    inflight.set(key, job)
    return job
  }
}

export function createHandler(ctx, metadataFor = createMetadataLookup()) {
  return async (req, res) => {
    try {
      const admission = ctx.connection.admit(req)
      if ('rejection' in admission) return sendEmpty(res, admission.rejection)
      if (admission.peer.principal.kind !== 'owner' || req.headers?.['sec-fetch-site'] === 'cross-site') return sendEmpty(res, 403)
    } catch { return sendEmpty(res, 403) }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD')
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
      return
    }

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
    sendJson(res, 200, await metadataFor(target))
  }
}

export function apply(ctx) {
  // Opt-in protects existing users from silently sending domains to another DNS provider.
  const publicDnsFallback = process.env.DSH_INLINE_PREVIEW_CLOUDFLARE_DNS === '1'
  const metadataFor = createMetadataLookup({ publicDnsFallback })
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
