import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Load the actual Client entry, but never render an editor, touch the clipboard or send a message.
let plugin, source
const loader = { load(module) { plugin = module.factory(() => ({})) } }
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: loader }, URL, AbortController, AbortSignal,
})
plugin.apply({
  get: name => name === 'inputTriggers' ? { registerSource(value) { source = value } } : {},
  effect: fn => fn(), inject() {}, locale: { register() {}, bind: () => key => key }, slots: { inject() {} },
})
const token = 'ExampleToken00001'
const doc = `https://team.feishu.cn/docx/${token}`
const wiki = `https://team.feishu.cn/wiki/${token}`
const signal = () => new AbortController().signal

// A test double for the published InputActions contract. Offsets are UTF-16 units in the
// detect projection, in which each earlier chip/quote occupies exactly one unit, not its URL.
function actionsFor(text, start, end = start) {
  const s = { text, start, end, draftRev: 1, current: true, requests: [], notices: 0, chips: [] }
  const api = {
    current: () => s.current,
    actions: {
      captureInsertion: () => ({ start: s.start, end: s.end, draftRev: s.draftRev }),
      insertText(value, at) {
        if (at.draftRev !== s.draftRev) return false
        s.text = s.text.slice(0, at.start) + value + s.text.slice(at.end)
        s.start = s.end = at.start + value.length
        s.draftRev++
        return true
      },
    },
    async readTitle(lookup) { s.requests.push(lookup); return '文档标题' },
    unavailable() { s.notices++ },
    session: {
      bail(scope, eventName, { span, reference }) {
        assert.equal(scope, this, 'explicit Cordis origin required to avoid affecting another retained session')
        assert.equal(eventName, 'slash/input-insert-reference')
        if (span.draftRev !== s.draftRev) return false
        assert.equal(s.text.slice(span.start, span.end), reference.clipboardText)
        s.chips.push({ span, reference })
        const next = s.text.slice(span.end), inserted = next[0] === ' ' ? '\ufffc' : '\ufffc '
        s.text = s.text.slice(0, span.start) + inserted + next
        s.start = s.end = span.start + inserted.length
        s.draftRev++
        return true
      },
    },
  }
  return { s, api }
}

for (const kind of ['docx', 'wiki']) {
  for (const host of ['feishu.cn', 'tenant.larksuite.com', 'a.b.larkoffice.com']) {
    test(`one ${kind} link on ${host}: render only the title, keep original path for copy/serialize`, async () => {
      const clean = `https://${host}/${kind}/${token}`
      const url = `${clean}?from=copy&disposable_login_token=not-a-credential#section`
      const { api, s } = actionsFor('', 0)
      const pending = plugin.pasteLink(url, api, signal())
      // Even sending before +inspect finishes must not send a disposable login token.
      assert.equal(s.text, `${clean}?from=copy#section`)
      assert.equal(await pending, true)
      assert.deepEqual(s.requests, [clean])
      assert.equal(s.chips.length, 1)
      const { reference } = s.chips[0]
      assert.equal(reference.source, source.name)
      assert.equal(reference.appearance, 'file')
      assert.equal(reference.label, '文档标题')
      assert.equal(reference.clipboardText, `${clean}?from=copy#section`)
      assert.equal(source.codec.clipboardText(reference.ref), reference.clipboardText)
      assert.equal(await source.codec.serialize(reference.ref, signal()), reference.clipboardText)
    })
  }
}

for (const [kind, ref, expectedLookup] of [
  ['github', 'https://github.com/octocat/Hello-World/issues/1#issuecomment-1', 'https://github.com/octocat/Hello-World/issues/1'],
  ['wechat', 'https://mp.weixin.qq.com/s/ArticleSlug#rd', 'https://mp.weixin.qq.com/s/ArticleSlug'],
  ['web', 'https://example.org/articles?q=word#section', 'https://example.org/articles?q=word'],
  ['web', 'http://www.example.com/', 'http://www.example.com/'],
  ['web', `https://feishu.cn.example.com/wiki/${token}`, `https://feishu.cn.example.com/wiki/${token}`],
]) {
  test(`${kind}: native icon + title in the pasted range, copy/send the original link`, async () => {
    const { api, s } = actionsFor('参考  谢谢', 3)
    assert.equal(plugin.parseLink(ref).kind, kind)
    const result = plugin.pasteLink(ref, api, signal())
    assert.equal(s.text, `参考 ${ref} 谢谢`)
    assert.equal(await result, true)
    assert.deepEqual(s.requests, [expectedLookup])
    assert.equal(s.text, '参考 \ufffc 谢谢')
    const { reference } = s.chips[0]
    assert.equal(reference.appearance, 'file')
    assert.equal(reference.label, '文档标题')
    assert.equal(source.codec.clipboardText(reference.ref), ref)
    assert.equal(await source.codec.serialize(reference.ref, signal()), ref)
  })
}

test('WeChat long article: signed/tracking parameters never go into the metadata request; retain article identity', () => {
  const base = 'https://mp.weixin.qq.com/s?__biz=abc%3D&mid=10&idx=1&sn=test'
  const url = base + '&scene=1&pass_ticket=fixture&exportkey=fixture#wechat_redirect'
  const result = plugin.parseLink(url)
  assert.equal(result.kind, 'wechat')
  assert.equal(result.lookup, base)
  assert.equal(result.ref, base + '&scene=1#wechat_redirect')
})

test('private, sensitive, non-article and non-web addresses use normal paste without lookup', () => {
  for (const url of ['http://127.0.0.1/a', 'https://team.local/a', 'https://localhost/', 'https://host/',
    'http://[::1]/', 'ftp://example.org/file', 'https://example.org:8080/', 'https://u:p@example.org/',
    'https://example.org/page?access_token=test', 'https://example.org/page?X-Amz-Signature=test',
    'https://example.org/page#access_token=test', 'https://example.org/oauth/authorize',
    'https://mp.weixin.qq.com/cgi-bin/login', 'https://mp.weixin.qq.com/s?scene=1']) {
    const { api, s } = actionsFor('原文', 0)
    assert.equal(plugin.pasteLink(url, api, signal()), null, url)
    assert.equal(s.text, '原文'); assert.equal(s.requests.length, 0)
  }
})

test('public failure/challenge preserves a working copyable URL and uses public-page feedback', async () => {
  const { api, s } = actionsFor('看 ', 2)
  const url = 'https://mp.weixin.qq.com/s/ArticleSlug#rd'
  let notice
  api.readTitle = async () => ''
  api.unavailable = kind => { notice = kind }
  assert.equal(await plugin.pasteLink(url, api, signal()), false)
  assert.equal(notice, 'wechat'); assert.equal(s.chips.length, 0); assert.equal(s.text, `看 ${url}`)
})

test('replace the selection in a sentence after an earlier chip and an identical literal link', async () => {
  const prefix = '看📄 \ufffc ' + wiki + '\n这里 ', suffix = ' 再写摘要'
  const { api, s } = actionsFor(prefix + '占位' + suffix, prefix.length, prefix.length + 2)
  assert.equal(await plugin.pasteLink(wiki, api, signal()), true)
  assert.equal(s.chips[0].span.start, prefix.length)
  assert.equal(s.text, prefix + '\ufffc' + suffix)
})

test('normal text and nonmatching URLs are not intercepted', () => {
  const { s, api } = actionsFor('原文', 0)
  for (const text of ['纯文本说明', '第一行\n第二行',
    'http://127.0.0.1/a\nhttps://example.com/login', 'file:///tmp/index.html',
    `http://team.feishu.cn/docx/${token}`, `http://feishu.cn/docx/${token}`,
    `https://team.feishu.cn/messenger/${token}`, 'https://team.feishu.cn/drive/home',
    'https://applink.feishu.cn/client/todo/task',
    `https://team.feishu.cn/minutes/-badtoken123`, `https://team.feishu.cn/minutes/${token}/extra`,
    `https://localhost/wiki/${token}`, doc.replace('team.feishu.cn', 'u@team.feishu.cn'),
    doc.replace('team.feishu.cn', 'team.feishu.cn:3000'), `${wiki}/extra`]) {
    assert.equal(plugin.pasteLink(text, api, signal()), null, text)
  }
  assert.equal(s.text, '原文')
  assert.equal(s.requests.length, 0)
})

test('lookup drops all parameters, reference drops repeated/case-insensitive credential keys only', () => {
  const info = plugin.parseLink(` ${wiki}/?Access_TOKEN=first&from=search&access_token=second&disposable_login_token=third&disposable_login_token=fourth#block `)
  assert.equal(info.lookup, wiki)
  assert.equal(info.ref, `${wiki}/?from=search#block`)
})

test('strip known credential fields in fragments without altering normal paragraph anchors', async () => {
  for (const [hash, keep] of [
    ['#access_token=sample', ''], ['#?%61ccess_token=sample&from=copy', '#?from=copy'],
    ['#block42?disposable_login_token=one&refresh_token=two', '#block42'],
    ['#block42&ID_TOKEN=sample', '#block42'], ['#scroll=%e4%b8%ad&access_token=sample', '#scroll=%e4%b8%ad'],
    ['#paragraph%2F42', '#paragraph%2F42'],
  ]) {
    const { api, s } = actionsFor('', 0)
    const pending = plugin.pasteLink(wiki + hash, api, signal())
    assert.equal(s.text, wiki + keep)
    assert.equal(await pending, true)
    assert.deepEqual(s.requests, [wiki])
    assert.equal(await source.codec.serialize(s.chips[0].reference.ref, signal()), wiki + keep)
  }
})

test('two retained sessions: only the explicitly addressed session consumes the reference', async () => {
  const a = actionsFor(wiki, wiki.length), b = actionsFor('', 0)
  a.s.draftRev = b.s.draftRev + 1 // same revision and replaceable URL after B pastes
  const handlers = new Map([a, b].map(({ api }) => [api.session, api.session.bail.bind(api.session)]))
  for (const context of handlers.keys()) context.bail = (origin, event, data) => {
    if (typeof origin === 'string') return handlers.get(a.api.session)(a.api.session, origin, event)
    return handlers.get(origin)(origin, event, data)
  }
  assert.equal(await plugin.pasteLink(wiki, b.api, signal()), true)
  assert.equal(a.s.text, wiki)
  assert.equal(a.s.chips.length, 0)
  assert.equal(b.s.chips.length, 1)
})

test('no-op navigation, copy and modifiers do not cancel; submit, edit, IME and blur do', () => {
  const card = new EventTarget(), view = new EventTarget()
  let count = 0
  const off = plugin.watchInterruptions(card, view, () => { count++ })
  const key = (name, metaKey = false) => card.dispatchEvent(Object.assign(new Event('keydown'), { key: name, metaKey }))
  key('Shift'); key('Meta'); key('ArrowRight'); key('c', true); assert.equal(count, 0)
  key('Enter'); card.dispatchEvent(new Event('beforeinput')); card.dispatchEvent(new Event('compositionstart')); view.dispatchEvent(new Event('blur'))
  assert.equal(count, 4)
  off(); key('Escape'); view.dispatchEvent(new Event('blur'))
  assert.equal(count, 4)
})

test('padded clipboard: preserve plain whitespace around a normalized link, including a newline, and the typing position', async () => {
  for (const suffix of ['\n', ' ', '\t', '  \n  ']) {
    const { api, s } = actionsFor('参考：下一段', 3)
    const pending = plugin.pasteLink('  ' + wiki + '?disposable_login_token=sample' + suffix, api, signal())
    assert.equal(s.text, '参考：  ' + wiki + suffix + '下一段')
    assert.equal(await pending, true)
    const expected = '参考：  \ufffc' + suffix + '下一段'
    assert.equal(s.text, expected)
    assert.equal(s.start, expected.indexOf('下一段')); assert.equal(s.end, s.start)
    assert.equal(expected.replace('\ufffc', await source.codec.serialize(s.chips[0].reference.ref, signal())), '参考：  ' + wiki + suffix + '下一段')
  }
  const { api, s } = actionsFor('请看：下一段', 3)
  api.readTitle = async () => ''
  assert.equal(await plugin.pasteLink('\t' + doc + '\n', api, signal()), false)
  assert.equal(s.text, '请看：\t' + doc + '\n下一段')
})

for (const interrupted of ['move caret', 'edit draft', 'switch session', 'cancel lookup']) {
  test(`late result after ${interrupted} cannot replace text or raise a notice`, async () => {
    const { s, api } = actionsFor('请看 ', 3)
    const controller = new AbortController(), lookup = Promise.withResolvers()
    api.readTitle = () => lookup.promise
    const pending = plugin.pasteLink(wiki, api, controller.signal)
    if (interrupted === 'move caret') s.start = s.end = 0
    if (interrupted === 'edit draft') { s.draftRev++; s.text += '另写' }
    if (interrupted === 'switch session') s.current = false
    if (interrupted === 'cancel lookup') controller.abort()
    const text = s.text
    lookup.resolve('迟到的标题')
    assert.equal(await pending, false)
    assert.equal(s.text, text)
    assert.equal(s.chips.length + s.notices, 0)
  })
}

for (const failure of ['no access/title', 'network failure']) {
  test(`${failure}: retain a usable clean URL and notify only the originating input`, async () => {
    const { s, api } = actionsFor('请看  谢谢', 3)
    api.readTitle = async () => { if (failure === 'network failure') throw Error('offline'); return '' }
    assert.equal(await plugin.pasteLink(doc + '?disposable_login_token=sample', api, signal()), false)
    assert.equal(s.text, '请看 ' + doc + ' 谢谢')
    assert.equal(s.chips.length, 0)
    assert.equal(s.notices, 1)
  })
}

test('do not consume paste if its session is unavailable or its initial insertion refused', () => {
  const { api, s } = actionsFor('', 0)
  s.current = false
  assert.equal(plugin.pasteLink(doc, api, signal()), null)
  s.current = true
  api.actions.insertText = () => false
  assert.equal(plugin.pasteLink(doc, api, signal()), null)
  assert.equal(s.requests.length, 0)
})

test('insert chip synchronously with zero network reads when api.cachedTitle hits', async () => {
  const { api, s } = actionsFor('Look: ', 6)
  api.cachedTitle = url => url === doc ? 'Cached Doc Title' : ''
  const result = plugin.pasteLink(`${doc} `, api, signal())
  // Chip and trailing whitespace preservation happen synchronously on cache hit.
  assert.equal(s.requests.length, 0)
  assert.equal(s.chips.length, 1)
  assert.equal(s.chips[0].reference.label, 'Cached Doc Title')
  assert.equal(s.text, 'Look: \ufffc ')
  assert.equal(await result, true)
})

test('parseLink and pasteLink support Feishu minutes, wiki spaces, tasks, drive documents, and public official sites', async () => {
  const pathCases = [
    ['minutes', 'obcnExampleMinute000001', 'minutes'],
    ['wiki/space', '7123456789012345678', 'wiki_space'],
    ['sheets', 'obcnExampleMinute000001', 'sheets'],
    ['sheet', 'obcnExampleMinute000001', 'sheets'],
    ['base', 'obcnExampleMinute000001', 'base'],
    ['bitable', 'obcnExampleMinute000001', 'base'],
    ['app', 'obcnExampleMinute000001', 'base'],
    ['slides', 'obcnExampleMinute000001', 'slides'],
    ['slide', 'obcnExampleMinute000001', 'slides'],
    ['docs', 'obcnExampleMinute000001', 'doc'],
    ['mindnotes', 'obcnExampleMinute000001', 'mindnote'],
    ['file', 'obcnExampleMinute000001', 'file'],
    ['drive/file', 'obcnExampleMinute000001', 'file'],
    ['drive/folder', 'obcnExampleMinute000001', 'folder'],
    ['folder', 'obcnExampleMinute000001', 'folder'],
  ]
  for (const [segment, id, expectedKind] of pathCases) {
    const cleanUrl = `https://team.feishu.cn/${segment}/${id}`
    const parsed = plugin.parseLink(`${cleanUrl}/?from=share&disposable_login_token=secret123#sec`)
    assert.deepEqual(parsed && { ...parsed }, {
      kind: expectedKind,
      lookup: cleanUrl,
      ref: `${cleanUrl}/?from=share#sec`,
    }, segment)

    const { api, s } = actionsFor('', 0)
    assert.equal(await plugin.pasteLink(`${cleanUrl}/?from=share&disposable_login_token=secret123#sec`, api, signal()), true, segment)
    assert.equal(s.requests[0], cleanUrl, segment)
    assert.equal(s.chips[0].reference.ref, `${cleanUrl}/?from=share#sec`, segment)
  }

  for (const [todoKind, guid] of [
    ['task', 'e297ddff-06ca-4166-b917-4ce57cd3a7a0'],
    ['tasklist', 'd300a75f-c56a-4be9-80d1-e47653028ceb'],
  ]) {
    const raw = `https://applink.feishu.cn/client/todo/${todoKind}?guid=${guid}&from=copy&disposable_login_token=secret#top`
    const expectedLookup = `https://applink.feishu.cn/client/todo/${todoKind}?guid=${guid}`
    const parsed = plugin.parseLink(raw)
    assert.deepEqual(parsed && { ...parsed }, {
      kind: todoKind,
      lookup: expectedLookup,
      ref: `https://applink.feishu.cn/client/todo/${todoKind}?guid=${guid}&from=copy#top`,
    }, todoKind)
  }

  for (const officialUrl of ['https://open.feishu.cn/document/home/index', 'https://www.feishu.cn/']) {
    assert.deepEqual({ ...plugin.parseLink(officialUrl) }, {
      kind: 'web',
      lookup: officialUrl,
      ref: officialUrl,
    }, officialUrl)
  }
})

test('batch multi-line paste resolves out of order without extra spaces before newlines', async () => {
  const urls = [
    'https://example.com/one',
    'https://example.com/two',
    'https://example.com/three',
  ]
  const resolvers = new Map(urls.map(u => [u, Promise.withResolvers()]))
  const { api, s } = actionsFor('', 0)
  api.readTitle = lookup => { s.requests.push(lookup); return resolvers.get(lookup).promise }

  const pending = plugin.pasteLink(urls.join('\n'), api, signal())
  assert.equal(s.text, urls.join('\n'))
  assert.deepEqual(s.requests, urls)

  resolvers.get(urls[2]).resolve('Third')
  await Promise.resolve(); await Promise.resolve()
  resolvers.get(urls[0]).resolve('First')
  await Promise.resolve(); await Promise.resolve()
  resolvers.get(urls[1]).resolve('Second')

  assert.equal(await pending, true)
  assert.equal(s.text, '\ufffc\n\ufffc\n\ufffc ')
  assert.equal(s.start, s.text.length)
  assert.equal(s.end, s.text.length)
  assert.equal(s.notices, 0)
  // Verify exact serialized URLs on each line match the original order in draft.
  let rebuilt = ''
  let chipIdx = 0
  const chipsByPos = [...s.chips].sort((a, b) => a.reference.ref.localeCompare(b.reference.ref))
  assert.equal(chipsByPos.length, 3)
  assert.deepEqual(s.chips.map(c => c.reference.ref), [urls[2], urls[0], urls[1]])
  assert.equal(await source.codec.serialize(s.chips[0].reference.ref, signal()), urls[2])
})

test('batch multi-line paste preserves trailing newline and caret position', async () => {
  const { api, s } = actionsFor('前缀：', 3)
  assert.equal(await plugin.pasteLink('https://example.com/a\nhttps://example.com/b\n', api, signal()), true)
  assert.equal(s.text, '前缀：\ufffc\n\ufffc\n')
  assert.equal(s.start, s.text.length)
  assert.equal(s.end, s.text.length)
})

test('batch paste preserves prose, Chinese punctuation, balanced parentheses, and strips temporary Feishu tokens', async () => {
  const wikiParen = 'https://en.wikipedia.org/wiki/C_(programming_language)'
  const raw = `说明 ${doc}?from=copy&disposable_login_token=secret，以及 (${wikiParen})。`
  const { api, s } = actionsFor('', 0)
  const pending = plugin.pasteLink(raw, api, signal())
  assert.equal(s.text, `说明 ${doc}?from=copy，以及 (${wikiParen})。`)
  assert.equal(await pending, true)
  assert.deepEqual(new Set(s.requests), new Set([doc, wikiParen]))
  assert.equal(s.text, '说明 \ufffc，以及 (\ufffc)。')
  assert.deepEqual(s.chips.map(c => c.reference.clipboardText).sort(), [`${doc}?from=copy`, wikiParen].sort())
})

test('batch paste converts only valid URLs while keeping unsafe or private URLs intact', async () => {
  const input = [
    'https://example.com/ok',
    'http://127.0.0.1:8080/',
    'https://example.com/login',
    'https://example.com/?token=secret',
    'https://example.org/ok2',
  ].join('\n')
  const { api, s } = actionsFor('', 0)
  assert.equal(await plugin.pasteLink(input, api, signal()), true)
  assert.deepEqual(s.requests, ['https://example.com/ok', 'https://example.org/ok2'])
  assert.equal(s.chips.length, 2)
  assert.equal(s.text, '\ufffc\nhttp://127.0.0.1:8080/\nhttps://example.com/login\nhttps://example.com/?token=secret\n\ufffc ')
})

test('batch paste deduplicates duplicate URLs while replacing every occurrence', async () => {
  const input = 'https://example.com/dup\nhttps://example.org/mid\nhttps://example.com/dup'
  const { api, s } = actionsFor('', 0)
  assert.equal(await plugin.pasteLink(input, api, signal()), true)
  assert.deepEqual(s.requests, ['https://example.com/dup', 'https://example.org/mid'])
  assert.equal(s.chips.length, 3)
  assert.equal(s.text, '\ufffc\n\ufffc\n\ufffc ')
})

test('batch paste applies cachedTitle hits synchronously before awaiting uncached lookups', async () => {
  const { api, s } = actionsFor('', 0)
  api.cachedTitle = u => u === 'https://example.com/cached' ? 'Cached Hit' : ''
  const deferred = Promise.withResolvers()
  api.readTitle = lookup => { s.requests.push(lookup); return deferred.promise }

  const pending = plugin.pasteLink('https://example.com/cached\nhttps://example.com/fresh', api, signal())
  // Synchronously replaced first link before network lookup completes.
  assert.equal(s.chips.length, 1)
  assert.equal(s.chips[0].reference.label, 'Cached Hit')
  assert.equal(s.text, '\ufffc\nhttps://example.com/fresh')
  assert.deepEqual(s.requests, ['https://example.com/fresh'])

  deferred.resolve('Fresh Title')
  assert.equal(await pending, true)
  assert.equal(s.chips.length, 2)
  assert.equal(s.text, '\ufffc\n\ufffc ')
})

for (const reason of ['move caret', 'edit draft']) {
  test(`mid-batch ${reason} stops subsequent replacements and retains remaining links as URLs`, async () => {
    const first = Promise.withResolvers(), second = Promise.withResolvers()
    const { api, s } = actionsFor('', 0)
    api.readTitle = lookup => lookup.endsWith('/1') ? first.promise : second.promise
    const pending = plugin.pasteLink('https://example.com/1\nhttps://example.com/2', api, signal())

    first.resolve('First Chip')
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    assert.equal(s.chips.length, 1)
    assert.equal(s.text, '\ufffc\nhttps://example.com/2')

    if (reason === 'move caret') s.start = s.end = 0
    if (reason === 'edit draft') { s.draftRev++; s.text += 'X' }
    const snapshotBeforeSecond = s.text

    second.resolve('Late Second')
    await pending
    assert.equal(s.chips.length, 1)
    assert.equal(s.text, snapshotBeforeSecond)
    assert.equal(s.notices, 0)
  })
}

test('batch paste caps concurrency at 8 public and 2 Feishu concurrent requests', async () => {
  let activePublic = 0, maxPublic = 0, activeFeishu = 0, maxFeishu = 0
  const { api, s } = actionsFor('', 0)
  api.readTitle = async lookup => {
    s.requests.push(lookup)
    const isFeishu = lookup.includes('feishu.cn')
    if (isFeishu) { activeFeishu++; maxFeishu = Math.max(maxFeishu, activeFeishu) }
    else { activePublic++; maxPublic = Math.max(maxPublic, activePublic) }
    await new Promise(resolve => setTimeout(resolve, 15))
    if (isFeishu) activeFeishu--
    else activePublic--
    return 'Title ' + s.requests.length
  }

  const urls = [
    ...Array.from({ length: 10 }, (_, i) => `https://example.com/p/${i}`),
    ...Array.from({ length: 4 }, (_, i) => `https://team.feishu.cn/docx/ExampleDoc0000${i}`),
  ]
  assert.equal(await plugin.pasteLink(urls.join('\n'), api, signal()), true)
  assert.equal(maxPublic, 8)
  assert.equal(maxFeishu, 2)
  assert.equal(s.chips.length, 14)
})

test('batch paste enforces 30-link cap and fires at most one notice only on total failure', async () => {
  // 31 links -> first 30 become chips, #31 stays plain URL.
  const urls31 = Array.from({ length: 31 }, (_, i) => `https://example.com/u/${i}`)
  const a = actionsFor('', 0)
  assert.equal(await plugin.pasteLink(urls31.join('\n'), a.api, signal()), true)
  assert.equal(a.s.requests.length, 30)
  assert.equal(a.s.chips.length, 30)
  assert.ok(a.s.text.endsWith('https://example.com/u/30'))

  // All fail -> 1 unavailable notice.
  const b = actionsFor('', 0)
  b.api.readTitle = async () => ''
  assert.equal(await plugin.pasteLink('https://example.com/x\nhttps://example.com/y', b.api, signal()), false)
  assert.equal(b.s.chips.length, 0)
  assert.equal(b.s.notices, 1)

  // Partial failure -> 0 unavailable notices.
  const c = actionsFor('', 0)
  c.api.readTitle = async u => u.endsWith('/ok') ? 'OK' : ''
  assert.equal(await plugin.pasteLink('https://example.com/ok\nhttps://example.com/fail', c.api, signal()), true)
  assert.equal(c.s.chips.length, 1)
  assert.equal(c.s.notices, 0)
})

test('extractLinks skips fenced code blocks, inline code, and Markdown named links while preserving bare autolinks', async () => {
  const input = [
    '```ts',
    'const ignored1 = "https://example.com/in-backtick-fence"',
    '```',
    '  ~~~md',
    '  https://example.com/in-tilde-fence',
    '  ~~~',
    '````markdown',
    '```',
    'https://example.com/in-4tick-fence',
    '```',
    '````',
    '```https://example.com/single-line-triple-code``` and https://example.com/after-triple-inline',
    'Inline `https://example.com/inline` and ``https://example.com/double-inline`` and stray ` https://example.com/after-stray-tick',
    'Named [Wiki](https://en.wikipedia.org/wiki/C_(programming_language)) and [Title](https://example.com/titled "Tip") and [Angle](<https://example.com/angled>)',
    'Nested [![badge](https://example.com/badge.png)](https://example.com/outer-link)',
    'Keep <https://example.com/autolink> and [not-closed](https://example.com/unclosed',
  ].join('\n')

  const matches = plugin.extractLinks(input)
  assert.deepEqual(Array.from(matches, m => m.link.lookup), [
    'https://example.com/after-triple-inline',
    'https://example.com/after-stray-tick',
    'https://example.com/autolink',
    'https://example.com/unclosed',
  ])

  const { api, s } = actionsFor('', 0)
  assert.equal(await plugin.pasteLink('See <https://example.com/autolink> and [doc](https://example.com/md)', api, signal()), true)
  assert.deepEqual(s.requests, ['https://example.com/autolink'])
  assert.equal(s.text, 'See <\ufffc> and [doc](https://example.com/md)')
})

test('extractLinks caps at 30 deduplicated lookups while replacing duplicates up to 120 occurrences', async () => {
  const unique31 = Array.from({ length: 31 }, (_, i) => `https://example.com/d/${i}`)
  // 30 unique URLs repeated twice (60 items) + 31st unique URL + duplicate of #0.
  const repeated = [...unique31.slice(0, 30), ...unique31.slice(0, 30), unique31[30], unique31[0]]
  const extracted = plugin.extractLinks(repeated.join('\n'))
  assert.equal(new Set(extracted.map(m => m.link.lookup)).size, 30)
  assert.equal(extracted.length, 61)
  assert.equal(extracted.some(m => m.link.lookup === unique31[30]), false)

  const { api, s } = actionsFor('', 0)
  assert.equal(await plugin.pasteLink(repeated.join('\n'), api, signal()), true)
  assert.equal(s.requests.length, 30)
  assert.equal(s.chips.length, 61)
  assert.ok(s.text.includes(unique31[30]))

  // Safety occurrence cap (120) for repeated occurrences of a single link.
  const spam = Array.from({ length: 130 }, () => 'https://example.com/same').join(' ')
  assert.equal(plugin.extractLinks(spam).length, 120)
})

test('expanded CJK_STOP_RE trims ellipsis, dashes, fullwidth tilde, brackets, and middle dot without touching ASCII - or ~', () => {
  const input = [
    '看 https://example.com/a-b~c…',
    '还有 https://example.com/two—说明',
    '以及 https://example.com/three–说明',
    '范围 https://example.com/four～五',
    '括号 〔https://example.com/five〕 〈https://example.com/six〉',
    '分隔 https://example.com/seven·更多',
  ].join('\n')
  assert.deepEqual(Array.from(plugin.extractLinks(input), m => m.link.lookup), [
    'https://example.com/a-b~c',
    'https://example.com/two',
    'https://example.com/three',
    'https://example.com/four',
    'https://example.com/five',
    'https://example.com/six',
    'https://example.com/seven',
  ])
})

test('pasteBatch differentiates all-Feishu, all-public, and mixed total failures', async () => {
  for (const [label, urls, expectedKind] of [
    ['all-feishu', [doc, wiki], 'docx'],
    ['all-public', ['https://example.com/1', 'https://example.com/2'], 'web'],
    ['mixed', [doc, 'https://example.com/1'], 'mixed'],
  ]) {
    const { api, s } = actionsFor('', 0)
    const notices = []
    api.readTitle = async () => ''
    api.unavailable = kind => { s.notices++; notices.push(kind) }
    assert.equal(await plugin.pasteLink(urls.join('\n'), api, signal()), false, label)
    assert.deepEqual(notices, [expectedKind], label)
  }
})

test('readTitle retries busy errors with 200ms/500ms backoff, stops on non-busy or abort, and passes lang', async () => {
  const responses = []
  const fetched = []
  const delays = []
  let timerId = 0
  const pendingTimers = new Map()
  let loaded
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(mod) { loaded = mod.factory(() => ({})) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout(fn, ms) {
      const id = ++timerId
      delays.push(ms)
      pendingTimers.set(id, fn)
      queueMicrotask(() => {
        const cb = pendingTimers.get(id)
        if (cb) { pendingTimers.delete(id); cb() }
      })
      return id
    },
    clearTimeout(id) { pendingTimers.delete(id) },
    async fetch(url, init) {
      fetched.push({ url, init })
      const next = responses.shift()
      return { ok: next.ok ?? true, async json() { return next.body } }
    },
  })

  // Succeeds on 3rd attempt after two busy responses (delays: 200ms, 500ms).
  responses.push(
    { body: { ok: false, error: 'busy' } },
    { body: { ok: false, error: 'busy' } },
    { body: { ok: true, title: '  Retried\tTitle  ' } },
  )
  assert.equal(await loaded.readTitle('https://example.com/r1', signal(), 'en'), 'Retried Title')
  assert.deepEqual(delays, [200, 500])
  assert.equal(fetched.length, 3)
  assert.ok(fetched[0].url.endsWith('&lang=en'))

  // Exhausts max 2 retries (3 total attempts) when still busy.
  fetched.length = 0; delays.length = 0
  responses.push(
    { body: { ok: false, error: 'busy' } },
    { body: { ok: false, error: 'busy' } },
    { body: { ok: false, error: 'busy' } },
  )
  assert.equal(await loaded.readTitle('https://example.com/r2', signal()), '')
  assert.equal(fetched.length, 3)
  assert.deepEqual(delays, [200, 500])

  // Does not retry non-busy unavailable error.
  fetched.length = 0; delays.length = 0
  responses.push({ body: { ok: false, error: 'unavailable' } })
  assert.equal(await loaded.readTitle('https://example.com/r3', signal(), 'zh'), '')
  assert.equal(fetched.length, 1)
  assert.deepEqual(delays, [])
  assert.ok(fetched[0].url.endsWith('&lang=zh'))

  // Abort during backoff returns immediately without issuing another fetch.
  let manualCb
  const ctrl = new AbortController()
  let loadedManual
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(mod) { loadedManual = mod.factory(() => ({})) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout(fn) { manualCb = fn; return 99 },
    clearTimeout() { manualCb = null },
    async fetch() {
      return { ok: true, async json() { return { ok: false, error: 'busy' } } }
    },
  })
  const pending = loadedManual.readTitle('https://example.com/r4', ctrl.signal)
  await new Promise(setImmediate)
  assert.equal(typeof manualCb, 'function')
  ctrl.abort()
  assert.equal(await pending, '')
  assert.equal(manualCb, null)
})

test('pasteBatch fires delayed (>250ms) progress notifications and supports retrying failed items', async () => {
  let loadedWithTimers
  const timers = []
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(mod) { loadedWithTimers = mod.factory(() => ({})) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false, unref() {} }
      timers.push(t)
      return t
    },
    clearTimeout(t) { if (t) t.cleared = true },
  })

  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  let failSecond = true
  const progressEvents = []
  let settledInfo = null
  const { s, api } = actionsFor('', 0)
  api.readTitle = async lookup => {
    if (lookup.endsWith('/one')) return await gates[0].promise
    const res = await gates[1].promise
    return failSecond ? '' : res
  }
  api.onProgress = info => progressEvents.push(info)
  api.onBatchSettled = info => { settledInfo = info }

  const pending = loadedWithTimers.pasteLink('https://example.com/one\nhttps://example.com/two', api, signal())
  await new Promise(setImmediate)
  // Simulate 250ms elapsed while requests are still in flight.
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 250)
  timers[0].fn()
  assert.deepEqual({ ...progressEvents[0] }, { phase: 'loading', done: 0, total: 2 })

  gates[0].resolve('Title One')
  gates[1].resolve('Ignored')
  await new Promise(setImmediate)
  assert.equal(await pending, true)
  assert.equal(timers[0].cleared, true)
  assert.equal(settledInfo.partial, true)
  assert.equal(settledInfo.resolved, 1)
  assert.equal(settledInfo.failed, 1)
  assert.equal(typeof settledInfo.retry, 'function')

  // Retry succeeds when the second URL recovers cleanly without editing the draft.
  failSecond = false
  gates[1] = Promise.withResolvers()
  gates[1].resolve('Title Two')
  const retryOk = await settledInfo.retry(signal())
  assert.equal(retryOk, true)
  assert.equal(settledInfo.failed, 0)
  assert.equal(s.chips.length, 2)
  assert.deepEqual(s.chips.map(c => c.reference.label), ['Title One', 'Title Two'])
})

test('parseLink strips known tracking parameters by default and respects stripTrackingParams and ignoredDomains options', () => {
  const tracked = 'https://www.bilibili.com/video/BV1N7DCBtEkh/?spm_id_from=333.1007&vd_source=abc123&p=2&utm_source=share#reply'
  const stripped = plugin.parseLink(tracked)
  assert.equal(stripped.ref, 'https://www.bilibili.com/video/BV1N7DCBtEkh/?p=2#reply')
  assert.equal(stripped.lookup, 'https://www.bilibili.com/video/BV1N7DCBtEkh/?p=2')

  const kept = plugin.parseLink(tracked, { stripTrackingParams: false })
  assert.equal(kept.ref, tracked)

  assert.equal(plugin.parseLink('https://sub.intranet.org/doc', { ignoredDomains: 'intranet.org, other.net' }), null)
  assert.equal(plugin.parseLink('https://intranet.org/doc', { ignoredDomains: '*.intranet.org' }), null)
  assert.ok(plugin.parseLink('https://not-intranet.org/doc', { ignoredDomains: 'intranet.org' }))
})

test('pasteBatch coalesces caret restore cleanly on cached batch without per-chip caret jumps', async () => {
  // Space-separated cached batch: 1 initial paste insertText + 0 caret jumps (cursor already lands at pasteEnd)!
  const urlsSpace = 'https://example.com/1 https://example.com/2 https://example.com/3'
  const a = actionsFor('', 0)
  let insertCallsA = 0
  const origInsertA = a.api.actions.insertText
  a.api.actions.insertText = (val, at) => { insertCallsA++; return origInsertA(val, at) }
  a.api.cachedTitle = u => `Title:${u.slice(-1)}`
  assert.equal(await plugin.pasteLink(urlsSpace, a.api, signal()), true)
  assert.equal(insertCallsA, 1)
  assert.equal(a.s.chips.length, 3)
  assert.equal(a.s.start, a.s.text.length)

  // Newline-terminated 4-link cached batch: 1 paste + 4 space strips + 1 final restoreCaret (6 total instead of 9).
  const urlsNl = 'https://example.com/a\nhttps://example.com/b\nhttps://example.com/c\nhttps://example.com/d\n'
  const b = actionsFor('', 0)
  let insertCallsB = 0
  const origInsertB = b.api.actions.insertText
  b.api.actions.insertText = (val, at) => { insertCallsB++; return origInsertB(val, at) }
  b.api.cachedTitle = u => `Title:${u.slice(-1)}`
  assert.equal(await plugin.pasteLink(urlsNl, b.api, signal()), true)
  assert.equal(insertCallsB, 6)
  assert.equal(b.s.chips.length, 4)
  assert.equal(b.s.text, '\ufffc\n\ufffc\n\ufffc\n\ufffc\n')
  assert.equal(b.s.start, b.s.text.length)
})

test('pasteBatch coalesces rapid async completions into one requestAnimationFrame frame and single onProgress', async () => {
  let rafQueue = []
  let nextRafId = 1
  const timers = []
  let loadedRaf
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(clientCode, {
    window: {
      __ModuleLoader__: { load(mod) { loadedRaf = mod.factory(() => ({})) } },
      requestAnimationFrame(cb) { const id = nextRafId++; rafQueue.push({ id, cb }); return id },
      cancelAnimationFrame(id) { rafQueue = rafQueue.filter(item => item.id !== id) },
    },
    URL,
    AbortController,
    AbortSignal,
    setTimeout(fn, ms) { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t },
    clearTimeout(t) { if (t) t.cleared = true },
  })

  const { s, api } = actionsFor('', 0)
  let insertCalls = 0
  const origInsert = api.actions.insertText
  api.actions.insertText = (val, at) => { insertCalls++; return origInsert(val, at) }
  const progressEvents = []
  api.onProgress = info => progressEvents.push(info)
  const resolvers = new Map([1, 2, 3].map(n => [`https://example.com/${n}`, Promise.withResolvers()]))
  api.readTitle = url => resolvers.get(url).promise

  const pending = loadedRaf.pasteLink('https://example.com/1\nhttps://example.com/2\nhttps://example.com/3\n', api, signal())
  await Promise.resolve()
  assert.equal(insertCalls, 1) // initial paste only
  timers.find(t => t.ms === 250).fn()
  assert.equal(progressEvents.length, 1)

  resolvers.get('https://example.com/1').resolve('First')
  resolvers.get('https://example.com/2').resolve('Second')
  await new Promise(setImmediate)
  // Queued into 1 animation frame — neither bail nor final restoreCaret nor extra onProgress has fired yet.
  assert.equal(s.chips.length, 0)
  assert.equal(rafQueue.length, 1)
  assert.equal(progressEvents.length, 1)

  // Flush the single animation frame -> replaces items 1 & 2 together with 1 restoreCaret and 1 onProgress!
  const frame = rafQueue.shift()
  frame.cb()
  assert.equal(s.chips.length, 2)
  assert.equal(insertCalls, 4)
  assert.equal(progressEvents.length, 2)
  assert.deepEqual({ ...progressEvents[1] }, { phase: 'loading', done: 2, total: 3 })

  resolvers.get('https://example.com/3').resolve('Third')
  assert.equal(await pending, true)
  assert.equal(s.chips.length, 3)
  assert.equal(s.text, '\ufffc\n\ufffc\n\ufffc\n')
  assert.equal(s.start, s.text.length)
})

test('readTitlesStream streams NDJSON chunks progressively and pasteBatch uses readTitleBatch with fallback', async () => {
  const encoder = new TextEncoder()
  const chunks = [
    encoder.encode('{"url":"https://example.com/a","ok":true,"title":"Streamed A","kind":"web"}\n'),
    encoder.encode('{"url":"https://example.com/b","ok":false,"error":"unavailable"}\n'),
  ]
  const deliveredBatches = []
  let loadedStream
  const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(clientCode, {
    window: { __ModuleLoader__: { load(mod) { loadedStream = mod.factory(() => ({})) } } },
    URL,
    AbortController,
    AbortSignal,
    TextDecoder,
    setTimeout,
    clearTimeout,
    async fetch(url, init) {
      assert.equal(url, '/feishu-link-preview/batch')
      assert.equal(init.method, 'POST')
      assert.equal(init.headers['x-dsh-inline-preview'], '1')
      let idx = 0
      return {
        ok: true,
        headers: { get: name => name.toLowerCase() === 'content-type' ? 'application/x-ndjson; charset=utf-8' : null },
        body: {
          getReader() {
            return {
              async read() {
                if (idx < chunks.length) return { value: chunks[idx++], done: false }
                return { value: undefined, done: true }
              },
              async cancel() {},
            }
          },
        },
      }
    },
  })

  const streamedOk = await loadedStream.readTitlesStream(
    ['https://example.com/a', 'https://example.com/b'],
    batch => deliveredBatches.push(batch),
    signal(),
    'zh',
  )
  assert.equal(streamedOk, true)
  assert.deepEqual(JSON.parse(JSON.stringify(deliveredBatches)), [
    [{ url: 'https://example.com/a', title: 'Streamed A', kind: 'web' }],
    [{ url: 'https://example.com/b', title: '' }],
  ])

  // Non-NDJSON response falls back cleanly in pasteBatch to per-link readTitle.
  const { s, api } = actionsFor('', 0)
  let batchAttempted = 0
  api.readTitleBatch = async () => { batchAttempted++; return false }
  const ok = await loadedStream.pasteLink('https://example.com/x\nhttps://example.com/y', api, signal())
  assert.equal(ok, true)
  assert.equal(batchAttempted, 1)
  assert.deepEqual(s.requests, ['https://example.com/x', 'https://example.com/y'])
  assert.equal(s.chips.length, 2)
})




