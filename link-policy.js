// Pure policy shared by the Host and the dependency-free browser bundle (see build-client.js).
// lookup: safe metadata address; ref: the text copied/sent/opened. Never replace ref with a redirect.
export function parseLink(text, options) {
  if (typeof text !== 'string' || text.length > 16384) return null
  const raw = text.trim()
  if (!/^https?:\/\//i.test(raw) || /[\s\\<>\u0000-\u001f\u007f\ufffc]/u.test(raw)) return null
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  if (!/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]*$/i.test(host) ||
      /\.(?:local|localhost|internal|intranet|lan|home|corp|test|example|invalid|onion|alt|arpa)$/i.test(host)) return null

  const ignoredInput = options?.ignoredDomains
  if (ignoredInput) {
    const tokens = Array.isArray(ignoredInput) ? ignoredInput : String(ignoredInput).split(/[\s,;]+/u)
    for (const entry of tokens) {
      const domain = String(entry ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '')
      if (!domain) continue
      if (host === domain || host.endsWith('.' + domain)) return null
    }
  }

  const feishu = /(?:^|\.)(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/i.test(host)
  const publicFeishuHost = /^(?:www\.|open\.)?(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/i
  const wechat = host === 'mp.weixin.qq.com'
  const stripTracking = options?.stripTrackingParams !== false
  const feishuSecret = /^(?:disposable_login_token|(?:user_|tenant_|app_)?access_token|refresh_token|id_token)$/i
  const webSecret = /^(?:x-amz-.+|x-goog-.+|(?:.*[_-])?(?:token|secret|signature|credential|password|ticket|sessionid|auth|jwt|sig)(?:[_-].*)?|api[_-]?key|access[_-]?key(?:id)?|authkey|passwd|oauth|code|sso|key|session)$/i
  const wxSecret = /^(?:pass_ticket|appmsg_token|wxtoken|key|uin|exportkey|wx_header)$/i
  const trackingParam = /^(?:utm_[a-z0-9_]+|spm|spm_id_from|vd_source|from_spmid|share_source|share_medium|share_plat|share_session_id|share_tag|share_times|unique_k|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|mkt_tok)$/i

  // Preserve escaping/order of unaffected fields, including ordinary paragraph anchors.
  const strip = (fields, includeTracking) => fields.split('&').filter(field => {
    if (!field) return false
    let key
    try { key = decodeURIComponent(field.split('=', 1)[0]) } catch { return true }
    if (feishu ? feishuSecret.test(key) : (wxSecret.test(key) || webSecret.test(key))) return false
    if (includeTracking && trackingParam.test(key)) return false
    return true
  }).join('&')

  function cleanShareRef() {
    const query = url.search.slice(1), clean = query ? strip(query, stripTracking) : ''
    if (clean !== query) url.search = clean
    const hash = url.hash.slice(1), split = hash.indexOf('?')
    const fields = hash ? strip(hash.slice(split + 1), false) : ''
    const cleanHash = split < 0 ? fields : strip(hash.slice(0, split), false) + (fields ? '?' + fields : '')
    if (cleanHash !== hash) url.hash = cleanHash
    return url.href
  }
  if (feishu) {
    const space = /^\/wiki\/space\/([A-Za-z0-9][A-Za-z0-9_-]{3,64})\/?$/.exec(url.pathname)
    if (space) {
      if (url.protocol !== 'https:') return null
      return { kind: 'wiki_space', lookup: url.origin + url.pathname.replace(/\/$/, ''), ref: cleanShareRef() }
    }
    const match = /^\/(docx|wiki|minutes|docs?|sheets?|base|bitable|app|slides?|mindnotes?|file|drive\/file|drive\/folder|folder)\/([A-Za-z0-9][A-Za-z0-9_-]{7,127})\/?$/.exec(url.pathname)
    if (match) {
      if (url.protocol !== 'https:') return null
      const kindMap = {
        docs: 'doc',
        sheet: 'sheets',
        bitable: 'base',
        app: 'base',
        slide: 'slides',
        mindnotes: 'mindnote',
        'drive/file': 'file',
        'drive/folder': 'folder',
      }
      const kind = kindMap[match[1]] ?? match[1]
      return { kind, lookup: url.origin + url.pathname.replace(/\/$/, ''), ref: cleanShareRef() }
    }
    const todo = /^\/client\/todo\/(task|tasklist)\/?$/.exec(url.pathname)
    if (todo) {
      const guid = url.searchParams.get('guid')
      if (url.protocol !== 'https:' || !guid || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,64}$/.test(guid)) return null
      return { kind: todo[1], lookup: `${url.origin}/client/todo/${todo[1]}?guid=${encodeURIComponent(guid)}`, ref: cleanShareRef() }
    }
    if (!publicFeishuHost.test(host)) return null // never send enterprise tenant resources to the public web reader
  }
  if (wechat) {
    // Copied article links often carry temporary WeChat parameters. Only article identity goes on the wire.
    const lookup = new URL('https://mp.weixin.qq.com' + url.pathname)
    if (/^\/s\/?$/.test(url.pathname)) {
      if (!url.searchParams.get('__biz') || !(url.searchParams.get('mid') || url.searchParams.get('appmsgid'))) return null
      for (const key of ['__biz', 'mid', 'appmsgid', 'idx', 'sn']) {
        const value = url.searchParams.get(key)
        if (value) lookup.searchParams.set(key, value)
      }
    } else if (!/^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return null
    return { kind: 'wechat', lookup: lookup.href, ref: cleanShareRef() }
  }

  // Never automatically visit known credential/action URLs. Leave their normal paste untouched.
  if (Array.from(url.searchParams.keys()).some(key => webSecret.test(key) || feishuSecret.test(key))) return null
  if (/(?:^|[?&#])(?:access_token|id_token|refresh_token|token|code|api[_-]?key)=/i.test(url.hash)) return null
  let path
  try { path = decodeURIComponent(url.pathname) } catch { return null }
  if (/(?:^|\/)(?:login|log[-_]?in|sign[-_]?in|log[-_]?out|sign[-_]?out|oauth2?|sso|captcha|unsubscribe|reset[-_]?password|verify[-_]?email|magic[-_]?link|webhooks?)(?:\/|$)/i.test(path)) return null

  const cleanRefUrl = new URL(url.href)
  if (stripTracking && cleanRefUrl.search) {
    const strippedQuery = strip(cleanRefUrl.search.slice(1), true)
    if (strippedQuery !== cleanRefUrl.search.slice(1)) cleanRefUrl.search = strippedQuery
  }
  const ref = cleanRefUrl.href === url.href ? raw : cleanRefUrl.href
  const lookupUrl = new URL(cleanRefUrl.href)
  lookupUrl.hash = '' // fragments are for the user's navigation only
  return { kind: /^(?:www\.)?github\.com$/i.test(host) ? 'github' : 'web', lookup: lookupUrl.href, ref }
}
