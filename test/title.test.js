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
]
for (const [page, kind, html] of unavailable) test(page, () => assert.equal(extractPageTitle(html, kind), ''))

test('ignore decoys without losing later genuine metadata in a minified document', () => {
  const decoy = '<meta property=og:title content=decoy>'
  const html = `<!--${decoy}--><STYLE>q::after{content:'${decoy}'}</STYLE><script>let example = '${decoy}'</SCRIPT ><div data-sample='${decoy}'></div><title>Actual title</title>`
  assert.equal(extractPageTitle(html, 'web'), 'Actual title')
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
