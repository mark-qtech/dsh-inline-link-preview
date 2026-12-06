import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLink } from '../link-policy.js'
import {
  compactUrlLabel,
  createLazyPreviewQueue,
  createLinkUserText,
  createTitleStore,
  detectPlatform,
  tryRequire,
} from '../user-text.js'

function collectNodes(root) {
  const out = []
  function walk(el) {
    if (!el || typeof el !== 'object') return
    out.push(el)
    if (typeof el.type === 'function') walk(el.type(el.props))
    if (Array.isArray(el.children)) el.children.forEach(walk)
    if (el.props?.anchor) walk(el.props.anchor)
    if (el.props?.content) walk(el.props.content)
  }
  walk(root)
  return out
}

test('tryRequire resolves first matching optional dependency and degrades gracefully on errors', () => {
  assert.equal(tryRequire(null, 'x'), null)
  assert.equal(tryRequire(id => { throw Error(id) }, 'a', 'b'), null)
  assert.equal(tryRequire(id => id === 'b' ? { HoverCard: 'ok' } : null, 'a', 'b')?.HoverCard, 'ok')
})

test('detectPlatform and compactUrlLabel identify major platforms cleanly', () => {
  assert.equal(detectPlatform('docx', 'https://team.feishu.cn/docx/Example001'), 'feishu')
  assert.equal(detectPlatform('github', 'https://github.com/octocat/repo'), 'github')
  assert.equal(detectPlatform('wechat', 'https://mp.weixin.qq.com/s/abc'), 'wechat')
  assert.equal(detectPlatform('web', 'https://b23.tv/abc123'), 'bilibili')
  assert.equal(detectPlatform('web', 'https://youtu.be/dQw4w9WgXcQ'), 'youtube')
  assert.equal(detectPlatform('web', 'https://www.npmjs.com/package/react'), 'npm')
  assert.equal(detectPlatform('web', 'https://pypi.org/project/httpx/0.27.0/'), 'pypi')
  assert.equal(detectPlatform('web', 'https://crates.io/crates/serde'), 'crates')
  assert.equal(detectPlatform('web', 'https://rubygems.org/gems/rails'), 'rubygems')
  assert.equal(detectPlatform('web', 'https://arxiv.org/pdf/2401.00001'), 'arxiv')
  assert.equal(detectPlatform('web', 'https://zh.wikipedia.org/wiki/DeepSeek'), 'wikipedia')
  assert.equal(detectPlatform('web', 'https://huggingface.co/deepseek-ai/DeepSeek-V3'), 'huggingface')
  assert.equal(detectPlatform('web', 'https://www.modelscope.cn/models/deepseek-ai/DeepSeek-R1'), 'modelscope')
  assert.equal(detectPlatform('web', 'https://openreview.net/forum?id=abc123'), 'openreview')
  assert.equal(detectPlatform('web', 'https://stackoverflow.com/questions/12345'), 'stackexchange')
  assert.equal(detectPlatform('web', 'https://www.reddit.com/r/LocalLLaMA/comments/abc123'), 'reddit')
  assert.equal(detectPlatform('web', 'https://open.spotify.com/track/1234567890123456789012'), 'spotify')
  assert.equal(detectPlatform('web', 'https://example.org/some/article'), 'web')
  assert.equal(compactUrlLabel('https://example.org/a/b/'), 'example.org/a/b')
  assert.ok(compactUrlLabel('https://example.org/' + 'a'.repeat(80)).endsWith('…'))
})

test('LinkUserTextNode renders HoverCard when available, degrades without primitives, and respects click/copy rules', () => {
  const opened = []
  const prevWindow = globalThis.window
  globalThis.window = { open: (...args) => opened.push(args) }
  try {
    const titleStore = createTitleStore()
    titleStore.set('https://example.com/a', 'Example Article', 'web')

    const makeMockReact = () => ({
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useRef: init => ({ current: init }),
      useSyncExternalStore: (_sub, snap) => snap(),
      useEffect: fn => fn(),
    })

    // Case 1: with DSH HoverCard primitive available
    const MockHoverCard = props => ({ type: 'HoverCard', props })
    const userTextWithCard = createLinkUserText(name => {
      if (name === 'react') return makeMockReact()
      if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { HoverCard: MockHoverCard }
      throw Error('missing ' + name)
    }, parseLink)

    const NodeWithCard = userTextWithCard.createLinkUserTextNode({
      titleStore,
      getHistoryPreviewEnabled: () => false,
      getLabels: () => ({ copyUrl: 'Copy URL', copied: 'Copied', openLink: 'Open link' }),
    })

    const el = NodeWithCard({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 21,
        data: { ref: 'https://example.com/a#sec', lookup: 'https://example.com/a', kind: 'web', platform: 'web' },
      },
      raw: 'https://example.com/a#sec',
      interactive: true,
    })

    assert.equal(el.type, MockHoverCard)
    assert.equal(el.props.inline, true)
    assert.equal(el.props.fitContent, true)
    assert.equal(el.props.grouped, true)
    assert.equal(el.props.openDelayMs, 300)
    assert.equal(el.props.copyText, 'https://example.com/a#sec')
    assert.equal(el.props.copyLabel, 'Copy URL')
    assert.equal(el.props.copiedLabel, 'Copied')

    const button = el.props.anchor
    assert.equal(button.type, 'button')
    assert.ok(collectNodes(button).some(n => n.type === 'svg' && n.props['data-platform-icon'] === 'web'))
    assert.ok(button.children.includes('Example Article'))
    // Double-click or non-collapsed text selection must not navigate.
    button.props.onClick({ detail: 2, currentTarget: {} })
    button.props.onClick({ detail: 1, currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: false }) } } })
    assert.equal(opened.length, 0)
    button.props.onClick({ detail: 1, currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: true }) } } })
    assert.deepEqual(opened, [['https://example.com/a#sec', '_blank', 'noopener,noreferrer']])

    // Uncached link renders compact URL fallback with 0 fetches when historyPreview is disabled.
    const uncachedEl = NodeWithCard({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 27,
        data: { ref: 'https://github.com/octocat/repo', lookup: 'https://github.com/octocat/repo', kind: 'github', platform: 'github' },
      },
      raw: 'https://github.com/octocat/repo',
      interactive: false,
    })
    assert.equal(uncachedEl.props.anchor.type, 'span')
    assert.ok(uncachedEl.props.anchor.children.includes('github.com/octocat/repo'))

    // Case 2: without HoverCard primitives -> plain native-title span/button fallback
    const userTextNoCard = createLinkUserText(name => {
      if (name === 'react') return makeMockReact()
      throw Error('not available')
    }, parseLink)
    const NodeFallback = userTextNoCard.createLinkUserTextNode({ titleStore, getHistoryPreviewEnabled: () => false })
    const plain = NodeFallback({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 21,
        data: { ref: 'https://example.com/a', lookup: 'https://example.com/a', kind: 'web', platform: 'web' },
      },
      raw: 'https://example.com/a',
      interactive: false,
    })
    assert.equal(plain.type, 'span')
    assert.match(plain.props.title, /Example Article/)
    assert.match(plain.props.title, /https:\/\/example\.com\/a/)
  } finally {
    globalThis.window = prevWindow
  }
})

test('createLazyPreviewQueue enforces max concurrency <= 3, deduplicates URLs, and updates titleStore', async () => {
  const titleStore = createTitleStore()
  const activeGate = []
  let active = 0
  let maxObserved = 0
  const calls = []

  const queue = createLazyPreviewQueue({
    titleStore,
    parseLink,
    concurrency: 3,
    async readTitle(url) {
      calls.push(url)
      active++
      maxObserved = Math.max(maxObserved, active)
      const p = Promise.withResolvers()
      activeGate.push({ url, resolve: p.resolve })
      const res = await p.promise
      active--
      if (res) titleStore.set(url, res, 'web')
      return res
    },
  })

  for (let i = 0; i < 6; i++) {
    queue.enqueue(`https://example.com/item/${i}`)
  }
  queue.enqueue('https://example.com/item/0') // deduplicated while in flight
  queue.enqueue('http://127.0.0.1/private') // blocked by parseLink

  await new Promise(setImmediate)
  assert.equal(maxObserved, 3)
  assert.equal(activeGate.length, 3)

  while (activeGate.length) {
    const next = activeGate.shift()
    next.resolve(`Title ${next.url.split('/').at(-1)}`)
    await new Promise(setImmediate)
  }

  assert.equal(maxObserved, 3)
  assert.equal(calls.length, 6)
  assert.equal(titleStore.get('https://example.com/item/5'), 'Title 5')
  // Subsequent enqueue on cached URL is a no-op.
  assert.equal(queue.enqueue('https://example.com/item/5'), false)
  queue.dispose()
})
