import childProcess from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_CMD_WRAPPER_BYTES = 16 * 1024

function cliError(code, message) {
  const error = new Error(message)
  error.code = code
  if (code === 'ABORT_ERR') error.name = 'AbortError'
  return error
}

export function buildBinaryCandidates({
  binaryName,
  overridePath = '',
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
} = {}) {
  const seen = new Set()
  const candidates = []
  const add = candidate => {
    if (typeof candidate !== 'string') return
    const trimmed = candidate.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push(trimmed)
  }

  const explicit = typeof overridePath === 'string' ? overridePath.trim() : ''
  if (explicit) {
    add(explicit)
    if (platform === 'win32' && !/\.(?:cmd|exe|bat)$/i.test(explicit)) {
      add(`${explicit}.cmd`)
      add(`${explicit}.exe`)
    }
  }

  if (platform === 'win32') {
    const p = path.win32
    if (env.APPDATA) {
      add(p.join(env.APPDATA, 'npm', `${binaryName}.cmd`))
      add(p.join(env.APPDATA, 'npm', `${binaryName}.exe`))
    }
    if (env.LOCALAPPDATA) {
      add(p.join(env.LOCALAPPDATA, 'pnpm', `${binaryName}.cmd`))
      add(p.join(env.LOCALAPPDATA, 'pnpm', `${binaryName}.exe`))
    }
    if (env.PNPM_HOME) {
      add(p.join(env.PNPM_HOME, `${binaryName}.cmd`))
      add(p.join(env.PNPM_HOME, `${binaryName}.exe`))
    }
    const voltaHome = (typeof env.VOLTA_HOME === 'string' && env.VOLTA_HOME.trim()) || (homedir ? p.join(homedir, '.volta') : '')
    if (voltaHome) {
      add(p.join(voltaHome, 'bin', `${binaryName}.cmd`))
      add(p.join(voltaHome, 'bin', `${binaryName}.exe`))
    }
    if (homedir) {
      add(p.join(homedir, '.local', 'bin', `${binaryName}.cmd`))
      add(p.join(homedir, '.local', 'bin', `${binaryName}.exe`))
      add(p.join(homedir, '.pnpm-global', 'bin', `${binaryName}.cmd`))
      add(p.join(homedir, '.pnpm-global', 'bin', `${binaryName}.exe`))
    }
    const rawPath = env.PATH || env.Path || ''
    for (const dir of rawPath.split(';')) {
      const trimmed = dir.trim()
      if (!trimmed) continue
      add(p.join(trimmed, `${binaryName}.exe`))
      add(p.join(trimmed, `${binaryName}.cmd`))
    }
  } else {
    const p = path.posix
    add(`/opt/homebrew/bin/${binaryName}`)
    add(`/home/linuxbrew/.linuxbrew/bin/${binaryName}`)
    add(`/usr/local/bin/${binaryName}`)
    if (homedir) add(p.join(homedir, '.local', 'bin', binaryName))
    const voltaHome = (typeof env.VOLTA_HOME === 'string' && env.VOLTA_HOME.trim()) || (homedir ? p.join(homedir, '.volta') : '')
    if (voltaHome) add(p.join(voltaHome, 'bin', binaryName))
    if (env.PNPM_HOME) add(p.join(env.PNPM_HOME.trim(), binaryName))
    if (homedir) add(p.join(homedir, '.pnpm-global', 'bin', binaryName))
    for (const dir of (env.PATH || '').split(':')) {
      const trimmed = dir.trim()
      if (trimmed) add(p.join(trimmed, binaryName))
    }
  }
  return candidates
}

export function createBinaryResolver({
  binaryName,
  getOverridePath,
  env = process.env,
  platform = process.platform,
  homedir,
  probe,
} = {}) {
  let cachedPath = null
  let cachedOverride = ''
  let inflightProbe = null
  let generation = 0
  const checkCandidate = probe ?? (async candidate => {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) return false
      const mode = /\.cmd$/i.test(candidate) || platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK
      await access(candidate, mode)
      return true
    } catch {
      return false
    }
  })

  function readOverride() {
    try {
      const v = typeof getOverridePath === 'function' ? getOverridePath() : ''
      return typeof v === 'string' ? v.trim() : ''
    } catch {
      return ''
    }
  }

  async function resolve() {
    const override = readOverride()
    if (override !== cachedOverride) {
      generation++
      cachedOverride = override
      cachedPath = null
      inflightProbe = null
    }
    if (cachedPath) return cachedPath
    if (inflightProbe) return inflightProbe
    const gen = generation
    const run = (async () => {
      const candidates = buildBinaryCandidates({
        binaryName,
        overridePath: override,
        env,
        platform,
        homedir: homedir ?? os.homedir(),
      })
      for (const candidate of candidates) {
        if (await checkCandidate(candidate)) {
          if (gen === generation) cachedPath = candidate
          return candidate
        }
      }
      return binaryName
    })()
    inflightProbe = run
    try {
      return await run
    } finally {
      if (inflightProbe === run) inflightProbe = null
    }
  }

  function invalidate(failedPath) {
    if (!failedPath || cachedPath === failedPath) {
      generation++
      cachedPath = null
      inflightProbe = null
    }
  }

  async function isFound() {
    const resolved = await resolve()
    if (resolved !== binaryName) return true
    return checkCandidate(resolved)
  }

  return { resolve, invalidate, isFound }
}

export function parseWindowsCmdWrapper(cmdPath, content, pathMod = path) {
  if (typeof cmdPath !== 'string' || !cmdPath || cmdPath.includes('\0') ||
      typeof content !== 'string' || !content || content.includes('\0')) return null
  const match = /"%(?:~dp0|dp0%)[/\\]([^"%*\r\n\0]+?\.(?:c|m)?js)"\s+%\*/i.exec(content)
  if (!match || /[\u0000-\u001f\u007f]/.test(match[1])) return null
  const normalizedRel = pathMod === path.win32 ? match[1].replace(/\//g, '\\') : match[1].replace(/\\/g, '/')
  const cmdDir = pathMod.dirname(pathMod.resolve(cmdPath))
  const entryPath = pathMod.resolve(cmdDir, normalizedRel)
  const parentDir = pathMod.dirname(cmdDir)
  const allowedRoot = pathMod.basename(cmdDir).toLowerCase() === 'bin' && parentDir !== pathMod.dirname(parentDir)
    ? parentDir
    : cmdDir
  const rel = pathMod.relative(allowedRoot, entryPath)
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${pathMod.sep}`) || pathMod.isAbsolute(rel)) return null
  return entryPath
}

export async function resolveWindowsCmdScript(cmdPath, {
  errorCode = 'CLI_SPAWN_FAILED',
  errorMessage = 'CLI process unavailable',
} = {}) {
  let entryPath
  try {
    const info = await stat(cmdPath)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CMD_WRAPPER_BYTES) throw cliError(errorCode, errorMessage)
    const content = await readFile(cmdPath, 'utf8')
    entryPath = parseWindowsCmdWrapper(cmdPath, content)
    if (!entryPath) throw cliError(errorCode, errorMessage)
    const targetInfo = await stat(entryPath)
    if (!targetInfo.isFile()) throw cliError(errorCode, errorMessage)
  } catch {
    throw cliError(errorCode, errorMessage)
  }
  return entryPath
}

function spawnSafeChild(command, args, {
  signal,
  errorCodePrefix = 'CLI',
  errorMessage = 'CLI process unavailable',
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
} = {}) {
  const spawnFailed = `${errorCodePrefix}_SPAWN_FAILED`
  const maxBuffer = `${errorCodePrefix}_MAXBUFFER`
  const streamFailed = `${errorCodePrefix}_STREAM_FAILED`
  const exitFailed = `${errorCodePrefix}_EXIT_FAILED`

  if (signal?.aborted) return Promise.reject(cliError('ABORT_ERR', errorMessage))

  return new Promise((resolve, reject) => {
    let child
    try {
      // No shell and no signal option: Node's signal handling would kill the wrapper.
      child = childProcess.spawn(command, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch {
      reject(cliError(spawnFailed, errorMessage))
      return
    }

    let failure = null, bytes = 0, stdout = []
    const fail = code => {
      if (failure === null) failure = code
      stdout = []
    }
    const collect = isStdout => chunk => {
      if (failure !== null) return
      bytes += chunk.length
      if (bytes > maxOutputBytes) {
        fail(maxBuffer)
        return
      }
      if (isStdout) stdout.push(chunk)
    }
    const onAbort = () => fail('ABORT_ERR')
    child.on('error', () => fail(spawnFailed))
    child.stdout.on('data', collect(true))
    child.stderr.on('data', collect(false))
    child.stdout.on('error', () => fail(streamFailed))
    child.stderr.on('error', () => fail(streamFailed))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) onAbort()
      if (failure !== null) return reject(cliError(failure, errorMessage))
      if (code !== 0 || exitSignal !== null) return reject(cliError(exitFailed, errorMessage))
      resolve(Buffer.concat(stdout).toString('utf8'))
    })
  })
}

export function runCliProcess(command, args, {
  signal,
  errorCodePrefix = 'CLI',
  errorMessage = 'CLI process unavailable',
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
} = {}) {
  const spawnFailed = `${errorCodePrefix}_SPAWN_FAILED`
  if (signal?.aborted) return Promise.reject(cliError('ABORT_ERR', errorMessage))
  if (typeof command !== 'string' || !command || command.includes('\0')) {
    return Promise.reject(cliError(spawnFailed, errorMessage))
  }
  if (/\.cmd$/i.test(command)) {
    return (async () => {
      let entryScript
      try {
        entryScript = await resolveWindowsCmdScript(command, { errorCode: spawnFailed, errorMessage })
      } catch {
        throw cliError(signal?.aborted ? 'ABORT_ERR' : spawnFailed, errorMessage)
      }
      if (signal?.aborted) throw cliError('ABORT_ERR', errorMessage)
      return await spawnSafeChild(process.execPath, [entryScript, ...args], { signal, errorCodePrefix, errorMessage, maxOutputBytes })
    })()
  }
  return spawnSafeChild(command, args, { signal, errorCodePrefix, errorMessage, maxOutputBytes })
}
