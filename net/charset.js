import zlib from 'node:zlib'
import {
  EXTENDED_SNIFF_BYTES,
  MAX_PREFIX,
  PRIMARY_SNIFF_BYTES,
  unavailable,
} from './ssrf.js'

export function header(res, name) {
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

function charsetFromContent(content, raw = false) {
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
    if (!closing && name === 'meta' && (directCharset || (pragma && contentCharset))) return { charset: true, crossingCommentEnd }
    i = j
  }
  return { charset: false, crossingCommentEnd }
}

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
      if (!xml && match.index < crossingScriptCommentEnd) throw unavailable()
      return charset
    }
  }
}

export function decodeBodyStream(res, limit, allowCompressed = true) {
  const encoding = (header(res, 'content-encoding') ?? 'identity').trim().toLowerCase()
  if (encoding === '' || encoding === 'identity') {
    return { stream: res, close() {} }
  }
  if (!allowCompressed) throw unavailable()
  const opts = { chunkSize: 16 * 1024, maxOutputLength: limit + 64 * 1024 }
  let decomp
  if (encoding === 'gzip' || encoding === 'x-gzip') decomp = zlib.createGunzip(opts)
  else if (encoding === 'deflate') decomp = zlib.createInflate(opts)
  else if (encoding === 'br') decomp = zlib.createBrotliDecompress(opts)
  else throw unavailable()

  const onResError = err => decomp.destroy(err)
  const onResClose = () => { if (!res.readableEnded) decomp.destroy(unavailable()) }
  res.on('error', onResError)
  res.once('close', onResClose)
  res.pipe(decomp)
  return {
    stream: decomp,
    close() {
      res.off('error', onResError)
      res.off('close', onResClose)
      res.unpipe(decomp)
      decomp.on('error', () => {})
      decomp.destroy()
    },
  }
}

const HEAD_END_RE = /<\/head[\t\n\f\r >]/i
const TITLE_EVIDENCE_RE = /<\/title[\t\n\f\r >]|["'](?:og|twitter):title["']/i
const MIN_HEAD_CUTOFF_BYTES = 32 * 1024

export async function htmlPrefix(res, mime, stopAfterHead = false) {
  const prefix = Buffer.alloc(MAX_PREFIX)
  let size = 0
  let truncated = false
  let seenHeadEnd = false
  let seenTitleEvidence = false
  const decoded = decodeBodyStream(res, MAX_PREFIX, true)
  try {
    for await (const chunk of decoded.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const prevSize = size
      size += bytes.copy(prefix, size)
      if (size === MAX_PREFIX) {
        truncated = true
        break
      }
      if (stopAfterHead) {
        if (!seenTitleEvidence || !seenHeadEnd) {
          const scanFrom = Math.max(0, prevSize - 32)
          const windowText = prefix.toString('latin1', scanFrom, size)
          if (!seenTitleEvidence && TITLE_EVIDENCE_RE.test(windowText)) seenTitleEvidence = true
          if (!seenHeadEnd && HEAD_END_RE.test(windowText)) seenHeadEnd = true
        }
        if (seenHeadEnd && (seenTitleEvidence || size >= MIN_HEAD_CUTOFF_BYTES)) {
          truncated = true
          break
        }
      }
    }
  } finally {
    decoded.close()
  }
  const xml = mime.essence === 'application/xhtml+xml'
  let charset = mime.params.get('charset')
  if (charset == null) {
    const sniff = prefix.toString('latin1', 0, Math.min(size, PRIMARY_SNIFF_BYTES))
    charset = metaCharset(sniff, xml)
    if (charset === undefined && size > PRIMARY_SNIFF_BYTES) {
      const extended = prefix.toString('latin1', 0, Math.min(size, EXTENDED_SNIFF_BYTES))
      charset = metaCharset(extended, xml)
    }
  }
  const decoder = new TextDecoder(charset ?? 'utf-8', { fatal: true })
  if (!['utf-8', 'gbk', 'gb18030', 'windows-1252', 'shift_jis', 'big5', 'euc-kr', 'windows-1251'].includes(decoder.encoding)) throw unavailable()
  const html = decoder.decode(prefix.subarray(0, size), { stream: truncated })
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(html) || !startsWithHtml(html)) throw unavailable()
  return html
}

export async function jsonBody(res, limit, allowCompressed = true) {
  let size = 0
  const chunks = []
  const decoded = decodeBodyStream(res, limit, allowCompressed)
  try {
    for await (const chunk of decoded.stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > limit) throw unavailable()
      chunks.push(bytes)
    }
  } finally {
    decoded.close()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
}
