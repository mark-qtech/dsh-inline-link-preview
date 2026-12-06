import { MAX_PATH, hasDotSegment, ownData, record, truncateCleanTitle, validUrlText } from './common.js'

const GH_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const GH_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
const GH_RESERVED_OWNERS = new Set([
  'about', 'account', 'apps', 'collections', 'contact', 'copilot', 'customer-stories',
  'dashboard', 'enterprise', 'events', 'explore', 'features', 'gist', 'issues',
  'join', 'login', 'logout', 'marketplace', 'new', 'notifications', 'orgs',
  'organizations', 'pricing', 'pulls', 'search', 'security', 'sessions', 'settings',
  'signup', 'site', 'sponsors', 'teams', 'topics', 'trending', 'users',
])

export function parseGitHubResource(input) {
  try {
    if (!validUrlText(input)) return null
    const match = /^https:\/\/(?:www\.)?github\.com(?::443)?(\/[^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(input)
    if (!match) return null
    const path = match[1] ?? ''
    if (!path || path.length > MAX_PATH || hasDotSegment(path)) return null
    const parts = path.slice(1).split('/')
    if (parts.at(-1) === '') parts.pop()
    if (parts.length < 2) return null
    const [owner, repo] = parts
    if (!GH_OWNER_RE.test(owner) || GH_RESERVED_OWNERS.has(owner.toLowerCase()) ||
        !GH_REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.endsWith('.git')) {
      return null
    }
    if (parts.length === 2) {
      return Object.freeze({
        type: 'repo',
        owner,
        repo,
        apiPath: `repos/${owner}/${repo}`,
      })
    }
    if (parts.length === 4 && (parts[2] === 'issues' || parts[2] === 'pull') &&
        /^[1-9]\d{0,9}$/.test(parts[3]) && Number.isSafeInteger(Number(parts[3]))) {
      const kind = parts[2] === 'issues' ? 'issue' : 'pull'
      const number = Number(parts[3])
      return Object.freeze({
        type: kind,
        owner,
        repo,
        number,
        apiPath: `repos/${owner}/${repo}/${kind === 'issue' ? 'issues' : 'pulls'}/${number}`,
      })
    }
    return null
  } catch {
    return null
  }
}

export function githubCliArgs(resource) {
  if (!record(resource)) return null
  const apiPath = ownData(resource, 'apiPath')
  if (typeof apiPath !== 'string' || !/^repos\/[^/]+\/[^/]+(?:\/(?:issues|pulls)\/\d+)?$/.test(apiPath)) return null
  return ['api', apiPath, '--method', 'GET']
}

export function extractGitHubCliTitle(resource, data) {
  try {
    if (!record(resource) || !record(data)) return null
    const type = ownData(resource, 'type')
    const owner = ownData(resource, 'owner')
    const repo = ownData(resource, 'repo')
    if (typeof owner !== 'string' || typeof repo !== 'string') return null
    const expectedRepo = `${owner}/${repo}`

    if (type === 'repo') {
      const fullName = ownData(data, 'full_name')
      if (typeof fullName !== 'string' || fullName.toLowerCase() !== expectedRepo.toLowerCase()) return null
      const desc = truncateCleanTitle(ownData(data, 'description'))
      return desc
        ? truncateCleanTitle(`${fullName}: ${desc} · GitHub`)
        : truncateCleanTitle(`${fullName} · GitHub`)
    }

    if (type === 'issue' || type === 'pull') {
      const num = ownData(resource, 'number')
      if (ownData(data, 'number') !== num) return null
      const htmlUrl = ownData(data, 'html_url')
      if (typeof htmlUrl !== 'string' ||
          !htmlUrl.toLowerCase().startsWith(`https://github.com/${expectedRepo.toLowerCase()}/`)) return null
      const title = truncateCleanTitle(ownData(data, 'title'))
      if (!title) return null
      const kindLabel = type === 'pull' ? 'Pull Request' : 'Issue'
      return truncateCleanTitle(`${title} · ${kindLabel} #${num} · ${expectedRepo} · GitHub`)
    }

    return null
  } catch {
    return null
  }
}
