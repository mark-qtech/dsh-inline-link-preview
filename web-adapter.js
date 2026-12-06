// Pure web-platform metadata adapter. Never performs I/O; callers fetch only
// the returned metadataUrl with an exact-URL-pinned, no-redirect transport.
const MAX_URL = 16384
const MAX_PATH = 2048
const MAX_TITLE = 200
const UNSAFE_URL = /[\s\\<>\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
const UNSAFE_DECODED_URL = /[\p{Cc}\p{Cf}\p{Cs}\ufffc]/u
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/
const UNSAFE_TITLE = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\p{Bidi_Control}\p{Cs}\u00ad\u200b\u2060-\u206f\ufffc]/gu
const MISSING = Symbol('missing own data property')

const HF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const HF_RESERVED = new Set([
  'docs', 'blog', 'models', 'datasets', 'spaces', 'papers', 'tasks', 'pricing', 'enterprise',
  'login', 'join', 'settings', 'organizations', 'collections', 'posts', 'chat', 'api', 'new',
  'huggingface', 'subscribe', 'terms-of-service', 'privacy', 'security', 'changelog', 'careers', 'brand',
])
const CRATE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/
const PYPI_VERSION = /^[A-Za-z0-9][A-Za-z0-9._!+-]{0,63}$/
const ARXIV_MODERN = /^\d{4}\.\d{4,5}(?:v[1-9]\d?)?$/
const ARXIV_CLASSIC = /^[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v[1-9]\d?)?$/
const SE_SITES = new Map([
  ['stackoverflow.com', 'stackoverflow'],
  ['serverfault.com', 'serverfault'],
  ['superuser.com', 'superuser'],
  ['askubuntu.com', 'askubuntu'],
])
const SE_SUBDOMAIN = /^[a-z][a-z0-9-]{1,31}$/
const SE_RESERVED_SUBDOMAINS = new Set(['www', 'api', 'cdn', 'static', 'data', 'chat'])
const WIKI_LANG = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/
const WIKI_RESERVED_NS = /^(?:special|file|image|help|category|talk|user|wikipedia|portal|template|module|draft|mediawiki|timedtext|book|gadget|project|(?:user|file|category|template|wikipedia|module)_talk):/i
const RUBYGEM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const RUBYGEM_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SPOTIFY_PATH = /^\/(track|album|playlist|episode|show)\/([A-Za-z0-9]{22})\/?$/
const REDDIT_DELETED = /^\[(?:deleted|removed)(?: by [^\]]+)?\]$/i

function validUrlText(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL ||
      UNSAFE_URL.test(value) || BAD_ESCAPE.test(value)) return false
  try {
    return !UNSAFE_DECODED_URL.test(decodeURI(value))
  } catch {
    return false
  }
}

function validSemver(version) {
  if (typeof version !== 'string' || !version || version.length > 128) return false
  const match = SEMVER.exec(version)
  if (!match || !match.slice(1, 4).every(part => Number.isSafeInteger(Number(part)))) return false
  return !match[4] || match[4].split('.').every(part => !/^\d+$/.test(part) || part === '0' || part[0] !== '0')
}

function safeHfSegment(value) {
  return typeof value === 'string' && value !== '.' && value !== '..' && HF_SEGMENT.test(value) && !value.includes('..')
}

function hasDotSegment(path) {
  return path.split('/').some(seg => seg === '.' || seg === '..')
}

function validIgnoredSlug(rawSlug) {
  if (rawSlug === undefined || rawSlug === '') return true
  try {
    const slug = decodeURIComponent(rawSlug)
    return slug !== '.' && slug !== '..' && !slug.includes('/') && !slug.includes('\\') &&
      !UNSAFE_DECODED_URL.test(slug)
  } catch {
    return false
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : MISSING
}

function cleanExactTitle(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_TITLE) return null
  const text = value.replace(UNSAFE_TITLE, '').replace(/\s+/gu, ' ').trim()
  return text && text.length <= MAX_TITLE ? text : null
}

function truncateCleanTitle(value) {
  if (typeof value !== 'string' || !value || value.length > 1000) return null
  const text = value.replace(UNSAFE_TITLE, '').replace(/\s+/gu, ' ').trim()
  if (!text) return null
  if (text.length <= MAX_TITLE) return text
  return text.slice(0, MAX_TITLE - 1).replace(/[\ud800-\udbff]$/, '').trimEnd() + '…'
}

const seNamed = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', ' '],
])

function decodeBasicEntities(raw) {
  return raw.replace(/&#(?:x([\da-f]+)|(\d+));|&(amp|lt|gt|quot|apos|nbsp);/gi, (whole, hex, dec, name) => {
    if (name) return seNamed.get(name.toLowerCase()) ?? whole
    const code = hex ? Number.parseInt(hex, 16) : Number(dec)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd'
  })
}

function validSeSite(site) {
  if (typeof site !== 'string') return false
  for (const known of SE_SITES.values()) if (site === known) return true
  return SE_SUBDOMAIN.test(site) && !site.endsWith('-') && !SE_RESERVED_SUBDOMAINS.has(site)
}

function validWikiSlug(slug) {
  return typeof slug === 'string' && slug.length > 0 && slug.length <= 256 &&
    slug !== '.' && slug !== '..' && !slug.includes('/') && !slug.includes('\\') &&
    !UNSAFE_TITLE.test(slug) && !/[\u0000-\u001f\u007f]/.test(slug) && !WIKI_RESERVED_NS.test(slug)
}

function buildMetadataUrl(page) {
  const provider = ownData(page, 'provider')
  const mode = ownData(page, 'mode')
  const id = ownData(page, 'id')
  const version = ownData(page, 'version')
  const kind = ownData(page, 'kind')
  const site = ownData(page, 'site')

  if (provider === 'huggingface' && mode === 'json' && typeof id === 'string') {
    const [owner, repo, extra] = id.split('/')
    if (extra !== undefined || !safeHfSegment(owner) || !safeHfSegment(repo)) return null
    if (kind === 'model' && !HF_RESERVED.has(owner.toLowerCase())) return `https://huggingface.co/api/models/${owner}/${repo}`
    if (kind === 'dataset') return `https://huggingface.co/api/datasets/${owner}/${repo}`
    if (kind === 'space') return `https://huggingface.co/api/spaces/${owner}/${repo}`
    return null
  }
  if (provider === 'crates' && mode === 'json' && typeof id === 'string' && CRATE_NAME.test(id)) {
    if (version === null) return `https://crates.io/api/v1/crates/${encodeURIComponent(id)}?include=`
    if (validSemver(version)) return `https://crates.io/api/v1/crates/${encodeURIComponent(id)}/${encodeURIComponent(version)}`
    return null
  }
  if (provider === 'pypi' && mode === 'json' && typeof id === 'string' && PYPI_NAME.test(id) &&
      typeof version === 'string' && PYPI_VERSION.test(version) && !version.includes('..')) {
    return `https://pypi.org/pypi/${encodeURIComponent(id)}/${encodeURIComponent(version)}/json`
  }
  if (provider === 'arxiv' && mode === 'html' && typeof id === 'string' &&
      (ARXIV_MODERN.test(id) || ARXIV_CLASSIC.test(id))) {
    return `https://arxiv.org/abs/${id}`
  }
  if (provider === 'stackexchange' && mode === 'json' && typeof id === 'string' &&
      /^[1-9]\d{0,10}$/.test(id) && Number.isSafeInteger(Number(id)) && validSeSite(site)) {
    return `https://api.stackexchange.com/2.3/questions/${id}?site=${site}`
  }
  if (provider === 'reddit' && mode === 'json' && typeof id === 'string') {
    const match = /^([A-Za-z0-9_]{1,32})\/([A-Za-z0-9]{4,12})$/.exec(id)
    if (!match) return null
    const canonical = `https://www.reddit.com/r/${match[1]}/comments/${match[2]}/`
    return `https://www.reddit.com/oembed?url=${encodeURIComponent(canonical)}`
  }
  if (provider === 'wikipedia' && mode === 'json' && typeof site === 'string' &&
      WIKI_LANG.test(site) && validWikiSlug(id)) {
    return `https://${site}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(id)}`
  }
  if (provider === 'rubygems' && mode === 'json' && typeof id === 'string' &&
      RUBYGEM_NAME.test(id) && !id.includes('..')) {
    return `https://rubygems.org/api/v1/gems/${encodeURIComponent(id)}.json`
  }
  if (provider === 'spotify' && mode === 'json' && typeof id === 'string') {
    const match = /^(track|album|playlist|episode|show)\/([A-Za-z0-9]{22})$/.exec(id)
    if (!match) return null
    return `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/${match[1]}/${match[2]}`)}`
  }
  return null
}

/** Recognize popular developer and content platforms that expose clean, read-only public endpoints. */
export function parseWebAdapter(input) {
  try {
    if (!validUrlText(input)) return null
    const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i.exec(input)
    if (!match) return null
    const host = match[1].toLowerCase(), path = match[2] ?? ''
    if (!path || path.length > MAX_PATH || hasDotSegment(path)) return null

    const wikiMatch = /^([a-z]{2,3}(?:-[a-z]{2,4})?)(?:\.m)?\.wikipedia\.org$/.exec(host)
    if (wikiMatch) {
      if (!path.startsWith('/wiki/')) return null
      const rawSlug = path.slice('/wiki/'.length)
      if (!rawSlug || rawSlug.includes('/')) return null
      let slug
      try { slug = decodeURIComponent(rawSlug) } catch { return null }
      if (!validWikiSlug(slug)) return null
      const descriptor = { provider: 'wikipedia', mode: 'json', id: slug, site: wikiMatch[1] }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'huggingface.co' || host === 'www.huggingface.co') {
      const parts = path.slice(1).split('/')
      if (parts.at(-1) === '') parts.pop()
      let kind, owner, repo
      if (parts.length === 2 && !HF_RESERVED.has(parts[0].toLowerCase())) {
        kind = 'model'; [owner, repo] = parts
      } else if (parts.length === 3 && (parts[0] === 'datasets' || parts[0] === 'spaces')) {
        kind = parts[0] === 'datasets' ? 'dataset' : 'space'
        ;[, owner, repo] = parts
      } else return null
      if (!safeHfSegment(owner) || !safeHfSegment(repo)) return null
      const descriptor = { provider: 'huggingface', mode: 'json', kind, id: `${owner}/${repo}` }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'crates.io' || host === 'www.crates.io') {
      if (!path.startsWith('/crates/')) return null
      const parts = path.slice('/crates/'.length).split('/')
      if (parts.at(-1) === '') parts.pop()
      if (parts.length !== 1 && parts.length !== 2) return null
      const name = parts[0], version = parts[1] ?? null
      if (!CRATE_NAME.test(name) || (version !== null && !validSemver(version))) return null
      const descriptor = { provider: 'crates', mode: 'json', id: name, version }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'pypi.org' || host === 'www.pypi.org') {
      if (!path.startsWith('/project/')) return null
      const parts = path.slice('/project/'.length).split('/')
      if (parts.at(-1) === '') parts.pop()
      if (parts.length !== 2) return null
      const [name, version] = parts
      if (!PYPI_NAME.test(name) || !PYPI_VERSION.test(version) || version.includes('..')) return null
      const descriptor = { provider: 'pypi', mode: 'json', id: name, version }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'arxiv.org' || host === 'www.arxiv.org') {
      const m = /^\/(pdf|html)\/(.+?)\/?$/.exec(path)
      if (!m) return null
      let id = m[2]
      if (m[1] === 'pdf' && id.endsWith('.pdf')) id = id.slice(0, -4)
      if (!ARXIV_MODERN.test(id) && !ARXIV_CLASSIC.test(id)) return null
      const descriptor = { provider: 'arxiv', mode: 'html', id }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    const bareHost = host.startsWith('www.') ? host.slice(4) : host
    let site = SE_SITES.get(bareHost)
    if (!site) {
      const seSub = /^([a-z][a-z0-9-]{1,31})\.stackexchange\.com$/.exec(host)
      if (seSub && validSeSite(seSub[1])) site = seSub[1]
    }
    if (site) {
      const m = /^\/questions\/([1-9]\d{0,10})(?:\/([^/]*))?\/?$/.exec(path)
      if (!m || !Number.isSafeInteger(Number(m[1])) || !validIgnoredSlug(m[2])) return null
      const descriptor = { provider: 'stackexchange', mode: 'json', id: m[1], site }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'reddit.com' || host === 'www.reddit.com' || host === 'old.reddit.com') {
      const m = /^\/r\/([A-Za-z0-9_]{1,32})\/comments\/([A-Za-z0-9]{4,12})(?:\/([^/]*))?\/?$/.exec(path)
      if (!m || !validIgnoredSlug(m[3])) return null
      const descriptor = { provider: 'reddit', mode: 'json', id: `${m[1]}/${m[2]}` }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'rubygems.org' || host === 'www.rubygems.org') {
      const m = /^\/gems\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/?$/.exec(path)
      if (!m || m[1].includes('..')) return null
      const descriptor = { provider: 'rubygems', mode: 'json', id: m[1] }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    if (host === 'open.spotify.com') {
      const m = SPOTIFY_PATH.exec(path)
      if (!m) return null
      const descriptor = { provider: 'spotify', mode: 'json', id: `${m[1].toLowerCase()}/${m[2]}` }
      const metadataUrl = buildMetadataUrl(descriptor)
      return metadataUrl ? Object.freeze({ ...descriptor, metadataUrl }) : null
    }

    return null
  } catch {
    return null
  }
}

/** Extract a verified plain-text title from official JSON returned for the parsed page. */
export function extractWebAdapterTitle(page, data) {
  try {
    if (!record(page) || !record(data)) return null
    const provider = ownData(page, 'provider')
    const mode = ownData(page, 'mode')
    const id = ownData(page, 'id')
    const url = ownData(page, 'metadataUrl')
    if (mode !== 'json' || typeof url !== 'string' || buildMetadataUrl(page) !== url) return null

    if (provider === 'huggingface') {
      if (ownData(data, 'private') === true) return null
      const foundId = ownData(data, 'id')
      if (typeof foundId !== 'string' || foundId.toLowerCase() !== id.toLowerCase()) return null
      const parts = foundId.split('/')
      if (parts.length !== 2 || !safeHfSegment(parts[0]) || !safeHfSegment(parts[1])) return null
      const kind = ownData(page, 'kind')
      if (kind === 'model') return cleanExactTitle(`${foundId} · Hugging Face`)
      if (kind === 'dataset') return cleanExactTitle(`${foundId} · Datasets at Hugging Face`)
      if (kind === 'space') {
        const cardData = ownData(data, 'cardData')
        const rawSpaceTitle = record(cardData) ? ownData(cardData, 'title') : MISSING
        const spaceTitle = typeof rawSpaceTitle === 'string' ? cleanExactTitle(rawSpaceTitle) : null
        if (spaceTitle) {
          const combined = cleanExactTitle(`${spaceTitle} - a Hugging Face Space by ${parts[0]}`)
          if (combined) return combined
        }
        return cleanExactTitle(`${foundId} · Hugging Face Space`)
      }
      return null
    }

    if (provider === 'crates') {
      const version = ownData(page, 'version')
      if (version === null) {
        const crate = ownData(data, 'crate')
        if (!record(crate) || ownData(crate, 'name') !== id) return null
        const candidates = [ownData(crate, 'default_version'), ownData(crate, 'max_stable_version')]
        const picked = candidates.find(v => validSemver(v))
        return cleanExactTitle(picked ? `${id}@${picked} - crates.io` : `${id} - crates.io`)
      }
      const ver = ownData(data, 'version')
      if (!record(ver) || ownData(ver, 'crate') !== id || ownData(ver, 'num') !== version) return null
      return cleanExactTitle(`${id}@${version} - crates.io`)
    }

    if (provider === 'pypi') {
      const version = ownData(page, 'version')
      const info = ownData(data, 'info')
      if (!record(info)) return null
      const name = ownData(info, 'name')
      const foundVersion = ownData(info, 'version')
      const norm = s => s.replace(/[-_.]+/g, '-').toLowerCase()
      if (typeof name !== 'string' || !PYPI_NAME.test(name) || norm(name) !== norm(id) || foundVersion !== version) return null
      return cleanExactTitle(`${name}@${foundVersion} - PyPI`)
    }

    if (provider === 'stackexchange') {
      const items = ownData(data, 'items')
      if (!Array.isArray(items) || items.length < 1 || !record(items[0])) return null
      if (ownData(items[0], 'question_id') !== Number(id)) return null
      const raw = ownData(items[0], 'title')
      if (typeof raw !== 'string' || raw.length > 1000) return null
      return truncateCleanTitle(decodeBasicEntities(raw))
    }

    if (provider === 'reddit') {
      if (ownData(data, 'provider_name') !== 'Reddit') return null
      const title = truncateCleanTitle(ownData(data, 'title'))
      if (!title || /^reddit$/i.test(title) || REDDIT_DELETED.test(title)) return null
      return title
    }

    if (provider === 'wikipedia') {
      const type = ownData(data, 'type')
      if (type !== 'standard' && type !== 'disambiguation') return null
      const title = truncateCleanTitle(ownData(data, 'title'))
      if (!title) return null
      const suffix = ownData(page, 'site') === 'zh' ? ' - 维基百科' : ' - Wikipedia'
      return truncateCleanTitle(title + suffix)
    }

    if (provider === 'rubygems') {
      if (ownData(data, 'name') !== id) return null
      const version = ownData(data, 'version')
      const suffix = typeof version === 'string' && RUBYGEM_VERSION.test(version) ? `@${version}` : ''
      return cleanExactTitle(`${id}${suffix} - RubyGems`)
    }

    if (provider === 'spotify') {
      if (ownData(data, 'provider_name') !== 'Spotify') return null
      const title = truncateCleanTitle(ownData(data, 'title'))
      if (!title || /^spotify$/i.test(title)) return null
      return title
    }

    return null
  } catch {
    return null
  }
}
