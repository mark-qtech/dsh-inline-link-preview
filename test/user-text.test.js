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

test('LinkUserTextNode renders native interactive anchor with dotted hover underline, URL context menu, and non-interactive span', () => {
  const opened = []
  const openedExt = []
  const capturedMenus = []
  const prevWindow = globalThis.window
  globalThis.window = { open: (...args) => opened.push(args) }
  try {
    const titleStore = createTitleStore()
    titleStore.set('https://example.com/a', 'Example Article', 'web')

    let hoverState = false
    const makeStatefulReact = () => ({
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useRef: init => ({ current: init }),
      useState: init => {
        if (typeof init === 'boolean' && hoverState === undefined) hoverState = init
        return [hoverState, next => { hoverState = next }]
      },
      useSyncExternalStore: (_sub, snap) => snap(),
      useEffect: fn => fn(),
    })

    const mockUseContextMenu = () => ({
      getTriggerProps(targetFn) {
        return {
          tabIndex: 0,
          onContextMenu(ev) {
            ev.preventDefault?.()
            ev.stopPropagation?.()
            capturedMenus.push(typeof targetFn === 'function' ? targetFn() : targetFn)
          },
          onKeyDown() {},
        }
      },
    })

    const userText = createLinkUserText(name => {
      if (name === 'react') return makeStatefulReact()
      throw Error('missing ' + name)
    }, parseLink)

    const NodeWithExternalHandler = userText.createLinkUserTextNode({
      titleStore,
      getHistoryPreviewEnabled: () => false,
      openExternalUrl: url => openedExt.push(url),
    })

    const renderInteractive = () => NodeWithExternalHandler({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 21,
        data: { ref: 'https://example.com/a#sec', lookup: 'https://example.com/a', kind: 'web', platform: 'web' },
      },
      raw: 'https://example.com/a#sec',
      interactive: true,
      sessionId: 's1',
      useContextMenu: mockUseContextMenu,
    })

    const el = renderInteractive()
    assert.equal(el.type, 'a')
    assert.equal(el.props.href, 'https://example.com/a#sec')
    assert.equal(el.props.target, '_blank')
    assert.equal(el.props.rel, 'noopener noreferrer')
    assert.match(el.props.title, /Example Article/)
    assert.match(el.props.title, /https:\/\/example\.com\/a#sec/)
    assert.equal(el.props.tabIndex, 0)
    assert.equal(el.props.style.textDecoration, 'none')
    assert.ok(collectNodes(el).some(n => n.type === 'svg' && n.props['data-platform-icon'] === 'web'))
    assert.ok(el.children.includes('Example Article'))

    // Hover & focus toggle dotted underline cleanly.
    el.props.onPointerEnter({})
    assert.equal(renderInteractive().props.style.textDecoration, 'underline dotted currentColor')
    renderInteractive().props.onPointerLeave({})
    assert.equal(renderInteractive().props.style.textDecoration, 'none')
    renderInteractive().props.onFocus({})
    assert.equal(renderInteractive().props.style.textDecoration, 'underline dotted currentColor')
    renderInteractive().props.onBlur({})
    assert.equal(renderInteractive().props.style.textDecoration, 'none')

    // Context menu resolves DSH native 'url' target for the current session.
    el.props.onContextMenu({ currentTarget: { focus() {} } })
    assert.deepEqual(capturedMenus, [{ kind: 'url', value: { sessionId: 's1', url: 'https://example.com/a#sec' } }])

    // Non-primary button, modifier clicks, double-click, or non-collapsed selection must not hijack click.
    let prevented = 0
    el.props.onClick({ button: 1, detail: 1, currentTarget: {}, preventDefault() { prevented++ } })
    el.props.onClick({ button: 0, metaKey: true, detail: 1, currentTarget: {}, preventDefault() { prevented++ } })
    el.props.onClick({ button: 0, ctrlKey: true, detail: 1, currentTarget: {}, preventDefault() { prevented++ } })
    el.props.onClick({ button: 0, detail: 2, currentTarget: {}, preventDefault() { prevented++ } })
    el.props.onClick({ button: 0, detail: 1, currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: false }) } }, preventDefault() { prevented++ } })
    assert.equal(openedExt.length, 0)
    assert.equal(opened.length, 0)

    el.props.onClick({ button: 0, detail: 1, currentTarget: { ownerDocument: { getSelection: () => ({ isCollapsed: true }) } }, preventDefault() { prevented++ } })
    assert.deepEqual(openedExt, ['https://example.com/a#sec'])

    // Uncached link with interactive: false renders non-interactive span.
    const uncachedEl = NodeWithExternalHandler({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 27,
        data: { ref: 'https://github.com/octocat/repo', lookup: 'https://github.com/octocat/repo', kind: 'github', platform: 'github' },
      },
      raw: 'https://github.com/octocat/repo',
      interactive: false,
    })
    assert.equal(uncachedEl.type, 'span')
    assert.ok(uncachedEl.children.includes('github.com/octocat/repo'))

    // Without useState/useContextMenu or openExternalUrl -> interactive falls back to window.open.
    const minimalReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useRef: init => ({ current: init }),
      useSyncExternalStore: (_sub, snap) => snap(),
      useEffect: fn => fn(),
    }
    const userTextMinimal = createLinkUserText(name => {
      if (name === 'react') return minimalReact
      throw Error('not available')
    }, parseLink)
    const NodeMinimal = userTextMinimal.createLinkUserTextNode({ titleStore, getHistoryPreviewEnabled: () => false })
    const anchorFallback = NodeMinimal({
      node: {
        id: 'feishu-link-preview',
        start: 0,
        end: 21,
        data: { ref: 'https://example.com/a', lookup: 'https://example.com/a', kind: 'web', platform: 'web' },
      },
      raw: 'https://example.com/a',
      interactive: true,
    })
    assert.equal(anchorFallback.type, 'a')
    anchorFallback.props.onClick({ button: 0, detail: 1, currentTarget: {}, preventDefault() {} })
    assert.deepEqual(opened, [['https://example.com/a', '_blank', 'noopener,noreferrer']])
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

test('createTitleStore.setMany writes batch entries and notifies subscribers once', () => {
  const titleStore = createTitleStore()
  let notifyCount = 0
  const unsub = titleStore.subscribe(() => { notifyCount++ })
  titleStore.setMany([
    { key: 'https://example.com/1', title: 'One', kind: 'web' },
    { key: 'https://example.com/2', title: 'Two', kind: 'github' },
    { key: '', title: 'Ignored', kind: 'web' },
    { key: 'https://example.com/3', title: '', kind: 'web' },
  ])
  assert.equal(notifyCount, 1)
  assert.equal(titleStore.get('https://example.com/1'), 'One')
  assert.equal(titleStore.get('https://example.com/2'), 'Two')
  assert.equal(titleStore.get('https://example.com/3'), '')
  titleStore.setMany([])
  assert.equal(notifyCount, 1)
  unsub()
})

