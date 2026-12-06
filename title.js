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
  colon: ':', excl: '!', period: '.', quest: '?', vert: '|', verbar: '|', VerticalLine: '|',
  Tab: '\t', NewLine: '\n', NonBreakingSpace: '\u00a0', emsp13: '\u2004', emsp14: '\u2005',
  hairsp: '\u200a', MediumSpace: '\u205f', numsp: '\u2007', puncsp: '\u2008',
  ThickSpace: '\u205f\u200a', ThinSpace: '\u2009', VeryThinSpace: '\u200a',
  NoBreak: '', ZeroWidthSpace: '', NegativeMediumSpace: '', NegativeThickSpace: '',
  NegativeThinSpace: '', NegativeVeryThinSpace: '', af: '', ApplyFunction: '',
  ic: '', InvisibleComma: '', it: '', InvisibleTimes: '',
}))

// Compare attribute values after ONE character-reference decode, without label
// sanitization: deleting controls or directional marks could invent an ID/key.
// These are the named references that can form a recognized key (colon) or
// leading/trailing whitespace trimmed by the existing metadata comparisons.
const attributeNames = new Map(Object.entries({
  amp: '&', AMP: '&', colon: ':', Tab: '\t', NewLine: '\n', nbsp: '\u00a0',
  NonBreakingSpace: '\u00a0', ensp: '\u2002', emsp: '\u2003', emsp13: '\u2004', emsp14: '\u2005',
  numsp: '\u2007', puncsp: '\u2008', thinsp: '\u2009', ThinSpace: '\u2009',
  hairsp: '\u200a', VeryThinSpace: '\u200a', MediumSpace: '\u205f', ThickSpace: '\u205f\u200a',
}))

// Numeric character references 0x80–0x9F use HTML's Windows-1252 replacements.
const c1 = {
  128: 0x20ac, 130: 0x201a, 131: 0x0192, 132: 0x201e, 133: 0x2026, 134: 0x2020, 135: 0x2021,
  136: 0x02c6, 137: 0x2030, 138: 0x0160, 139: 0x2039, 140: 0x0152, 142: 0x017d,
  145: 0x2018, 146: 0x2019, 147: 0x201c, 148: 0x201d, 149: 0x2022, 150: 0x2013,
  151: 0x2014, 152: 0x02dc, 153: 0x2122, 154: 0x0161, 155: 0x203a, 156: 0x0153,
  158: 0x017e, 159: 0x0178,
}
function numericReference(hex, decimal) {
  const n = hex ? Number.parseInt(hex, 16) : Number(decimal)
  return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(c1[n] ?? n) : '\ufffd'
}

function decodeReferences(raw, names) {
  return raw.replace(/&#(?:x([\da-f]+)|(\d+));?|&([a-z][a-z\d]{0,31});|&(amp|quot|lt|gt|nbsp)(?![a-z\d=;])/gi,
    (whole, hex, decimal, name, legacy) => {
      if (name || legacy) return names.get(name || legacy) ?? whole
      return numericReference(hex, decimal)
    })
}

const attribute = raw => raw === undefined ? undefined : decodeReferences(raw, attributeNames)

// Complete HTML legacy names permitted without a semicolon. Unsupported ones
// cause a candidate to fail closed rather than leak an undecoded reference.
const legacyNames = new Set(('Aacute aacute Acirc acirc acute AElig aelig Agrave agrave AMP amp Aring aring ' +
  'Atilde atilde Auml auml brvbar Ccedil ccedil cedil cent COPY copy curren deg divide Eacute eacute ' +
  'Ecirc ecirc Egrave egrave ETH eth Euml euml frac12 frac14 frac34 GT gt Iacute iacute Icirc icirc iexcl ' +
  'Igrave igrave iquest Iuml iuml laquo LT lt macr micro middot nbsp not Ntilde ntilde Oacute oacute ' +
  'Ocirc ocirc Ograve ograve ordf ordm Oslash oslash Otilde otilde Ouml ouml para plusmn pound QUOT quot ' +
  'raquo REG reg sect shy sup1 sup2 sup3 szlig THORN thorn times Uacute uacute Ucirc ucirc Ugrave ugrave ' +
  'uml Uuml uuml Yacute yacute yen yuml').split(' '))

function decodeLabel(raw, inAttribute = false) {
  let uncertain = false
  const text = raw.replace(/&#(?:x([\da-f]+)|(\d+));?|&([a-z][a-z\d]*);|&([a-z][a-z\d]*)/gi,
    (whole, hex, decimal, name, partial, offset) => {
      if (hex || decimal) return numericReference(hex, decimal)
      if (name) {
        if (named.has(name)) return named.get(name)
        uncertain = true // unknown (or valid but unsupported) named reference
        return whole
      }
      // A semicolonless legacy name can be a prefix in text. In an attribute,
      // HTML leaves it literal when the next character is alphanumeric or '='.
      for (let n = Math.min(6, partial.length); n > 0; n--) {
        const legacy = partial.slice(0, n)
        if (!legacyNames.has(legacy)) continue
        const next = raw[offset + 1 + n] ?? ''
        if (inAttribute && /[a-z\d=]/i.test(next)) return whole
        if (!named.has(legacy)) { uncertain = true; return whole }
        return named.get(legacy) + partial.slice(n)
      }
      return whole // a literal ampersand, not an HTML character reference
    })
  return { text, uncertain }
}

function sanitize(text) {
  return text.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu, '')
    .replace(/\s+/gu, ' ').trim()
}

function plain(raw) {
  return sanitize(decodeLabel(raw).text)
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

function label(raw, kind, inAttribute = false) {
  const decoded = decodeLabel(raw, inAttribute)
  // A candidate whose named references we cannot decode is not safe evidence.
  // A later duplicate must not hide a gate behind an unsupported reference.
  if (decoded.uncertain) return { gate: true, text: '' }
  const text = sanitize(decoded.text)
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
    if ((key === 'id' || key === 'property' || key === 'name' || key === 'content' || key === 'inert') && attrs[key] === undefined) attrs[key] = value
  }
  return { incomplete: true }
}

const rawEnd = new Map('script style title textarea noscript iframe xmp noembed noframes'.split(' ')
  .map(name => [name, new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')]))
// HTML script data has escaped and double-escaped states; an apparent closing
// tag in the latter is still script text. Only inspect tokenizer delimiters,
// never script data as metadata or code.
const scriptTokens = /<!--|-->|<\/?script(?=[\t\n\f\r />])/ig
function scriptClose(html, start) {
  let state = 'data', match
  scriptTokens.lastIndex = start
  while ((match = scriptTokens.exec(html))) {
    const token = match[0].toLowerCase()
    if (token === '<!--') {
      if (state === 'data') state = 'escaped'
      // The two dashes are already part of the marker, so <!--> and <!--->
      // immediately return from any escaped state to script data.
      while (html[scriptTokens.lastIndex] === '-') scriptTokens.lastIndex++
      if (html[scriptTokens.lastIndex] === '>') { scriptTokens.lastIndex++; state = 'data' }
    } else if (token === '-->' && state !== 'data') state = 'data'
    else if (token === '<script' && state === 'escaped') state = 'double'
    else if (token === '</script') {
      if (state !== 'double') return match
      state = 'escaped'
    }
  }
  return null
}
const inert = new Set(['template', 'svg', 'math'])
const voidElements = new Set('area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr'.split(' '))
// These HTML start tags break out of SVG/MathML in an HTML parser. Refuse the
// page instead of pretending our bounded scanner implements the tree builder.
const foreignBreakout = new Set(('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 ' +
  'head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var font').split(' '))
const foreignEndBreakout = new Set(['br', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'body', 'html'])
// Foreign HTML integration points can cause otherwise foreign-looking tags to
// be reprocessed as HTML. Conservatively distrust later raw-title candidates.
const foreignIntegration = new Set(['foreignobject', 'desc', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext'])
// In HTML select mode most tags are ignored instead of using their usual
// tokenizer/tree behavior; script and template are handled specially there.
const selectStarts = new Set(['option', 'optgroup', 'hr', 'script', 'template'])
const selectEnds = new Set(['option', 'optgroup', 'template'])
// HTML ignores a self-closing slash on head and other non-void HTML elements.
// Only these start tags can occur in the real head without implicitly ending it.
const headTags = new Set('html head base basefont bgsound link meta title noframes style noscript script template'.split(' '))
const headEndTags = new Set(['head', 'body', 'html', 'br'])

function headWhitespace(raw) {
  const decoded = raw.replace(/&#(?:[xX]([\da-fA-F]+)|(\d+));?|&(Tab|NewLine);/g, (whole, hex, decimal, namedSpace) => {
    if (namedSpace) return ' '
    return [9, 10, 12, 13, 32].includes(hex ? Number.parseInt(hex, 16) : Number(decimal)) ? ' ' : whole
  })
  return !/[^\t\n\f\r ]/.test(decoded)
}

function nextHeadState(state, tag) {
  if (state === 'after') return state
  const { name, closing } = tag
  if (state === 'before') {
    if (!closing && name === 'head') return tag.attrs.inert === undefined ? 'head' : 'after'
    // Any other start tag except html creates an implicit head. Once it exists,
    // a later <head> cannot make that implicit head an explicit one.
    if ((!closing && name !== 'html') || (closing && headEndTags.has(name))) return 'after'
    return state
  }
  if (state === 'afterHead') {
    // HTML temporarily processes head metadata against the existing head until
    // body insertion; a repeated head end tag is ignored rather than closing it.
    if (closing) return name !== 'head' && headEndTags.has(name) ? 'after' : state
    return headTags.has(name) ? state : 'after'
  }
  if (closing && name === 'head') return 'afterHead'
  if (closing ? headEndTags.has(name) : !headTags.has(name)) return 'after'
  return state
}

function* pageParts(html) {
  const hidden = []
  const commentEnd = /--!?>/g
  let i = 0, headState = 'before', foreignDepth = 0, foreignAmbiguous = false, selectOpen = false
  while (i < html.length) {
    const at = html.indexOf('<', i)
    if (at !== i && !hidden.length) {
      const end = at < 0 ? html.length : at
      const text = html.slice(i, end)
      // In the HTML head insertion mode, only ASCII whitespace stays in head.
      if (headState !== 'after' && !headWhitespace(text)) headState = 'after'
      yield text
    }
    if (at < 0) break
    if (html.startsWith('<!--', at)) {
      // HTML also abruptly ends empty comments at <!--> and <!--->.
      if (html.startsWith('<!-->', at)) { i = at + 5; continue }
      if (html.startsWith('<!--->', at)) { i = at + 6; continue }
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
    if (!tag) {
      // A non-letter after </ starts a bogus comment (or an empty </>), not
      // text or nested metadata. Quotes do not protect its closing >.
      if (html.startsWith('</', at)) {
        const end = html.indexOf('>', at + 2)
        if (end < 0) break
        i = end + 1
        continue
      }
      if (!hidden.length) { headState = 'after'; yield '<' }
      i = at + 1
      continue
    }
    if (tag.incomplete) break
    i = tag.end
    if (foreignDepth && ((!tag.closing && foreignBreakout.has(tag.name)) ||
      (tag.closing && foreignEndBreakout.has(tag.name)) ||
      (tag.closing && (tag.name === 'svg' || tag.name === 'math') && hidden.at(-1) !== tag.name))) {
      yield { unsafe: true }
      return
    }
    if (foreignDepth && !tag.closing && foreignIntegration.has(tag.name)) foreignAmbiguous = true
    if (!hidden.length) {
      // Frameset insertion modes ignore metadata and many other ordinary tags;
      // this scanner cannot safely recover the document tree in those modes.
      if (!tag.closing && tag.name === 'frameset') { yield { unsafe: true }; return }
      if (tag.name === 'select') {
        if (tag.closing) selectOpen = false
        else if (selectOpen) { yield { unsafe: true }; return }
        else selectOpen = true // HTML ignores a self-closing slash on select
      } else if (selectOpen && !(tag.closing ? selectEnds : selectStarts).has(tag.name)) {
        // A select insertion mode can ignore these tags. Treating one as a
        // raw-text region or metadata, or letting it close a heading, could
        // swallow a later gate or spoof a title.
        yield { unsafe: true }
        return
      }
      headState = nextHeadState(headState, tag)
    }
    if (tag.name === 'plaintext' && !tag.closing) break
    const end = rawEnd.get(tag.name)
    if (end && !tag.closing) {
      end.lastIndex = i
      const match = tag.name === 'script' ? scriptClose(html, i) : end.exec(html)
      // HTML and foreign tokenizer states differ. An integration point or raw
      // content containing markup is not safe for this simplified scanner.
      if (foreignDepth && (!match || (tag.name === 'title' && foreignAmbiguous) || html.indexOf('<', i) !== match.index)) {
        yield { unsafe: true }
        return
      }
      if (!match) break
      const close = tagAt(html, match.index)
      if (close.incomplete) break
      if (tag.name === 'title' && !hidden.length) yield { ...tag, title: html.slice(i, match.index) }
      i = close.end
    } else if (inert.has(tag.name)) {
      if (tag.closing) {
        if (hidden.at(-1) === tag.name) {
          hidden.pop()
          if (tag.name !== 'template' && --foreignDepth === 0) foreignAmbiguous = false
        }
      } else if (!tag.selfClosing || tag.name === 'template') {
        hidden.push(tag.name)
        if (tag.name !== 'template') foreignDepth++
      }
    } else if (!hidden.length) yield { ...tag, inHead: headState === 'head', afterHead: headState === 'afterHead' }
  }
}

const SITE_SUFFIX_RULES = [
  ['zhihu.com', /\s*[|｜–—-]\s*知乎(?:专栏)?$/u],
  ['juejin.cn', /\s*[|｜–—-]\s*掘金$/u],
  ['bilibili.com', /\s*[_-]\s*哔哩哔哩(?:_bilibili)?$/iu],
  ['csdn.net', /\s*[|｜_–—-]\s*CSDN博客$/iu],
  ['sspai.com', /\s*[|｜–—-]\s*少数派$/u],
  ['cnblogs.com', /\s*[|｜–—-]\s*博客园$/u],
  ['oschina.net', /\s*[|｜–—-]\s*OSCHINA(?:\s*[|｜–—-]\s*中文开源技术交流社区)?$/iu],
  ['ithome.com', /\s*[|｜–—-]\s*IT之家$/iu],
  ['gitee.com', /\s*[|｜–—-]\s*Gitee(?:\.com)?$/iu],
  ['v2ex.com', /\s*[|｜–—-]\s*V2EX$/iu],
  ['segmentfault.com', /\s*[|｜–—-]\s*SegmentFault\s*思否$/iu],
  ['news.ycombinator.com', /\s*[|｜]\s*Hacker News$/i],
  ['stackoverflow.com', /\s*[–—-]\s*Stack Overflow$/i],
  ['developer.mozilla.org', /\s*[|｜–—-]\s*MDN(?: Web Docs)?$/i],
  ['medium.com', /\s*[|｜–—-]\s*Medium$/i],
]

function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith('.' + domain)
}

export function stripKnownSiteSuffix(title, hostname = '') {
  if (typeof title !== 'string' || !title) return ''
  if (typeof hostname !== 'string' || !hostname) return title
  const host = hostname.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!host) return title
  for (const [domain, pattern] of SITE_SUFFIX_RULES) {
    if (!hostMatchesDomain(host, domain)) continue
    const stripped = title.replace(pattern, '').trim()
    if (stripped !== title && Array.from(stripped).length >= 4) return stripped
    return title
  }
  return title
}

/** Extract static HTML metadata only; XHTML needs an XML parser and is refused.
 * The two-argument form treats input as HTML for compatibility. Network callers
 * must supply the trusted transport's canonical MIME essence as contentType. */
export function extractPageTitle(html, kind, contentType = 'text/html', hostname = '') {
  if (typeof html !== 'string' || !['github', 'wechat', 'web'].includes(kind) || contentType !== 'text/html') return ''
  let og = '', document = '', twitter = '', standard = '', article = '', heading = null, uncertainInert = false
  for (const part of pageParts(html.slice(0, MAX_HTML))) {
    if (typeof part === 'string') {
      if (heading) heading.chunks.push(part)
      // WeChat can serve a 200 response with a short, visible removal/verification notice.
      // Match only short visible text nodes, not script templates or arbitrary page source.
      else if (kind === 'wechat' && part.length <= 1024 && wechatNotice(plain(part))) return ''
      continue
    }
    if (part.unsafe) return ''
    const { name, attrs, closing } = part
    if (!closing && attrs.inert !== undefined) {
      // A meta is void: its own metadata can be ignored without guessing a tree.
      if (name === 'meta') continue
      // HTML may merge root/body attributes retroactively; title is itself a
      // candidate and a head controls every source inside it. Never trust them.
      if (name === 'html' || name === 'head' || name === 'body' || name === 'title') return ''
      // Void elements cannot be ancestors. For other elements we cannot prove
      // where they end (implicit closes, foster parenting, misnested tags), so
      // reject any later candidate rather than guessing its inert ancestry.
      if (!voidElements.has(name)) uncertainInert = true
    }
    if (!closing && name === 'title') {
      if (uncertainInert) return ''
      const result = label(part.title, kind)
      if (result.gate) return '' // don't trust stale OG metadata on a sign-in/error page
      document ||= result.text
    } else if (!closing && name === 'meta') {
      const keys = [attribute(attrs.property), attribute(attrs.name)].map(value => value?.trim().toLowerCase())
      const headTitle = part.inHead && keys[1] === 'title'
      const afterHeadGate = part.afterHead && keys[1] === 'title'
      if (keys.includes('og:title') || keys.includes('twitter:title') || headTitle || afterHeadGate) {
        if (uncertainInert) return ''
        const result = label(attrs.content ?? '', kind, true)
        if (result.gate) return '' // a gate in any recognized title invalidates stale metadata
        if (keys.includes('og:title')) og ||= result.text
        if (keys.includes('twitter:title')) twitter ||= result.text
        if (headTitle) standard ||= result.text
      }
    } else if (!closing && name === 'form' && attribute(attrs.id) === 'challenge-form') return ''
    else if (name === 'h1' || (kind === 'wechat' && name === 'h2')) {
      if (uncertainInert) return ''
      if (!closing) heading = { name, article: kind === 'wechat' && attribute(attrs.id)?.trim() === 'activity-name', chunks: [] }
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
  const rawResult = article || og || document || twitter || standard
  return kind === 'web' && rawResult && hostname ? stripKnownSiteSuffix(rawResult, hostname) : rawResult
}
