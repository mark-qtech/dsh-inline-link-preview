// Static HTML only. The result is a plain-text label, never trusted HTML.
const MAX_HTML = 1024 * 1024 // UTF-16 units; the transport also bounds the response bytes
const MAX_TITLE = 200
const space = c => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'

const named = new Map(Object.entries({
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·',
  bull: '•', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', euro: '€',
  pound: '£', yen: '¥', cent: '¢', deg: '°', eacute: 'é', Eacute: 'É',
  lrm: '', rlm: '', shy: '', zwj: '\u200d', zwnj: '\u200c',
}))

function plain(raw) {
  const text = raw.replace(/&#(?:x([\da-f]+)|(\d+));?|&([a-z][a-z\d]{0,31});|&(amp|quot|lt|gt|nbsp)(?![a-z\d=;])/gi,
    (whole, hex, decimal, name, legacy) => {
      if (name || legacy) return named.get(name || legacy) ?? whole
      const n = hex ? Number.parseInt(hex, 16) : Number(decimal)
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '\ufffd'
    })
  return text.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu, '')
    .replace(/\s+/gu, ' ').trim()
}

// Match status phrases, not keywords: a real issue titled “Fix sign-in error” is useful.
const statusTitles = new Set([
  'just a moment', 'attention required', 'one more step', 'captcha', 'robot check',
  'access denied', 'access forbidden', 'forbidden', 'unauthorized', 'unauthorised', 'not found',
  'page not found', 'site not found', 'repository not found', 'repository access blocked',
  'error', 'bad gateway', 'internal server error', 'service unavailable', 'too many requests',
  'something went wrong', 'authentication required', 'login required', 'sign in required',
  '登录', '登陆', '请先登录', '请登录', '安全验证', '人机验证', '验证码', '访问受限', '拒绝访问', '页面不存在', '出错了',
])
const statusPatterns = [
  /^(?:sign[ -]?in|log[ -]?in)(?: to .+)?$/i, /^please (?:log|sign) in(?: .+)?$/i,
  /^(?:checking|verifying) your browser(?: .+)?$/i, /^are you (?:a )?(?:human|robot)$/i,
  /^(?:please )?(?:verify|confirm)(?: that)? you(?: are|'re) (?:a )?human$/i,
  /^(?:security|human|captcha) (?:check|verification|challenge)$/i,
  /^(?:(?:http(?: error)?|error)\s*)?[45]\d\d(?:[ :.\-–—]+(?:error|page not found|not found|forbidden|unauthorized|bad gateway|internal server error|service unavailable|too many requests))?$/i,
]
const wechatNotices = [
  /^(?:(?:当前|访问)?环境异常|(?:访问|操作)(?:过于)?频繁|系统繁忙|请(?:进行|完成)?(?:安全)?验证)(?:$|[，,。！!：:]|后继续)/u,
  /^请在微信(?:客户端)?(?:中)?打开(?:$|此链接|该链接|链接)/u,
  /^(?:该|此|本)?(?:文章|内容|链接|页面)(?:已被(?:发布者|作者|用户)?删除|已删除|不存在|已过期|暂(?:时)?不(?:可见|可访问|能查看)|无法(?:访问|查看)|因违规无法查看|已被(?:作者)?(?:设置为|设为)(?:仅自己可见|不可见))/u,
  /^(?:发布者|作者)已删除(?:该|此)?(?:文章|内容)/u,
]
const wechatNotice = text => wechatNotices.some(re => re.test(text))
const generic = /^(?:home|homepage|index(?:\.html?)?|untitled(?: (?:page|document))?|loading|redirecting|please wait|首页|无标题|加载中|正在加载)$/i
const wechatBrand = /^(?:微信公众平台|公众号|微信公众号(?:平台)?|微信|weixin|wechat|(?:wechat|weixin) official accounts? platform)$/iu
const githubBrand = /^github(?:\.com)?$/i

function label(raw, kind) {
  const text = plain(raw)
  // Bound all phrase/segment matching, independent of the size of an attribute or title.
  const sample = text.slice(0, 1000)
  const parts = sample.split(/\s+[-·—–]\s+|[|｜]/u).map(s => s.trim().replace(/[.!?…。！？]+$/u, '').toLowerCase())
  const gate = parts.some(s => statusTitles.has(s) || statusPatterns.some(re => re.test(s)) || (kind === 'wechat' && wechatNotice(s)))
  const empty = parts.every(s => !s || generic.test(s) || (kind === 'wechat' && wechatBrand.test(s)) || (kind === 'github' && githubBrand.test(s)))
  if (gate || empty || !/[^\s\p{P}\ufffd]/u.test(sample)) return { gate, text: '' }
  if (text.length <= MAX_TITLE) return { gate, text }
  return { gate, text: text.slice(0, MAX_TITLE - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…' }
}

// Scan forward once, including through quoted attributes with embedded '>'. This is a
// metadata reader, not a browser tree builder: an incomplete tag never becomes evidence.
const tagName = /<(\/?)([a-z][^\t\n\f\r />]*)/iy
function tagAt(html, at) {
  tagName.lastIndex = at
  const match = tagName.exec(html)
  if (!match) return null
  const name = match[2].toLowerCase(), closing = !!match[1]
  const attrs = Object.create(null)
  let i = tagName.lastIndex, selfClosing = false
  while (i < html.length) {
    const c = html[i++]
    if (c === '>') return { name, closing, attrs, selfClosing, end: i }
    if (space(c)) continue
    if (c === '/') { selfClosing = html[i] === '>'; continue }
    const start = i - 1
    while (i < html.length && !space(html[i]) && html[i] !== '/' && html[i] !== '=' && html[i] !== '>') i++
    const key = html.slice(start, i).toLowerCase()
    while (space(html[i])) i++
    let value = ''
    if (html[i] === '=') {
      i++
      while (space(html[i])) i++
      const q = html[i]
      if (q === '"' || q === "'") {
        const end = html.indexOf(q, ++i)
        if (end < 0) break
        value = html.slice(i, end)
        i = end + 1
      } else {
        const begin = i
        while (i < html.length && !space(html[i]) && html[i] !== '>') i++
        value = html.slice(begin, i)
      }
    }
    if ((key === 'id' || key === 'property' || key === 'name' || key === 'content') && attrs[key] === undefined) attrs[key] = value
  }
  return { incomplete: true }
}

const rawEnd = new Map('script style title textarea noscript iframe xmp noembed noframes'.split(' ')
  .map(name => [name, new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')]))
const inert = new Set(['template', 'svg', 'math'])

function* pageParts(html) {
  const hidden = []
  const commentEnd = /--!?>/g
  let i = 0
  while (i < html.length) {
    const at = html.indexOf('<', i)
    if (at !== i && !hidden.length) yield html.slice(i, at < 0 ? html.length : at)
    if (at < 0) break
    if (html.startsWith('<!--', at)) {
      commentEnd.lastIndex = at + 4
      if (!commentEnd.test(html)) break
      i = commentEnd.lastIndex
      continue
    }
    if (html.startsWith('<!', at) || html.startsWith('<?', at)) {
      const end = html.indexOf('>', at + 2)
      if (end < 0) break
      i = end + 1
      continue
    }
    const tag = tagAt(html, at)
    if (!tag) { if (!hidden.length) yield '<'; i = at + 1; continue }
    if (tag.incomplete) break
    i = tag.end
    if (tag.name === 'plaintext' && !tag.closing) break
    const end = rawEnd.get(tag.name)
    if (end && !tag.closing) {
      end.lastIndex = i
      const match = end.exec(html)
      if (!match) break
      const close = tagAt(html, match.index)
      if (close.incomplete) break
      if (tag.name === 'title' && !hidden.length) yield { ...tag, title: html.slice(i, match.index) }
      i = close.end
    } else if (inert.has(tag.name)) {
      if (tag.closing) { if (hidden.at(-1) === tag.name) hidden.pop() }
      else if (!tag.selfClosing || tag.name === 'template') hidden.push(tag.name)
    } else if (!hidden.length) yield tag
  }
}

/** Extract only static page metadata (or the WeChat article heading) from a fetched HTML prefix. */
export function extractPageTitle(html, kind) {
  if (typeof html !== 'string' || !['github', 'wechat', 'web'].includes(kind)) return ''
  let og = '', document = '', twitter = '', article = '', heading = null
  for (const part of pageParts(html.slice(0, MAX_HTML))) {
    if (typeof part === 'string') {
      if (heading) heading.chunks.push(part)
      // WeChat can serve a 200 response with a short, visible removal/verification notice.
      // Match only short visible text nodes, not script templates or arbitrary page source.
      else if (kind === 'wechat' && part.length <= 1024 && wechatNotice(plain(part))) return ''
      continue
    }
    const { name, attrs, closing } = part
    if (!closing && name === 'title') {
      const result = label(part.title, kind)
      if (result.gate) return '' // don't trust stale OG metadata on a sign-in/error page
      document ||= result.text
    } else if (!closing && name === 'meta') {
      const keys = [attrs.property, attrs.name].map(value => value?.trim().toLowerCase())
      if (keys.includes('og:title') || keys.includes('twitter:title')) {
        const result = label(attrs.content ?? '', kind)
        if (result.gate) return '' // a gate in any recognized title invalidates stale metadata
        if (keys.includes('og:title')) og ||= result.text
        if (keys.includes('twitter:title')) twitter ||= result.text
      }
    } else if (!closing && name === 'form' && attrs.id === 'challenge-form') return ''
    else if (name === 'h1' || (kind === 'wechat' && name === 'h2')) {
      if (!closing) heading = { name, article: kind === 'wechat' && attrs.id?.trim() === 'activity-name', chunks: [] }
      else if (heading?.name === name) {
        const result = label(heading.chunks.join(''), kind)
        if (result.gate) return ''
        if (heading.article) article ||= result.text
        heading = null
      }
    } else if (heading && name === 'br' && !closing) heading.chunks.push(' ')
  }
  // Unmarked headings can be hidden, navigation or login content. This metadata
  // scanner cannot establish visibility or page intent, so only WeChat's explicit
  // article marker is trusted as a heading source.
  return article || og || document || twitter
}
