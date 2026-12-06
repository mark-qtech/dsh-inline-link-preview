import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecentLinksStore } from '../recent-links.js'

test('createRecentLinksStore maintains 50-entry LRU, bare @ top-3, generic triggers, and keyword ranking', () => {
  const store = createRecentLinksStore(50)
  for (let i = 1; i <= 55; i++) {
    store.record({
      lookup: `https://example.com/${i}`,
      ref: `https://example.com/${i}`,
      title: `Entry Number ${i}`,
      kind: 'web',
      platform: 'web',
    })
  }
  assert.equal(store.size, 50)
  // Oldest 1..5 were evicted; 55, 54, 53 are most recent.
  assert.deepEqual(store.query('').map(item => item.title), ['Entry Number 55', 'Entry Number 54', 'Entry Number 53'])

  // Re-recording lookup #10 promotes it to most recent and preserves ref fragments.
  store.record({
    lookup: 'https://example.com/10',
    ref: 'https://example.com/10#sec',
    title: 'React Compiler Guide',
    kind: 'web',
    platform: 'web',
  })
  assert.equal(store.size, 50)
  assert.equal(store.query('')[0].ref, 'https://example.com/10#sec')

  // Generic triggers list up to 15 items in recency order.
  for (const trigger of ['link', 'http', '链接', '最近']) {
    const res = store.query(trigger)
    assert.equal(res.length, 15, trigger)
    assert.equal(res[0].title, 'React Compiler Guide')
  }

  // Exact prefix / word / subsequence search.
  store.record({
    lookup: 'https://github.com/deepseek-ai/DeepSeek-V3',
    ref: 'https://github.com/deepseek-ai/DeepSeek-V3',
    title: 'deepseek-ai/DeepSeek-V3 · GitHub',
    kind: 'github',
    platform: 'github',
  })
  assert.equal(store.query('react comp')[0]?.title, 'React Compiler Guide')
  assert.equal(store.query('deepseek')[0]?.platform, 'github')
  assert.equal(store.query('rcg')[0]?.title, 'React Compiler Guide')

  store.clear()
  assert.equal(store.size, 0)
  assert.deepEqual(store.query(''), [])
})
