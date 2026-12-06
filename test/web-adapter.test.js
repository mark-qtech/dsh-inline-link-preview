import assert from 'node:assert/strict'
import test from 'node:test'
import { extractWebAdapterTitle, parseWebAdapter } from '../web-adapter.js'

const validCases = [
  ['HF model', 'https://huggingface.co/deepseek-ai/DeepSeek-R1?tab=readme#files', {
    provider: 'huggingface', mode: 'json', kind: 'model', id: 'deepseek-ai/DeepSeek-R1',
    metadataUrl: 'https://huggingface.co/api/models/deepseek-ai/DeepSeek-R1',
  }],
  ['HF dataset', 'https://huggingface.co/datasets/openai/gsm8k/', {
    provider: 'huggingface', mode: 'json', kind: 'dataset', id: 'openai/gsm8k',
    metadataUrl: 'https://huggingface.co/api/datasets/openai/gsm8k',
  }],
  ['HF space', 'https://www.huggingface.co/spaces/deepseek-ai/deepseek-vl2-small', {
    provider: 'huggingface', mode: 'json', kind: 'space', id: 'deepseek-ai/deepseek-vl2-small',
    metadataUrl: 'https://huggingface.co/api/spaces/deepseek-ai/deepseek-vl2-small',
  }],
  ['crates.io unversioned', 'https://crates.io/crates/serde?tab=docs', {
    provider: 'crates', mode: 'json', id: 'serde', version: null,
    metadataUrl: 'https://crates.io/api/v1/crates/serde?include=',
  }],
  ['crates.io versioned', 'https://crates.io/crates/serde/1.0.215/', {
    provider: 'crates', mode: 'json', id: 'serde', version: '1.0.215',
    metadataUrl: 'https://crates.io/api/v1/crates/serde/1.0.215',
  }],
  ['PyPI versioned', 'https://pypi.org/project/requests/2.32.3/#description', {
    provider: 'pypi', mode: 'json', id: 'requests', version: '2.32.3',
    metadataUrl: 'https://pypi.org/pypi/requests/2.32.3/json',
  }],
  ['arXiv PDF with extension', 'https://arxiv.org/pdf/1706.03762.pdf', {
    provider: 'arxiv', mode: 'html', id: '1706.03762',
    metadataUrl: 'https://arxiv.org/abs/1706.03762',
  }],
  ['arXiv HTML versioned', 'https://www.arxiv.org/html/2401.00001v2/', {
    provider: 'arxiv', mode: 'html', id: '2401.00001v2',
    metadataUrl: 'https://arxiv.org/abs/2401.00001v2',
  }],
  ['arXiv classic PDF', 'https://arxiv.org/pdf/hep-th/9901001.pdf', {
    provider: 'arxiv', mode: 'html', id: 'hep-th/9901001',
    metadataUrl: 'https://arxiv.org/abs/hep-th/9901001',
  }],
  ['Stack Overflow', 'https://stackoverflow.com/questions/11227809/why-is-processing-a-sorted-array-faster', {
    provider: 'stackexchange', mode: 'json', id: '11227809', site: 'stackoverflow',
    metadataUrl: 'https://api.stackexchange.com/2.3/questions/11227809?site=stackoverflow',
  }],
  ['StackExchange subdomain', 'https://math.stackexchange.com/questions/42/', {
    provider: 'stackexchange', mode: 'json', id: '42', site: 'math',
    metadataUrl: 'https://api.stackexchange.com/2.3/questions/42?site=math',
  }],
  ['Reddit post', 'https://old.reddit.com/r/LocalLLaMA/comments/1abcde/some_post/?sort=top', {
    provider: 'reddit', mode: 'json', id: 'LocalLLaMA/1abcde',
    metadataUrl: 'https://www.reddit.com/oembed?url=https%3A%2F%2Fwww.reddit.com%2Fr%2FLocalLLaMA%2Fcomments%2F1abcde%2F',
  }],
  ['Wikipedia EN', 'https://en.wikipedia.org/wiki/DeepSeek', {
    provider: 'wikipedia', mode: 'json', id: 'DeepSeek', site: 'en',
    metadataUrl: 'https://en.wikipedia.org/api/rest_v1/page/summary/DeepSeek',
  }],
  ['Wikipedia ZH mobile percent-encoded', 'https://zh.m.wikipedia.org/wiki/%E6%B7%B1%E5%BA%A6%E6%B1%82%E7%B4%A2#top', {
    provider: 'wikipedia', mode: 'json', id: '深度求索', site: 'zh',
    metadataUrl: 'https://zh.wikipedia.org/api/rest_v1/page/summary/%E6%B7%B1%E5%BA%A6%E6%B1%82%E7%B4%A2',
  }],
  ['RubyGems', 'https://rubygems.org/gems/rails/', {
    provider: 'rubygems', mode: 'json', id: 'rails',
    metadataUrl: 'https://rubygems.org/api/v1/gems/rails.json',
  }],
  ['Spotify track', 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc', {
    provider: 'spotify', mode: 'json', id: 'track/4cOdK2wGLETKBW3PvgPWqT',
    metadataUrl: 'https://open.spotify.com/oembed?url=https%3A%2F%2Fopen.spotify.com%2Ftrack%2F4cOdK2wGLETKBW3PvgPWqT',
  }],
]

for (const [name, input, expected] of validCases) {
  test(`parseWebAdapter: ${name}`, () => {
    const res = parseWebAdapter(input)
    assert.deepEqual(res, expected)
    assert.equal(Object.isFrozen(res), true)
  })
}

test('parseWebAdapter rejects reserved routes, unversioned PyPI, unsafe encodings and dot segments', () => {
  const rejected = [
    null, undefined, 42, '',
    'http://huggingface.co/deepseek-ai/DeepSeek-R1',
    'https://huggingface.co/docs/hub',
    'https://huggingface.co/models/trending',
    'https://huggingface.co/deepseek-ai/DeepSeek-R1/tree/main',
    'https://huggingface.co/.. /repo',
    'https://huggingface.co/a/b%2Fc',
    'https://pypi.org/project/requests/',
    'https://pypi.org/project/requests/2.32.3/extra',
    'https://crates.io/crates/serde/1.0',
    'https://crates.io/crates/..',
    'https://arxiv.org/abs/1706.03762',
    'https://arxiv.org/pdf/../1706.03762.pdf',
    'https://arxiv.org/html/1706.03762.pdf',
    'https://arxiv.org/pdf/not-an-id',
    'https://stackoverflow.com/questions/0',
    'https://api.stackexchange.com/questions/123',
    'https://www.reddit.com/r/LocalLLaMA/',
    'https://en.wikipedia.org/wiki/Special:Random',
    'https://en.wikipedia.org/wiki/File:Logo.png',
    'https://en.wikipedia.org/wiki/Foo%2FBar',
    'https://en.wikipedia.org/wiki/..',
    'https://en.wikipedia.org/wiki/%ZZ',
    'https://rubygems.org/gems/bad..gem',
    'https://open.spotify.com/user/alice',
    'https://open.spotify.com/track/short',
    'https://huggingface.co:444/a/b',
    'https://user@huggingface.co/a/b',
  ]
  for (const input of rejected) assert.equal(parseWebAdapter(input), null, String(input))
})

test('extractWebAdapterTitle validates returned identity and handles variants safely', () => {
  const hfModel = parseWebAdapter('https://huggingface.co/deepseek-ai/deepseek-r1')
  assert.equal(extractWebAdapterTitle(hfModel, { id: 'deepseek-ai/DeepSeek-R1', private: false }), 'deepseek-ai/DeepSeek-R1 · Hugging Face')
  assert.equal(extractWebAdapterTitle(hfModel, { id: 'deepseek-ai/DeepSeek-R1', private: true }), null)
  assert.equal(extractWebAdapterTitle(hfModel, { id: 'other/repo', private: false }), null)

  const hfDataset = parseWebAdapter('https://huggingface.co/datasets/openai/gsm8k')
  assert.equal(extractWebAdapterTitle(hfDataset, { id: 'openai/gsm8k', private: false }), 'openai/gsm8k · Datasets at Hugging Face')

  const hfSpace = parseWebAdapter('https://huggingface.co/spaces/deepseek-ai/demo')
  assert.equal(extractWebAdapterTitle(hfSpace, { id: 'deepseek-ai/demo', private: false, cardData: { title: 'My Demo' } }), 'My Demo - a Hugging Face Space by deepseek-ai')
  assert.equal(extractWebAdapterTitle(hfSpace, { id: 'deepseek-ai/demo', private: false }), 'deepseek-ai/demo · Hugging Face Space')

  const crate = parseWebAdapter('https://crates.io/crates/serde')
  assert.equal(extractWebAdapterTitle(crate, { crate: { name: 'serde', default_version: '1.0.229', max_version: '0.0.0' } }), 'serde@1.0.229 - crates.io')
  assert.equal(extractWebAdapterTitle(crate, { crate: { name: 'serde', default_version: null, max_stable_version: null, max_version: '0.0.0' } }), 'serde - crates.io')
  assert.equal(extractWebAdapterTitle(crate, { crate: { name: 'other', default_version: '1.0.0' } }), null)

  const crateVer = parseWebAdapter('https://crates.io/crates/serde/1.0.215')
  assert.equal(extractWebAdapterTitle(crateVer, { version: { crate: 'serde', num: '1.0.215' } }), 'serde@1.0.215 - crates.io')
  assert.equal(extractWebAdapterTitle(crateVer, { version: { crate: 'serde', num: '1.0.216' } }), null)

  const pypi = parseWebAdapter('https://pypi.org/project/my_pkg/1.0.0')
  assert.equal(extractWebAdapterTitle(pypi, { info: { name: 'my-pkg', version: '1.0.0' } }), 'my-pkg@1.0.0 - PyPI')
  assert.equal(extractWebAdapterTitle(pypi, { info: { name: 'my-pkg', version: '2.0.0' } }), null)

  const se = parseWebAdapter('https://stackoverflow.com/questions/42')
  assert.equal(extractWebAdapterTitle(se, { items: [{ question_id: 42, title: 'C++ &amp; Rust &#39;speed&#39;' }] }), "C++ & Rust 'speed'")
  assert.equal(extractWebAdapterTitle(se, { items: [{ question_id: 43, title: 'Wrong' }] }), null)

  const reddit = parseWebAdapter('https://www.reddit.com/r/LocalLLaMA/comments/1abcde/')
  assert.equal(extractWebAdapterTitle(reddit, { provider_name: 'Reddit', title: 'Local inference update' }), 'Local inference update')
  for (const bad of ['Reddit', '[deleted by user]', '[removed]', '']) {
    assert.equal(extractWebAdapterTitle(reddit, { provider_name: 'Reddit', title: bad }), null)
  }
  assert.equal(extractWebAdapterTitle(reddit, { provider_name: 'Other', title: 'Valid' }), null)

  const wikiZh = parseWebAdapter('https://zh.wikipedia.org/wiki/DeepSeek')
  assert.equal(extractWebAdapterTitle(wikiZh, { type: 'standard', title: 'DeepSeek' }), 'DeepSeek - 维基百科')
  assert.equal(extractWebAdapterTitle(wikiZh, { type: 'disambiguation', title: 'Foo' }), 'Foo - 维基百科')
  assert.equal(extractWebAdapterTitle(wikiZh, { type: 'no-extract', title: 'Nope' }), null)

  const gem = parseWebAdapter('https://rubygems.org/gems/rails')
  assert.equal(extractWebAdapterTitle(gem, { name: 'rails', version: '8.1.4' }), 'rails@8.1.4 - RubyGems')
  assert.equal(extractWebAdapterTitle(gem, { name: 'other', version: '8.1.4' }), null)

  const spotify = parseWebAdapter('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
  assert.equal(extractWebAdapterTitle(spotify, { provider_name: 'Spotify', title: 'Never Gonna Give You Up' }), 'Never Gonna Give You Up')
  assert.equal(extractWebAdapterTitle(spotify, { provider_name: 'Spotify', title: 'Spotify' }), null)

  const arxiv = parseWebAdapter('https://arxiv.org/pdf/1706.03762.pdf')
  assert.equal(extractWebAdapterTitle(arxiv, { title: 'ignored' }), null)
})

test('extractWebAdapterTitle fails closed on hostile getters and proxies', () => {
  let reads = 0
  const withGetter = (base, field) => {
    const obj = { ...base }
    Object.defineProperty(obj, field, { enumerable: true, get() { reads++; throw Error('evil') } })
    return obj
  }
  const crate = parseWebAdapter('https://crates.io/crates/serde')
  assert.equal(extractWebAdapterTitle(withGetter(crate, 'metadataUrl'), { crate: { name: 'serde' } }), null)
  assert.equal(extractWebAdapterTitle(crate, withGetter({}, 'crate')), null)
  assert.equal(extractWebAdapterTitle(crate, { crate: withGetter({ name: 'serde' }, 'name') }), null)
  const badProxy = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('hostile') } })
  assert.equal(extractWebAdapterTitle(badProxy, {}), null)
  assert.equal(extractWebAdapterTitle(crate, badProxy), null)
  assert.equal(reads, 0)
})

test('parseWebAdapter supports percent-encoded slugs on Reddit/StackExchange while rejecting encoded IDs or unsafe slugs', () => {
  assert.deepEqual(
    parseWebAdapter('https://stackoverflow.com/questions/11227809/%E4%B8%BA%E4%BB%80%E4%B9%88-sorted-array'),
    {
      provider: 'stackexchange',
      mode: 'json',
      id: '11227809',
      site: 'stackoverflow',
      metadataUrl: 'https://api.stackexchange.com/2.3/questions/11227809?site=stackoverflow',
    },
  )
  assert.deepEqual(
    parseWebAdapter('https://www.reddit.com/r/LocalLLaMA/comments/1abcde/%E6%B7%B1%E5%BA%A6%E6%B1%82%E7%B4%A2_r1/'),
    {
      provider: 'reddit',
      mode: 'json',
      id: 'LocalLLaMA/1abcde',
      metadataUrl: 'https://www.reddit.com/oembed?url=https%3A%2F%2Fwww.reddit.com%2Fr%2FLocalLLaMA%2Fcomments%2F1abcde%2F',
    },
  )

  for (const rejected of [
    'https://stackoverflow.com/questions/%31%31%32%32/slug',
    'https://stackoverflow.com/questions/11227809/%2e%2e',
    'https://stackoverflow.com/questions/11227809/foo%2fbar',
    'https://stackoverflow.com/questions/11227809/foo%5cbar',
    'https://www.reddit.com/r/Local%5FLLaMA/comments/1abcde/slug/',
    'https://www.reddit.com/r/LocalLLaMA/comments/%31abcde/slug/',
    'https://www.reddit.com/r/LocalLLaMA/comments/1abcde/%2e%2e/',
    'https://www.reddit.com/r/LocalLLaMA/comments/1abcde/foo%2fbar/',
    'https://huggingface.co/deepseek%2dai/DeepSeek-R1',
    'https://crates.io/crates/%73erde',
    'https://pypi.org/project/requests/2.32.%33',
    'https://rubygems.org/gems/%72ails',
    'https://open.spotify.com/track/%34cOdK2wGLETKBW3PvgPWqT',
  ]) {
    assert.equal(parseWebAdapter(rejected), null, rejected)
  }
})

