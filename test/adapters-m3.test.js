import assert from 'node:assert/strict'
import test from 'node:test'
import { extractGitHubCliTitle, githubCliArgs, parseGitHubResource } from '../adapters/github-cli.js'
import { extractModelScopeTitle, parseModelScopePage } from '../adapters/modelscope.js'
import { extractOpenReviewTitle, parseOpenReviewPage } from '../adapters/openreview.js'
import { extractWebAdapterTitle, parseWebAdapter } from '../web-adapter.js'

test('ModelScope adapter parses model URLs and extracts bilingual titles with strict identity checks', () => {
  const page = parseModelScopePage('https://www.modelscope.cn/models/Qwen/Qwen2.5-7B-Instruct/?tab=overview#top')
  assert.deepEqual(page, {
    provider: 'modelscope',
    mode: 'json',
    kind: 'model',
    id: 'Qwen/Qwen2.5-7B-Instruct',
    metadataUrl: 'https://www.modelscope.cn/api/v1/models/Qwen/Qwen2.5-7B-Instruct',
  })
  assert.equal(parseModelScopePage('https://modelscope.cn/models/qwen/../evil'), null)
  assert.equal(parseModelScopePage('https://modelscope.cn/datasets/Qwen/data'), null)

  assert.equal(
    extractModelScopeTitle(page, {
      Code: 200,
      Success: true,
      Data: { Path: 'qwen', Name: 'qwen2.5-7b-instruct', ChineseName: '通义千问 2.5 7B' },
    }),
    'qwen/qwen2.5-7b-instruct (通义千问 2.5 7B) · ModelScope',
  )
  assert.equal(
    extractModelScopeTitle(page, {
      Success: true,
      Data: { Path: 'Qwen', Name: 'Qwen2.5-7B-Instruct' },
    }),
    'Qwen/Qwen2.5-7B-Instruct · ModelScope',
  )
  // Identity mismatch fails closed.
  assert.equal(
    extractModelScopeTitle(page, {
      Success: true,
      Data: { Path: 'Evil', Name: 'Qwen2.5-7B-Instruct' },
    }),
    null,
  )
  assert.equal(
    extractModelScopeTitle(page, {
      Success: true,
      Data: { Path: 'Qwen', Name: 'Other-Model' },
    }),
    null,
  )

  const viaWeb = parseWebAdapter('https://modelscope.cn/models/deepseek-ai/DeepSeek-R1')
  assert.equal(viaWeb?.provider, 'modelscope')
  assert.equal(
    extractWebAdapterTitle(viaWeb, { Code: 200, Data: { Path: 'deepseek-ai', Name: 'DeepSeek-R1' } }),
    'deepseek-ai/DeepSeek-R1 · ModelScope',
  )
})

test('OpenReview adapter parses forum & pdf links and handles both v1 and v2 API payloads', () => {
  const forum = parseOpenReviewPage('https://openreview.net/forum?id=AbCd1234Ef#frag')
  const pdf = parseOpenReviewPage('https://openreview.net/pdf?id=AbCd1234Ef')
  assert.deepEqual(forum, {
    provider: 'openreview',
    mode: 'json',
    id: 'AbCd1234Ef',
    metadataUrl: 'https://api2.openreview.net/notes?id=AbCd1234Ef',
  })
  assert.equal(pdf?.metadataUrl, forum?.metadataUrl)
  assert.equal(parseOpenReviewPage('https://openreview.net/group?id=ICLR.cc/2025/Conference'), null)
  assert.equal(parseOpenReviewPage('https://openreview.net/forum?id=short'), null)

  assert.equal(
    extractOpenReviewTitle(forum, { notes: [{ id: 'AbCd1234Ef', content: { title: { value: '  Scaling  Reasoning Models  ' } } }] }),
    'Scaling Reasoning Models · OpenReview',
  )
  assert.equal(
    extractOpenReviewTitle(forum, { notes: [{ forum: 'AbCd1234Ef', content: { title: 'Legacy v1 Paper Title' } }] }),
    'Legacy v1 Paper Title · OpenReview',
  )
  assert.equal(
    extractOpenReviewTitle(forum, { notes: [{ id: 'WrongId999', content: { title: { value: 'Spoofed' } } }] }),
    null,
  )

  const viaWeb = parseWebAdapter('https://openreview.net/pdf?id=AbCd1234Ef')
  assert.equal(viaWeb?.provider, 'openreview')
  assert.equal(
    extractWebAdapterTitle(viaWeb, { notes: [{ id: 'AbCd1234Ef', content: { title: { value: 'Attention Paper' } } }] }),
    'Attention Paper · OpenReview',
  )
})

test('github-cli adapter strictly parses repo/issue/PR resources and validates API JSON identity', () => {
  const repo = parseGitHubResource('https://github.com/octocat/Hello-World/')
  assert.deepEqual(repo, {
    type: 'repo',
    owner: 'octocat',
    repo: 'Hello-World',
    apiPath: 'repos/octocat/Hello-World',
  })
  assert.deepEqual(githubCliArgs(repo), ['api', 'repos/octocat/Hello-World', '--method', 'GET'])
  assert.equal(
    extractGitHubCliTitle(repo, { full_name: 'octocat/Hello-World', description: 'My first repository' }),
    'octocat/Hello-World: My first repository · GitHub',
  )
  assert.equal(extractGitHubCliTitle(repo, { full_name: 'other/Repo' }), null)

  const issue = parseGitHubResource('https://github.com/octocat/Hello-World/issues/42#issuecomment-1')
  assert.equal(issue?.type, 'issue')
  assert.deepEqual(githubCliArgs(issue), ['api', 'repos/octocat/Hello-World/issues/42', '--method', 'GET'])
  assert.equal(
    extractGitHubCliTitle(issue, { number: 42, html_url: 'https://github.com/octocat/Hello-World/issues/42', title: 'Fix bug' }),
    'Fix bug · Issue #42 · octocat/Hello-World · GitHub',
  )
  assert.equal(
    extractGitHubCliTitle(issue, { number: 99, html_url: 'https://github.com/octocat/Hello-World/issues/42', title: 'Wrong' }),
    null,
  )

  const pull = parseGitHubResource('https://github.com/octocat/Hello-World/pull/108')
  assert.equal(pull?.type, 'pull')
  assert.deepEqual(githubCliArgs(pull), ['api', 'repos/octocat/Hello-World/pulls/108', '--method', 'GET'])
  assert.equal(
    extractGitHubCliTitle(pull, { number: 108, html_url: 'https://github.com/octocat/Hello-World/pull/108', title: 'Add tests' }),
    'Add tests · Pull Request #108 · octocat/Hello-World · GitHub',
  )

  // Reject reserved owners, dot segments, .git suffix, and deeper subpaths.
  assert.equal(parseGitHubResource('https://github.com/settings/tokens'), null)
  assert.equal(parseGitHubResource('https://github.com/octocat/Hello-World.git'), null)
  assert.equal(parseGitHubResource('https://github.com/octocat/Hello-World/blob/main/README.md'), null)
})
