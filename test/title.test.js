import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPageTitle } from '../title.js'

// Local fixtures only. Paths describe the intended page; the caller classifies the URL.
const pages = [
  ['GitHub repository', 'github', '<!doctype html><html><head><title>river-lab/paper-boat · GitHub</title><meta property="og:type" content="object"><meta content="GitHub - river-lab/paper-boat: Fold &amp; float" property="og:title"></head><body><nav><a>Sign in</a></nav>', 'GitHub - river-lab/paper-boat: Fold & float'],
  ['GitHub issue', 'github', `<meta property='og:title' content='Fix the sign-in error &gt; 2 tabs · Issue #7 · river-lab/paper-boat'><title>Issue #7 · GitHub</title>`, 'Fix the sign-in error > 2 tabs · Issue #7 · river-lab/paper-boat'],
  ['GitHub pull request (document title only)', 'github', '<title>Make boats foldable &middot; Pull Request #8 &middot; river-lab/paper-boat &middot; GitHub</title>', 'Make boats foldable · Pull Request #8 · river-lab/paper-boat · GitHub'],
  ['WeChat /s/ShortArticleKey: prefer visible article h1', 'wechat', '<head><meta property="og:title" content="旧版标题"><title>微信公众平台</title></head><div class="rich_media_area_primary"><h1 class="rich_media_title" id="activity-name">\n 河畔<strong>手记</strong><br> 风与&#x5c71; </h1><div id="js_content">', '河畔手记 风与山'],
  ['WeChat /s?__biz=TestAccount&mid=10&idx=1&sn=a: head prefix only', 'wechat', '<meta property="og:type" content="article"><META NAME=og:title CONTENT="\n小城 &amp; 大海 &#x1f30a; \t"><script type="application/json">', '小城 & 大海 🌊'],
  ['WeChat: body h1 without OG', 'wechat', `<h1 ID=activity-name>写给<em>春天</em>的信</h1>`, '写给春天的信'],
  ['WeChat: bare article-specific title fallback', 'wechat', '<title>初雪之后的河岸</title>', '初雪之后的河岸'],
  ['web: OG wins, attribute order/case/quotes and whitespace', 'web', `<title>Alternate title</title><mEtA data-note='not content="decoy"' CONTENT=' A > B\n &quot;résumé&quot;&nbsp;&#8212; 明日 ' PrOpErTy = og:title>`, 'A > B "résumé" — 明日'],
  ['web: unquoted text and name attribute', 'web', '<meta CONTENT=Wind&amp;Water name=og:title />', 'Wind&Water'],
  ['web: empty OG falls back to a complete title in an incomplete document', 'web', '<meta content="   " property="og:title"><title>Memo: café &lt; 10% &amp; rising</title><div data-note="', 'Memo: café < 10% & rising'],
  ['web: only decode one layer of entities', 'web', '<title>R&amp;amp;D &copy; &#169; &#x4e2d;</title>', 'R&amp;D © © 中'],
  ['web: controls and bidirectional overrides are not part of labels', 'web', '<title>\u0000Atlas\u001b\u202e&#x2066;&rlm;\n   工\u202c具\u0007</title>', 'Atlas 工具'],
  ['web: Twitter name fallback with attribute order, case and whitespace', 'web', `<META CONTENT=' Sky &amp; Sea &mdash; 明天 ' NAME=' TwItTeR:TiTlE '>`, 'Sky & Sea — 明天'],
  ['web: Twitter property fallback with unquoted value', 'web', '<meta content=Wind&amp;Water property=twitter:title />', 'Wind&Water'],
  ['web: Twitter skips empty or generic labels', 'web', '<meta name=twitter:title content=" "><meta property=twitter:title content=Home><meta name=twitter:title content="First valid"><meta name=twitter:title content="Second valid">', 'First valid'],
  ['web: document title keeps precedence over Twitter regardless of order', 'web', '<meta name=twitter:title content="Social title"><title>Document title</title>', 'Document title'],
  ['web: OG keeps precedence over Twitter and document title', 'web', '<meta name=twitter:title content="Social title"><title>Document title</title><meta property=og:title content="Open Graph title">', 'Open Graph title'],
  ['web: a tag can declare both OG and Twitter keys', 'web', '<meta name=twitter:title property=og:title content="Shared metadata"><meta property=og:title content="Later OG">', 'Shared metadata'],
  ['GitHub: Twitter when only generic document title exists', 'github', '<title>GitHub · GitHub</title><meta name=twitter:title content="river-lab/paper-boat">', 'river-lab/paper-boat'],
  ['WeChat: Twitter when only platform document title exists', 'wechat', '<title>微信公众平台</title><meta property=twitter:title content="河畔手记">', '河畔手记'],
  ['WeChat: article heading keeps precedence over all metadata', 'wechat', '<meta name=twitter:title content="社交标题"><meta property=og:title content="旧版标题"><title>文档标题</title><h1 id=activity-name>正文标题</h1>', '正文标题'],
  ['web: Twitter labels decode one entity layer and strip controls', 'web', '<meta name=twitter:title content="A&amp;amp;B &#169; \u0000\u202e&#x2066;&rlm;\n Cafe">', 'A&amp;B © Cafe'],
]
for (const [page, kind, html, expected] of pages) test(page, () => assert.equal(extractPageTitle(html, kind), expected))

const unavailable = [
  ['GitHub brand alone', 'github', '<meta content=GitHub property=og:title><title>GitHub · GitHub</title>'],
  ['GitHub sign-in page with plausible OG', 'github', '<meta content="river-lab/paper-boat" property=og:title><title>Sign in to GitHub · GitHub</title>'],
  ['GitHub soft 404', 'github', '<TITLE>Page not found &middot; GitHub</TITLE>'],
  ['GitHub challenge despite plausible tab title', 'github', '<meta property=og:title content="Just a moment…"><title>river-lab/paper-boat</title>'],
  ['WeChat platform title is not an article title', 'wechat', '<meta name=og:title content="微信公众平台"><title>微信公众平台</title><h1>欢迎</h1>'],
  ['WeChat verification page', 'wechat', '<title>微信公众平台</title><meta name=og:title content="昨日的文章"><div class="weui-msg__title">环境异常</div><div>完成验证后即可继续访问。</div>'],
  ['WeChat removal notice with stale metadata', 'wechat', '<meta property=og:title content="河边游记"><h2 class="weui-msg__title">该内容已被发布者删除</h2>'],
  ['WeChat removal notice overrides even a retained article heading', 'wechat', '<h1 id="activity-name">旧标题</h1><p>该文章已被作者删除。</p>'],
  ['WeChat article-heading marker without a useful title', 'wechat', '<h1 id="activity-name">\u200b\n &nbsp;</h1>'],
  ['web challenge heading on a branded page', 'web', '<title>Field Notes</title><h1>Verify you are human</h1>'],
  ['web rate-limit response', 'web', '<title>429 Too Many Requests</title>'],
  ['web placeholder with no metadata', 'web', '<meta property="og:description" content="A description, not a title"><title>Untitled Document</title>'],
  ['JS-only site', 'web', `<script>document.title = 'Not a static title'</script><div id=app></div>`],
  ['comment, raw text, inert content and SVG icon titles are not page metadata', 'web', `<!-- <title>comment</title> --><script type=application/ld+json>{"example":"<meta property=og:title content=JSON>"}</script><textarea><title>draft</title></textarea><template><template><title>template</title></template></template><svg><title>Icon</title></svg>`],
  ['unterminated comment in a partial response', 'web', '<!-- navigation starts here <meta property=og:title content=not-a-title>'],
  ['incomplete quoted metadata', 'web', '<meta property=og:title content="Not complete'],
  ['truncated document title', 'web', '<title>Still loading'],
  ['Twitter rejects a challenge even with plausible OG and document titles', 'web', '<meta property=og:title content="Old title"><title>Old title</title><meta name=twitter:title content="Just a moment…">'],
  ['Twitter property rejects a sign-in gate despite an article heading', 'wechat', '<h1 id=activity-name>旧文章</h1><meta property=twitter:title content="Sign in required">'],
  ['Twitter duplicate gate is not hidden by an earlier usable value', 'web', '<meta name=twitter:title content="Old article"><meta name=twitter:title content="Access denied">'],
  ['document login gate overrides stale Twitter metadata', 'github', '<meta name=twitter:title content="river-lab/paper-boat"><title>Sign in to GitHub · GitHub</title>'],
  ['OG challenge overrides stale Twitter metadata', 'web', '<meta name=twitter:title content="Old article"><meta property=og:title content="Just a moment…">'],
  ['challenge form overrides stale Twitter metadata', 'web', '<meta name=twitter:title content="Old article"><form id=challenge-form></form>'],
  ['challenge heading overrides stale Twitter metadata', 'web', '<meta name=twitter:title content="Old article"><h1>Verify you are human</h1>'],
  ['WeChat removal notice overrides stale Twitter metadata', 'wechat', '<meta name=twitter:title content="河边游记"><div>该内容已被发布者删除。</div>'],
  ['Twitter-like descriptions are not titles', 'web', '<meta name=twitter:description content="Not a title"><meta property=twitter:title:alt content="Not a title">'],
  ['incomplete Twitter metadata is not a title', 'web', '<meta name=twitter:title content="Not complete'],
  ['hidden and unmarked headings are not title fallbacks', 'web', '<div hidden><h1>Private account</h1></div><h1>Welcome back</h1><form><input type=password></form>'],
]
for (const [page, kind, html] of unavailable) test(page, () => assert.equal(extractPageTitle(html, kind), ''))

test('ignore decoys without losing later genuine metadata in a minified document', () => {
  const decoy = '<meta property=og:title content=decoy>'
  const html = `<!--${decoy}--><STYLE>q::after{content:'${decoy}'}</STYLE><script>let example = '${decoy}'</SCRIPT ><div data-sample='${decoy}'></div><title>Actual title</title>`
  assert.equal(extractPageTitle(html, 'web'), 'Actual title')
})

test('title precedence does not depend on the order of metadata or headings', () => {
  const twitter = '<meta name=twitter:title content="Twitter title">'
  const document = '<title>Document title</title>'
  const og = '<meta property=og:title content="OG title">'
  const article = '<h1 id=activity-name>WeChat article</h1>'
  for (const order of [[twitter, document], [document, twitter]]) {
    assert.equal(extractPageTitle(order.join(''), 'web'), 'Document title')
  }
  for (const order of [[twitter, document, og], [og, document, twitter]]) {
    assert.equal(extractPageTitle(order.join(''), 'web'), 'OG title')
  }
  for (const order of [[twitter, document, og, article], [article, og, document, twitter]]) {
    assert.equal(extractPageTitle(order.join(''), 'wechat'), 'WeChat article')
  }
})

test('Twitter metadata in comments, raw text and inert content is ignored', () => {
  const decoy = '<meta name=twitter:title content=decoy>'
  const html = `<!--${decoy}--><style>${decoy}</style><script>${decoy}</script><textarea>${decoy}</textarea><template>${decoy}</template><svg><title>Icon</title><path d="M0 0"/></svg>`
  assert.equal(extractPageTitle(html, 'web'), '')
  assert.equal(extractPageTitle(`${html}<meta name=twitter:title content="Real title">`, 'web'), 'Real title')
  // A meta start tag inside SVG breaks out into HTML; it is not an inert decoy.
  assert.equal(extractPageTitle(`${html}<svg>${decoy}</svg><meta name=twitter:title content="Real title">`, 'web'), '')
})

test('Twitter labels obey the 200-character and surrogate protections', () => {
  const long = 'a'.repeat(198) + '📘'.repeat(30)
  const actual = extractPageTitle(`<meta name=twitter:title content="${long}">`, 'web')
  assert.equal(actual, 'a'.repeat(198) + '…')
  assert.ok(actual.isWellFormed())
})

test('Twitter metadata outside the bounded HTML prefix is ignored', () => {
  assert.equal(extractPageTitle(' '.repeat(1024 * 1024) + '<meta name=twitter:title content=late>', 'web'), '')
})

test('WeChat status-like strings in a script do not invalidate an article', () => {
  const html = `<script>var warning = '该内容已被发布者删除';</script><title>河道笔记</title>`
  assert.equal(extractPageTitle(html, 'wechat'), '河道笔记')
})

test('truncate a long label without cutting a surrogate pair', () => {
  const long = 'a'.repeat(198) + '📘'.repeat(30)
  const actual = extractPageTitle(`<title>${long}</title>`, 'web')
  assert.equal(actual, 'a'.repeat(198) + '…')
  assert.ok(actual.isWellFormed())
})

test('reject unsupported inputs without throwing or guessing a title', () => {
  for (const input of [undefined, null, '', {}, Buffer.from('<title>Encoded</title>')]) assert.equal(extractPageTitle(input, 'web'), '')
  assert.equal(extractPageTitle('<title>Page</title>', 'unknown'), '')
  assert.equal(extractPageTitle(`<title>${'&#99999999;&#xD800;'}</title>`, 'web'), '')
})

test('scan broken or bounded prefixes without treating script text or a partial tag as metadata', () => {
  const incomplete = '<div data-note="' + '<meta property=og:title content=wrong>'.repeat(6000)
  assert.equal(extractPageTitle(incomplete, 'web'), '')
  assert.equal(extractPageTitle('<script>' + '<script>'.repeat(40000) + '<title>wrong</title>', 'web'), '')
  assert.equal(extractPageTitle(' '.repeat(1024 * 1024) + '<title>Outside the budget</title>', 'web'), '')
})

test('standard title metadata in an explicit head uses the existing plain-text label rules', () => {
  const cases = [
    ['web', '<!doctype html><!-- note --><html lang=en><head><meta name=title content="Public notes"></head></html>', 'Public notes'],
    ['web', `<HTML><HEAD data-note='a > b'><META CONTENT=' A&amp;amp;B &amp; &#169; \u0000\u202e&#x2066;&rlm;\n Café ' NAME=' TiTlE '></HEAD>`, 'A&amp;B & © Café'],
    ['web', '<head><meta content=Wind&amp;Water NAME=TITLE /></head>', 'Wind&Water'],
    ['github', '<head><meta name=title content="river-lab/paper-boat"></head>', 'river-lab/paper-boat'],
    ['wechat', '<head><meta name=title content="河畔 &amp; 风景"></head>', '河畔 & 风景'],
    ['web', '<head/>&#32;&#x9;&Tab;&NewLine;<meta name=title content="HTML whitespace">', 'HTML whitespace'],
    ['web', '<head inertness><meta name=title content="Not an inert attribute">', 'Not an inert attribute'],
    ['web', '<head><meta name=title><meta name=title content=" "><meta name=title content=Home><meta name=title content="First useful"><meta name=title content="Later useful"></head>', 'First useful'],
    ['github', '<head><meta name=title content=GitHub><meta name=title content="Useful repository"></head>', 'Useful repository'],
    ['wechat', '<head><meta name=title content="微信公众平台"><meta name=title content="有用标题"></head>', '有用标题'],
  ]
  for (const [kind, html, expected] of cases) assert.equal(extractPageTitle(html, kind), expected, html)
})

test('standard head metadata is lower priority than every existing title source', () => {
  const standard = '<meta name=title content="Standard title">'
  for (const [kind, higher, expected] of [
    ['web', '<meta property=og:title content="Open Graph title">', 'Open Graph title'],
    ['web', '<title>Document title</title>', 'Document title'],
    ['web', '<meta name=twitter:title content="Twitter title">', 'Twitter title'],
  ]) {
    for (const content of [standard + higher, higher + standard]) {
      assert.equal(extractPageTitle(`<head>${content}</head>`, kind), expected)
    }
  }
  const fallback = `<head><meta property=og:title content=Home><title>Untitled</title><meta name=twitter:title content=Loading>${standard}</head>`
  assert.equal(extractPageTitle(fallback, 'web'), 'Standard title')
  assert.equal(extractPageTitle(`<head>${standard}<meta property=og:title content="旧标题"><title>文档标题</title><meta name=twitter:title content="社交标题"></head><body><h1 id=activity-name>正文标题</h1>`, 'wechat'), '正文标题')
  assert.equal(extractPageTitle('<head><meta name=title property=twitter:title content="Shared title"><meta name=twitter:title content="Later Twitter"></head>', 'web'), 'Shared title')
})

test('every recognized title source, including duplicate standard metadata, can reject a gate', () => {
  const stale = '<meta name=title content="Plausible standard title">'
  const validSources = '<meta property=og:title content="Plausible OG"><title>Plausible document</title><meta name=twitter:title content="Plausible Twitter">'
  const gates = [
    '<meta name=title content="Access denied">',
    '<meta NAME=TITLE content="Just a moment&hellip;">',
    `<meta name=title content="${'a'.repeat(250)} | Access denied">`,
    '<meta property=og:title content="Access denied">',
    '<meta name=twitter:title content="Sign in required">',
    '<title>Page not found</title>',
  ]
  for (const gate of gates) {
    for (const content of [gate + stale + validSources, stale + validSources + gate]) {
      assert.equal(extractPageTitle(`<head>${content}</head>`, 'web'), '', gate)
    }
  }
  assert.equal(extractPageTitle(`<head>${stale}<meta name=title content="该内容已被发布者删除"></head><h1 id=activity-name>旧文章</h1>`, 'wechat'), '')
  assert.equal(extractPageTitle(`<head>${stale}</head><body><h1>Verify you are human</h1>`, 'web'), '')
  assert.equal(extractPageTitle(`<head>${stale}</head><body><form id=challenge-form>`, 'web'), '')
  assert.equal(extractPageTitle(`<head>${stale}</head><body><title>Access denied</title>`, 'web'), '')
})

test('standard metadata follows first-attribute and first-useful-duplicate semantics', () => {
  const cases = [
    ['<head><meta name=title NAME=description content="First name"></head>', 'First name'],
    ['<head><meta name=description NAME=title content="Second name ignored"></head>', ''],
    ['<head><meta name=title content="First content" CONTENT="Access denied"></head>', 'First content'],
    ['<head><meta name=title content="Access denied" CONTENT="Second content ignored"></head>', ''],
    ['<head><meta name=title content="First usable"><meta name=title content="Second usable"></head>', 'First usable'],
    ['<head><meta name=title content=Home><meta name=title content="Useful"><meta name=title content="Access denied"></head>', ''],
    ['<head><meta property=title content="Property is not the name attribute"></head>', ''],
    ['<head><meta name=title:alt content="A different name"></head>', ''],
    ['<head><meta name=description property=title content="Not a title"></head>', ''],
  ]
  for (const [html, expected] of cases) assert.equal(extractPageTitle(html, 'web'), expected, html)
})

test('standard metadata decoys in comments, scripts, raw text and templates do not count', () => {
  const decoy = '<meta name=title content="Access denied">'
  const wrappers = [
    `<!-- ${decoy} -->`,
    `<script>let example = '${decoy}';</script>`,
    `<script>let example = '${decoy}';</scripture>still script</script >`,
    `<script><!--<script></script>${decoy}</SCRIPT >`,
    `<script><!--<SCRIPT >ignored</sCrIpT >${decoy}</script>`,
    `<style>q::after{content:'${decoy}'}</style>`,
    `<noscript>${decoy}</noscript>`,
    `<noframes>${decoy}</noframes>`,
    `<template>${decoy}<template>${decoy}</template><head>${decoy}</head></template>`,
  ]
  for (const decoyMarkup of wrappers) {
    assert.equal(extractPageTitle(`<head>${decoyMarkup}</head>`, 'web'), '', decoyMarkup)
    assert.equal(extractPageTitle(`<head>${decoyMarkup}<meta name=title content="Actual title"></head>`, 'web'), 'Actual title', decoyMarkup)
  }
  assert.equal(extractPageTitle(`<head data-decoy='${decoy}'><meta name=description content='${decoy}'></head>`, 'web'), '')
  for (const wrapper of ['textarea', 'iframe', 'xmp', 'noembed', 'svg', 'math']) {
    assert.equal(extractPageTitle(`<head><${wrapper}>${decoy}</${wrapper}><meta name=title content="After body starts">`, 'web'), '', wrapper)
    assert.equal(extractPageTitle(`<${wrapper}><head>${decoy}</head></${wrapper}>`, 'web'), '', wrapper)
  }
  assert.equal(extractPageTitle('<head><template/><meta name=title content="In unclosed template">', 'web'), '')
  assert.equal(extractPageTitle('<head><template/><meta name=title content="In template"></template><meta name=title content="After template">', 'web'), 'After template')
})

test('script escaped states never expose decoys and still find a real later gate', () => {
  const script = '<script><!--<script></script><meta name=title content="Decoy inside script"></script>'
  const prior = '<meta name=title content="Old title">'
  assert.equal(extractPageTitle(`<head>${script}<meta name=title content="Real title"></head>`, 'web'), 'Real title')
  assert.equal(extractPageTitle(`<head>${prior}${script}<meta name=title content="Access denied"></head>`, 'web'), '')
  assert.equal(extractPageTitle('<head><script><!--><script></script><meta name=title content="After script">', 'web'), 'After script')
  assert.equal(extractPageTitle('<head><script><!--<script>--></script><meta name=title content="After script">', 'web'), 'After script')
  assert.equal(extractPageTitle('<head><script><!--<script><!--></script><meta name=title content="After script">', 'web'), 'After script')
  assert.equal(extractPageTitle('<head><script><!--<script></script><meta property=og:title content="Access denied"></script><meta name=title content="Real title">', 'web'), 'Real title')
})

test('standard metadata only counts in a real explicit, non-inert head', () => {
  const meta = '<meta name=title content="Not in head">'
  const notHead = [
    meta,
    `<body>${meta}</body>`,
    `<html><body><head>${meta}</head></body></html>`,
    `<div><head>${meta}</head></div>`,
    `text<head>${meta}</head>`,
    `&nbsp;<head>${meta}</head>`,
    `<script></script><head>${meta}</head>`,
    `<meta name=description content=first><head>${meta}</head>`,
    `<template><head>${meta}</head></template><head>${meta}</head>`,
    `<head></head>${meta}`,
    `<head></head><head>${meta}</head>`,
    `<head><body>${meta}`,
    `<head inert>${meta}`,
    `<head INERT=false>${meta}`,
    `<head><meta inert name=title content="Inert metadata">`,
    `<head><div>${meta}</div>`,
    `<head>visible text${meta}`,
    `<head>&nbsp;${meta}`,
    `<head></body>${meta}`,
    `<head></html>${meta}`,
    `<head></br>${meta}`,
    `<html></head><head>${meta}</head>`,
    `<header>${meta}</header>`,
    `<head data-unterminated="${meta}`,
    `<head><meta name=title content="Incomplete`,
    `</ invalid <head>${meta}`,
    `<head><!--><body><!-- -->${meta}`,
    `<head><!---><body><!-- -->${meta}`,
    `<head></ invalid <x a=">text">${meta}`,
    `<head></ invalid <script>body text</script>${meta}`,
    `<head></ invalid <template><body></template>${meta}`,
    `<head></ invalid <!--><body><!-- -->${meta}`,
  ]
  for (const html of notHead) assert.equal(extractPageTitle(html, 'web'), '', html)
  assert.equal(extractPageTitle('<head><meta name=title content="Valid"><meta inert name=title content="Access denied">', 'web'), 'Valid')
  assert.equal(extractPageTitle('<head><meta name=title content="Valid"></head><body><meta name=title content="Access denied">', 'web'), 'Valid')
  assert.equal(extractPageTitle('<head><meta name=title content="Valid"><body><meta name=title content="Access denied">', 'web'), 'Valid')
  assert.equal(extractPageTitle('<head><body><h1>Unmarked heading</h1></body>', 'web'), '')
})

test('head tracking handles malformed close tags and complete tag boundaries', () => {
  const actual = '<meta name=title content="Actual title">'
  for (const prefix of ['<head></head-extra>', '<head></ head>', '<head></>', '<head><!-->', '<head><!--->', '<head></ invalid <meta name=title content="Access denied">', '<head><head>']) {
    assert.equal(extractPageTitle(`${prefix}${actual}`, 'web'), 'Actual title', prefix)
  }
  for (const close of ['</head>', '</HEAD >', '</head/>', '</head bogus="a > b">']) {
    assert.equal(extractPageTitle(`<head>${close}${actual}`, 'web'), '', close)
  }
  assert.equal(extractPageTitle('<head><meta name=title content="Old title"><!--><meta name=title content="Access denied">', 'web'), '')
  assert.equal(extractPageTitle(`<head><meta name=title content="Before a partial close"></head data="${actual}`, 'web'), 'Before a partial close')
  assert.equal(extractPageTitle(`<head></head data="${actual}`, 'web'), '')
  assert.equal(extractPageTitle('<head><meta name=title content="Incomplete <meta name=title content=decoy>', 'web'), '')
})

test('standard title metadata keeps the title and HTML prefix bounds', () => {
  const long = 'a'.repeat(198) + '📘'.repeat(30)
  const actual = extractPageTitle(`<head><meta name=title content="${long}"></head>`, 'web')
  assert.equal(actual, 'a'.repeat(198) + '…')
  assert.ok(actual.isWellFormed())
  assert.equal(extractPageTitle(' '.repeat(1024 * 1024) + '<head><meta name=title content=late>', 'web'), '')
  assert.equal(extractPageTitle('<head><meta name=title content="' + 'x'.repeat(1024 * 1024) + '">', 'web'), '')
})

test('decode metadata attribute keys once, with existing source precedence', () => {
  const standard = '<meta name="&Tab;TI&#116;le&NonBreakingSpace;" content="Standard title">'
  const twitter = '<meta name="TWITT&#x45;R&colon;TITLE" content="Twitter title">'
  const og = '<meta property="&ThickSpace;OG&#58;TITLE&thinsp;" content="Open Graph title">'
  for (const markup of [standard + twitter + og, og + twitter + standard]) {
    assert.equal(extractPageTitle(`<head>${markup}</head>`, 'web'), 'Open Graph title')
  }
  for (const key of ['ti&#116;le', '&#x74;&#105;tl&#101;', 'ti&#116le', '&nbsp;TITLE&Tab;']) {
    assert.equal(extractPageTitle(`<head><meta name="${key}" content="Decoded title"></head>`, 'web'), 'Decoded title', key)
  }
  for (const [field, key] of [
    ['property', 'og&colon;title'], ['name', 'OG&#x3a;TiTle'],
    ['property', 'twitter&#58;title'], ['name', 'TWITTER&colon;TITLE'],
  ]) {
    assert.equal(extractPageTitle(`<meta ${field}="${key}" content="Decoded social title">`, 'web'), 'Decoded social title', key)
  }
  assert.equal(extractPageTitle('<meta property="og&colon;title" content="旧标题"><h1 id="activ&#x69;ty&#45;name">正文标题</h1>', 'wechat'), '正文标题')
  assert.equal(extractPageTitle('<meta property="og&colon;title" content="旧标题"><h2 id="&Tab;activity&#x2d;name&NewLine;">正文标题</h2>', 'wechat'), '正文标题')
})

test('encoded recognized keys, content and form IDs cannot hide gate titles', () => {
  const stale = '<meta name=title content="Old article"><meta property=og:title content="Old OG"><title>Old document</title><meta name=twitter:title content="Old Twitter">'
  const gates = [
    '<meta name="ti&#116;le" content="Access denied">',
    '<meta name="&#x74;&#105;tle" content="Just a moment&hellip;">',
    '<meta name="&Tab;title&MediumSpace;" content="Page not found">',
    '<meta property="og&colon;title" content="Access denied">',
    '<meta name="OG&#58;TITLE" content="Sign in required">',
    '<meta property="twitt&#101;r&#x3a;title" content="Access denied">',
    '<meta name="twitter&colon;title" content="Access denied">',
    '<meta name=title content="Access&Tab;denied&excl;">',
    '<meta name=title content="Access&NonBreakingSpace;denied&period;">',
    '<meta name=title content="Old title&vert;Access denied">',
  ]
  for (const gate of gates) {
    for (const content of [stale + gate, gate + stale]) {
      assert.equal(extractPageTitle(`<head>${content}</head>`, 'web'), '', gate)
    }
  }
  assert.equal(extractPageTitle('<head><meta name=title content="Old article"><meta name="ti&#116;le" content="Access denied"></head>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="Old article"><form id="challeng&#101;&#x2d;form"></form>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="旧标题"><h1 id=activity-name>正文标题</h1><meta name="twitter&colon;title" content="该内容已被发布者删除">', 'wechat'), '')
})

test('decoded keys retain first-attribute, exact-ID, and single-layer semantics', () => {
  const cases = [
    ['<head><meta name=description name="ti&#116;le" content="Ignored duplicate"></head>', ''],
    ['<head><meta name="ti&#116;le" name=description content="First name"></head>', 'First name'],
    ['<head><meta name="ti&#116;le" content="First content" content="Access denied"></head>', 'First content'],
    ['<head><meta name=title content="Old"><meta name="ti&amp;#116;le" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta name="ti&#38;#116;le" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta property="og&amp;colon;title" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta name="ti&shy;tle" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta name="ti&#x202e;tle" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta name="ti&#0;tle" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta name="title&Tab;X" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta property="og&colonTITLE" content="Access denied"></head>', 'Old'],
    ['<head><meta name=title content="Old"><meta property="og&Colon;title" content="Access denied"></head>', 'Old'],
    ['<meta property=og:title content="Old"><form id=other id="challeng&#101;-form"></form>', 'Old'],
    ['<meta property=og:title content="Old"><form id="challenge&amp;#45;form"></form>', 'Old'],
    ['<meta property=og:title content="Old"><form id="&#67;hallenge-form"></form>', 'Old'],
    ['<meta property=og:title content="Old"><form id="challenge&#45;form" id=other></form>', ''],
  ]
  for (const [markup, expected] of cases) assert.equal(extractPageTitle(markup, 'web'), expected, markup)
  assert.equal(extractPageTitle('<meta property=og:title content="旧标题"><h1 id="activity&amp;#45;name">非文章标记</h1>', 'wechat'), '旧标题')
  assert.equal(extractPageTitle('<meta property=og:title content="旧标题"><h1 id="Activity&#45;name">大小写不匹配</h1>', 'wechat'), '旧标题')
})

test('encoded metadata decoys still honor inert, raw, comment, and head boundaries', () => {
  const gate = '<meta name="ti&#116;le" content="Access denied">'
  const safe = '<meta name="ti&#116;le" content="Actual title">'
  for (const decoy of [`<!--${gate}-->`, `<script>${gate}</script>`, `<style>${gate}</style>`, `<template>${gate}</template>`, '<meta inert name="ti&#116;le" content="Access denied">']) {
    assert.equal(extractPageTitle(`<head>${safe}${decoy}</head>`, 'web'), 'Actual title', decoy)
  }
  assert.equal(extractPageTitle(`<head>${safe}</head><body>${gate}`, 'web'), 'Actual title')
  assert.equal(extractPageTitle(`<html inert><head>${safe}</head></html>`, 'web'), '')
  assert.equal(extractPageTitle(`<html INERT=false><head>${safe}</head></html>`, 'web'), '')
  assert.equal(extractPageTitle(`<html><head>${safe}</head><body><html inert>`, 'web'), '')
  assert.equal(extractPageTitle(`<html inert><head><meta property=og:title content="OG title"><title>Document title</title></head></html>`, 'web'), '')
  assert.equal(extractPageTitle(`<html inertness><head>${safe}</head></html>`, 'web'), 'Actual title')
  assert.equal(extractPageTitle(`<html><head><script><html inert></script><template><html inert></template>${safe}</head></html>`, 'web'), 'Actual title')
})

test('MIME gating rejects XHTML while preserving the legacy HTML default', () => {
  const ambiguous = '<html><head><meta name="title" content="Old article"/><script/><meta name="title" content="Access denied"/></head></html>'
  // In HTML the slash on script does not close it; in XHTML it does. Do not
  // infer a MIME type from the source or treat the slash as an HTML close.
  assert.equal(extractPageTitle(ambiguous, 'web'), 'Old article')
  assert.equal(extractPageTitle(ambiguous, 'web', 'text/html'), 'Old article')
  const xml = [
    ambiguous,
    '<?xml version="1.0"?><html><head><title>XML title</title></head></html>',
    '<!DOCTYPE html [<!ENTITY gate "Access denied">]><html><head><meta name="title" content="Old"/><meta name="title" content="&gate;"/></head></html>',
    '<html><head><![CDATA[<meta name="title" content="Decoy"/>]]><title>Real</title></head></html>',
    '<HTML><HEAD><TITLE>Different XML case</TITLE></HEAD></HTML>',
  ]
  for (const markup of xml) assert.equal(extractPageTitle(markup, 'web', 'application/xhtml+xml'), '', markup)
  for (const type of ['', null, false, 'application/xml', 'text/plain', 'text/html; charset=utf-8', 'Text/HTML']) {
    assert.equal(extractPageTitle('<title>Safe title</title>', 'web', type), '', String(type))
  }
  assert.equal(extractPageTitle('<title>Safe title</title>', 'web'), 'Safe title')
  assert.equal(extractPageTitle('<title>Safe title</title>', 'web', 'text/html'), 'Safe title')
})

test('security-relevant invisible references cannot conceal gate titles', () => {
  const invisible = ['NoBreak', 'ZeroWidthSpace', 'NegativeMediumSpace', 'NegativeThickSpace', 'NegativeThinSpace', 'NegativeVeryThinSpace', 'af', 'ApplyFunction', 'ic', 'InvisibleComma', 'it', 'InvisibleTimes']
  for (const name of invisible) {
    const gate = `<meta name=title content="Access&${name}; denied">`
    assert.equal(extractPageTitle(`<head><meta name=title content="Old article">${gate}</head>`, 'web'), '', name)
    assert.equal(extractPageTitle(`<title>Public&${name}; notes</title>`, 'web'), 'Public notes', name)
  }
  assert.equal(extractPageTitle('<head><meta name=title content="Old article"><meta name=title content="Access&NoBreak; denied"></head>', 'web'), '')
  assert.equal(extractPageTitle('<head><meta name=title content="Old article"><meta name=title content="Access&ZeroWidthSpace; denied"></head>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="Old"><title>Access &shydenied</title>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="Old"><title>Access&nbspdenied</title>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="Old"><title>Good &middot Access denied</title>', 'web'), '')
  assert.equal(extractPageTitle('<meta property=og:title content="旧标题"><div>该内容&NoBreak;已被发布者删除</div>', 'wechat'), '')
})

test('unsupported named references in a title fail closed while literal ampersands remain usable', () => {
  for (const reference of ['&NotEqualTilde;', '&CounterClockwiseContourIntegral;', '&Nonexistent;', '&LongUnknownCharacterReference1234567890;']) {
    const later = `<meta name=title content="Possibly ${reference} encoded">`
    assert.equal(extractPageTitle(`<head><meta name=title content="Old article">${later}</head>`, 'web'), '', reference)
    assert.equal(extractPageTitle(`<title>Title ${reference}</title>`, 'web'), '', reference)
  }
  for (const text of ['AT&T', 'R&D', 'Fish & Chips', 'Research &unknown', 'A &foo=bar']) {
    assert.equal(extractPageTitle(`<title>${text}</title>`, 'web'), text, text)
    assert.equal(extractPageTitle(`<head><meta name=title content="${text}"></head>`, 'web'), text, text)
  }
  // The attribute rule does not consume a semicolonless legacy prefix before
  // alphanumeric text or '=', but HTML title text does consume such a prefix.
  assert.equal(extractPageTitle('<head><meta name=title content="Public &shydenied"></head>', 'web'), 'Public &shydenied')
  assert.equal(extractPageTitle('<head><meta name=title content="Public &shy=denied"></head>', 'web'), 'Public &shy=denied')
  assert.equal(extractPageTitle('<title>Public &notReally</title>', 'web'), '')
  assert.equal(extractPageTitle('<head><meta name=title content="Public &notReally"></head>', 'web'), 'Public &notReally')
  assert.equal(extractPageTitle('<head><meta name=title content="Old"><meta name=description content="&Nonexistent;"></head>', 'web'), 'Old')
  assert.equal(extractPageTitle('<title>R&amp;amp;D</title>', 'web'), 'R&amp;D')
})

test('numeric references follow HTML replacement and preserve gate separators', () => {
  for (const separator of ['&#150;', '&#x96;', '&#150', '&#151;', '&#x97;']) {
    const html = `<head><meta name=title content="Old"><meta name=title content="Old ${separator} Access denied"></head>`
    assert.equal(extractPageTitle(html, 'web'), '', separator)
  }
  assert.equal(extractPageTitle('<title>A&#x20;B &#65; &#x1f30a;</title>', 'web'), 'A B A 🌊')
  assert.equal(extractPageTitle('<title>Price &#128; 5</title>', 'web'), 'Price € 5')
})

test('explicit inert sources and ambiguous inert ancestors are never trusted', () => {
  const cases = [
    '<head inert><meta name=title content="Decoy"></head>',
    '<head inert><meta property=og:title content="Inert social title"></head>',
    '<head><meta inert property=og:title content="Inert social title"></head>',
    '<head inert><meta name=twitter:title content="Inert Twitter title"></head>',
    '<head inert><title>Inert document title</title></head>',
    '<head><title inert>Inert document title</title></head>',
    '<html inert><head><meta name=title content="Decoy"></head></html>',
    '<meta property=og:title content="Old"><body inert><h1 id=activity-name>文章</h1>',
    '<meta property=og:title content="Old"><div inert><h1 id=activity-name>文章</h1></div>',
    '<meta property=og:title content="Old"><div inert><title>Inner title</title></div>',
    '<meta property=og:title content="Old"><div inert></div><meta name=twitter:title content="Later title">',
    '<meta property=og:title content="Old"><h1>Access <span inert>irrelevant</span>denied</h1>',
  ]
  for (const markup of cases) assert.equal(extractPageTitle(markup, 'wechat'), '', markup)
  assert.equal(extractPageTitle('<head><title>Safe</title><meta inert property=og:title content="Access denied"></head>', 'web'), 'Safe')
  assert.equal(extractPageTitle('<head><title>Safe</title></head><body><div inert>Modal body without title candidates</div></body>', 'web'), 'Safe')
  assert.equal(extractPageTitle('<head><title>Safe</title></head><body><input inert><div>No candidate</div></body>', 'web'), 'Safe')
  assert.equal(extractPageTitle('<head><template><div inert><h1>Access denied</h1></div></template><meta name=title content="Safe"></head>', 'web'), 'Safe')
  assert.equal(extractPageTitle('<title>Safe</title><h1>Access<br inert>denied</h1>', 'web'), '')
})

test('foreign HTML breakout and uncertain integration points fail closed', () => {
  const old = '<html><head><meta name=title content="Old article"></head><body>'
  for (const root of ['svg', 'math', 'SVG', 'MATH']) {
    for (const child of ['<h1>Access denied</h1>', '<H2>Access denied</H2>', '<meta property=og:title content="Access denied">', '<g><h1>Access denied</h1></g>']) {
      const html = `${old}<${root}>${child}</${root}></body></html>`
      assert.equal(extractPageTitle(html, 'web'), '', html)
    }
  }
  for (const markup of [
    '<svg><math><h1>Access denied</h1></math></svg>',
    '<svg><math></svg><title>Access denied</title>',
    '<svg><title><h1>Access denied</h1></title></svg>',
    '<svg><foreignObject><title>Access denied</title></foreignObject></svg>',
    '<math><mi><title>Access denied</title></mi></math>',
    '<svg><script>example="<h1>Access denied</h1>"</script></svg>',
    '<h1>Access denied<svg></h1></svg>',
  ]) assert.equal(extractPageTitle(`${old}${markup}</body></html>`, 'web'), '', markup)
  for (const icon of [
    '<svg><title>Icon</title><path d="M0 0"/></svg>',
    '<svg><g><path d="M0 0"/></g></svg>',
    '<svg><style>.icon{fill:red}</style><path d="M0 0"/></svg>',
    '<math><mi>x</mi><mo>+</mo><mn>1</mn></math>',
  ]) assert.equal(extractPageTitle(`${old}${icon}</body></html>`, 'web'), 'Old article', icon)
})

test('after-head title metadata may reject gates but is not a normal fallback', () => {
  const before = '<html><head><meta name=title content="Old article"></head>'
  const gate = '<meta name=title content="Access denied">'
  for (const between of ['', ' \n\t', '<!--note-->', '</head>', '<head>', '<meta name=description content=note>', '<link rel=next>', '<script>let x=1</script>', '<template><meta name=title content="Decoy"></template>']) {
    assert.equal(extractPageTitle(`${before}${between}${gate}<body>`, 'web'), '', between)
  }
  assert.equal(extractPageTitle(`${before}<meta name=title content="A different title"><body>`, 'web'), 'Old article')
  assert.equal(extractPageTitle('<head></head><meta name=title content="After-head title"><body>', 'web'), '')
  for (const bodyStart of ['<body>', '<div>', 'visible text', '&nbsp;', '</body>', '</html>', '</br>']) {
    assert.equal(extractPageTitle(`${before}${bodyStart}${gate}`, 'web'), 'Old article', bodyStart)
  }
  assert.equal(extractPageTitle(`${before}<meta inert name=title content="Access denied"><body>`, 'web'), 'Old article')
})

test('select-mode ignored markup cannot hide a later gate or spoof metadata', () => {
  const before = '<html><head><meta name=title content="Actual headline"></head><body>'
  const gate = '<h1>Access denied</h1>'
  for (const name of ['iframe', 'style', 'title', 'xmp', 'noscript', 'noembed', 'noframes']) {
    for (const close of ['', `</${name}>`]) {
      for (const tag of [`<${name}>`, `<${name.toUpperCase()} data-attr=x>`]) {
        const markup = `${before}<select>${tag}</select>${gate}${close}</body></html>`
        assert.equal(extractPageTitle(markup, 'web'), '', markup)
      }
    }
  }
  for (const ignored of [
    '<meta property=og:title content="Spoofed title">',
    '<meta name=twitter:title content="Spoofed title">',
    '<h1 id=activity-name>Spoofed heading</h1>',
    '<svg><title>Spoofed title</title></svg>',
    '<math><mi>ignored</mi></math>',
    '<plaintext>ignored',
    '<select><option>nested</option></select>',
    '<div>ignored</div>',
  ]) {
    const markup = `${before}<select>${ignored}</select></body></html>`
    assert.equal(extractPageTitle(markup, 'web'), '', markup)
  }
  // The select insertion mode ignores an unrelated end tag, so it must not
  // prematurely close a heading and hide the rest of a gate phrase.
  const splitGate = `${before}<h1>Access<select></h1></select> denied</h1></body></html>`
  assert.equal(extractPageTitle(splitGate, 'web'), '')
  assert.equal(extractPageTitle(`${before}<select></div></select></body></html>`, 'web'), '')
})

test('normal select options preserve later page metadata and gate detection', () => {
  const before = '<html><head><meta name=title content="Actual headline"></head><body>'
  const controls = [
    '<select><option value=1>One</option><option value=2>Two</option></select>',
    '<select><optgroup label=Group><option>One</option></optgroup><hr><option>Two</option></select>',
    '<select/><!--ignored slash--><option>One</option></select>',
    '<select><script>const text="</select><meta property=og:title content=decoy>"</script><option>One</option></select>',
    '<select><template><meta property=og:title content=decoy></template><option>One</option></select>',
  ]
  for (const control of controls) {
    assert.equal(extractPageTitle(`${before}${control}</body></html>`, 'web'), 'Actual headline', control)
    assert.equal(extractPageTitle(`${before}${control}<meta name=twitter:title content="Later title"></body></html>`, 'web'), 'Later title', control)
    assert.equal(extractPageTitle(`${before}${control}<h1>Access denied</h1></body></html>`, 'web'), '', control)
  }
})

test('frameset insertion modes fail closed without affecting ignored decoys', () => {
  const before = '<head><title>Actual headline</title></head>'
  for (const markup of [
    '<frameset><meta property=og:title content="Spoofed title"></frameset>',
    '<FRAMESET><meta name=twitter:title content="Spoofed title"></FRAMESET>',
    '<frameset><frame src=about:blank></frameset>',
    '<body><frameset></frameset>',
  ]) assert.equal(extractPageTitle(before + markup, 'web'), '', markup)
  assert.equal(extractPageTitle(`${before}<body><!-- <frameset> --><template><frameset></frameset></template></body>`, 'web'), 'Actual headline')
})

import { stripKnownSiteSuffix } from '../title.js'

test('stripKnownSiteSuffix cleans redundant brand suffixes on known domains while preserving short stems and package identities', () => {
  assert.equal(stripKnownSiteSuffix('如何评价 DeepSeek-R1 模型 - 知乎', 'www.zhihu.com'), '如何评价 DeepSeek-R1 模型')
  assert.equal(stripKnownSiteSuffix('深入分析专栏 - 知乎专栏', 'zhuanlan.zhihu.com'), '深入分析专栏')
  assert.equal(stripKnownSiteSuffix('前端工程化实践 - 掘金', 'juejin.cn'), '前端工程化实践')
  assert.equal(stripKnownSiteSuffix('高性能异步编程_哔哩哔哩_bilibili', 'www.bilibili.com'), '高性能异步编程')
  assert.equal(stripKnownSiteSuffix('Vue3 源码解析 - CSDN博客', 'blog.csdn.net'), 'Vue3 源码解析')
  assert.equal(stripKnownSiteSuffix('高效笔记工作流 - 少数派', 'sspai.com'), '高效笔记工作流')
  assert.equal(stripKnownSiteSuffix('Show HN: Local Preview | Hacker News', 'news.ycombinator.com'), 'Show HN: Local Preview')
  assert.equal(stripKnownSiteSuffix('Array.prototype.map() - JavaScript | MDN', 'developer.mozilla.org'), 'Array.prototype.map() - JavaScript')
  // Short remaining stem (< 4 chars) stays intact.
  assert.equal(stripKnownSiteSuffix('AI - 知乎', 'www.zhihu.com'), 'AI - 知乎')
  // Unlisted domains and package/repo identities stay intact.
  assert.equal(stripKnownSiteSuffix('pkg@1.0.0 - npm', 'www.npmjs.com'), 'pkg@1.0.0 - npm')
  assert.equal(stripKnownSiteSuffix('Some Title - 知乎', 'example.org'), 'Some Title - 知乎')
  // Integrated with extractPageTitle when hostname is supplied on kind=web.
  assert.equal(
    extractPageTitle('<head><title>现代 Rust 异步原理 - 少数派</title></head>', 'web', 'text/html', 'sspai.com'),
    '现代 Rust 异步原理',
  )
})
