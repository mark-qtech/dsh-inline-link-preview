import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { MIMEType, types } from 'node:util'

const TOTAL_MS = 6_000
const MAX_URL = 4_096
const MAX_REDIRECTS = 3
const MAX_PREFIX = 128 * 1024
const MAX_DNS_RESPONSE = 16 * 1024
const MAX_WIRE = 512 * 1024 // HTTP bytes across all hops, including headers and chunk framing
const USER_AGENT = 'dsh-inline-link-preview/0.5 (+https://github.com/mark-qtech/dsh-inline-link-preview)'
const SPECIAL_TLDS = new Set('alt arpa bit corp domain example home i2p internal intra intranet invalid lan local localdomain localhost localnet mail onion private test workgroup'.split(' '))
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const REDIRECT = new Set([301, 302, 303, 307, 308])
const unavailable = () => new Error('public HTML unavailable')
const budgetStates = new WeakMap()

// An opaque token lets sequential attempts share the same immutable 512 KiB cap.
export function createPublicBudget() {
  const token = Object.freeze({})
  budgetStates.set(token, { left: MAX_WIRE })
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

// User-opted-in DoH is only used when *all* local answers are fake IPv4 addresses.
// The DoH origin and public address are constants: never send paths, queries or credentials.
async function publicAnswers(host, signal, budget, track) {
  async function query(family) {
    signal.throwIfAborted()
    const url = new URL('https://cloudflare-dns.com/dns-query')
    url.searchParams.set('name', host)
    url.searchParams.set('type', family === 4 ? 'A' : 'AAAA')
    const res = await openPage(url, '1.1.1.1', signal, budget, track, 'application/dns-json')
    try {
      signal.throwIfAborted()
      if (res.statusCode !== 200 || (header(res, 'content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity' ||
        new MIMEType(header(res, 'content-type') ?? '').essence !== 'application/dns-json') throw unavailable()
      const data = await jsonBody(res, MAX_DNS_RESPONSE)
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.Status !== 0 ||
        (data.Answer !== undefined && !Array.isArray(data.Answer)) || (data.Answer?.length ?? 0) > 128) throw unavailable()
      const answers = []
      for (const item of data.Answer ?? []) {
        if (item?.type !== 1 && item?.type !== 28) continue // e.g. a CNAME in the validated DNS chain
        if (item.type !== (family === 4 ? 1 : 28) || typeof item.data !== 'string') throw unavailable()
        answers.push(item.data)
      }
      return answers
    } finally {
      res.destroy()
    }
  }
  return Promise.all([track(query(4)), track(query(6))])
}

async function resolvePin(resolver, host, signal, budget, publicDnsFallback, track) {
  async function records(family) {
    try {
      // Absolute names: never expand a public-looking name using a local search domain.
      return await resolver[`resolve${family}`](`${host}.`)
    } catch (error) {
      if (error?.code === 'ENODATA') return [] // No records of this family. Other DNS failures fail closed.
      throw error
    }
  }
  let [v4, v6] = await Promise.all([track(records(4)), track(records(6))])
  if (!Array.isArray(v4) || !Array.isArray(v6) || !v4.length && !v6.length || v4.length + v6.length > 64) throw unavailable()
  if (publicDnsFallback === true && v4.length > 0 && v6.length === 0 &&
    v4.every(ip => isIP(ip) === 4 && fakeV4.check(ip, 'ipv4'))) {
    ;[v4, v6] = await publicAnswers(host, signal, budget, track)
    signal.throwIfAborted()
    if (!v4.length && !v6.length || v4.length + v6.length > 64) throw unavailable()
  }
  for (const [family, answers] of [[4, v4], [6, v6]]) {
    for (const ip of answers) {
      if (typeof ip !== 'string' || isIP(ip) !== family || ip.includes('%') || family === 6 && !globalV6.check(ip, 'ipv6') ||
        denied.check(ip, family === 4 ? 'ipv4' : 'ipv6')) throw unavailable()
    }
  }
  return v4[0] ?? v6[0]
}

// A request or response can finish before its unpooled socket closes; retain all until close.
function trackClose(emitter, track) {
  track(new Promise(resolve => {
    if (emitter.closed) resolve()
    else emitter.once('close', resolve)
  }))
}

// Identification is opt-in for target HTML/JSON; fixed DoH requests keep the private default.
function openPage(url, address, signal, budget, track, accept = 'text/html, application/xhtml+xml', identify = false) {
  const secure = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    // Connect to the validated literal: no second lookup (including autoSelectFamily), proxy or pooled socket.
    // The original DNS name is still the HTTP authority and the identity verified by TLS.
    const req = (secure ? https : http).get({
      protocol: url.protocol, hostname: address, path: url.pathname + url.search, agent: false, signal,
      ...(secure && { servername: url.hostname, rejectUnauthorized: true }),
      maxHeaderSize: 16 * 1024,
      headers: { Host: url.host, Accept: accept, 'Accept-Encoding': 'identity', ...(identify && { 'User-Agent': USER_AGENT }) },
    }, res => { trackClose(res, track); resolve(res) })
    req.on('error', reject)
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

async function htmlPrefix(res, mime) {
  const prefix = Buffer.alloc(MAX_PREFIX)
  let size = 0
  for await (const chunk of res) {
    size += chunk.copy(prefix, size)
    if (size === MAX_PREFIX) break // do not drain/reject a large page just because its body is long
  }
  const sniff = prefix.toString('latin1', 0, Math.min(size, 1024))
  const decoder = new TextDecoder(mime.params.get('charset') ?? metaCharset(sniff, mime.essence === 'application/xhtml+xml') ?? 'utf-8', { fatal: true })
  if (!['utf-8', 'gbk', 'gb18030', 'windows-1252', 'shift_jis', 'big5', 'euc-kr', 'windows-1251'].includes(decoder.encoding)) throw unavailable()
  // A capped prefix may end halfway through a character; don't replace it or discard the valid head.
  const html = decoder.decode(prefix.subarray(0, size), { stream: size === MAX_PREFIX })
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(html) || !startsWithHtml(html)) throw unavailable()
  return html
}

// JSON is only used for bounded service metadata, never exposed as a raw response to clients.
async function jsonBody(res, limit) {
  let size = 0
  const chunks = []
  for await (const chunk of res) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw unavailable()
    chunks.push(bytes)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}

async function readChain(url, allowUrl, resolver, signal, publicDnsFallback, mode, budget, track) {
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    const pin = await resolvePin(resolver, url.hostname, signal, budget, publicDnsFallback, track)
    signal.throwIfAborted()
    if (budget.left <= 0) throw unavailable()
    const res = await openPage(url, pin, signal, budget, track, mode === 'json' ? 'application/json' : undefined, true)
    try {
      signal.throwIfAborted()
      if (budget.left < 0) throw unavailable()
      if (REDIRECT.has(res.statusCode)) {
        if (mode === 'json' || hop >= MAX_REDIRECTS) throw unavailable()
        const next = checkedUrl(header(res, 'location'), url, allowUrl)
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw unavailable()
        url = next
        continue
      }
      if (res.statusCode !== 200 || (header(res, 'content-encoding') ?? 'identity').trim().toLowerCase() !== 'identity' ||
        /^\s*attachment\b/i.test(header(res, 'content-disposition') ?? '')) throw unavailable()
      const mime = new MIMEType(header(res, 'content-type') ?? '')
      if (mode === 'json') {
        if (mime.essence !== 'application/json' || (mime.params.get('charset') ?? 'utf-8').toLowerCase() !== 'utf-8') throw unavailable()
        const data = await jsonBody(res, MAX_PREFIX)
        if (budget.left < 0) throw unavailable()
        return data
      }
      if (mime.essence !== 'text/html' && mime.essence !== 'application/xhtml+xml') throw unavailable()
      const html = await htmlPrefix(res, mime)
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
    const { allowUrl, publicDnsFallback = false, signal: requestedSignal, budget: token } = options
    callerSignal = requestedSignal
    const budget = token === undefined ? { left: MAX_WIRE } : budgetStates.get(token)
    if (!budget || budget.left <= 0) throw unavailable()
    signal = callerSignal ? AbortSignal.any([control.signal, callerSignal]) : control.signal
    signal.throwIfAborted()
    const url = checkedUrl(input, undefined, allowUrl)
    if (mode === 'json' && url.protocol !== 'https:') throw unavailable()
    resolver = new dns.Resolver({ timeout: 3_000, tries: 1 })
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(unavailable()) }, TOTAL_MS) })
    const aborted = new Promise((_, reject) => {
      abortListener = () => reject(unavailable())
      signal.addEventListener('abort', abortListener, { once: true })
    })
    work = readChain(url, allowUrl, resolver, signal, publicDnsFallback, mode, budget, track)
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
