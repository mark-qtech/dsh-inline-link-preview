import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_CMD_WRAPPER_BYTES = 16 * 1024

function processError(code) {
  // Do not include command, arguments, output, AbortSignal.reason or OS error details.
  const error = new Error('Feishu process unavailable')
  error.code = code
  if (code === 'ABORT_ERR') error.name = 'AbortError'
  return error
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

export async function resolveWindowsCmdScript(cmdPath) {
  let entryPath
  try {
    const info = await stat(cmdPath)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CMD_WRAPPER_BYTES) throw processError('FEISHU_SPAWN_FAILED')
    const content = await readFile(cmdPath, 'utf8')
    entryPath = parseWindowsCmdWrapper(cmdPath, content)
    if (!entryPath) throw processError('FEISHU_SPAWN_FAILED')
    const targetInfo = await stat(entryPath)
    if (!targetInfo.isFile()) throw processError('FEISHU_SPAWN_FAILED')
  } catch {
    throw processError('FEISHU_SPAWN_FAILED')
  }
  return entryPath
}

function spawnFeishuChild(command, args, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(processError('ABORT_ERR'))

  return new Promise((resolve, reject) => {
    let child
    try {
      // No shell and no signal option: Node's signal handling would kill the wrapper.
      child = spawn(command, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch {
      reject(processError('FEISHU_SPAWN_FAILED'))
      return
    }

    let failure = null, bytes = 0, stdout = []
    const fail = code => {
      if (failure === null) failure = code
      stdout = [] // Release any buffered response after it becomes untrusted.
    }
    const collect = isStdout => chunk => {
      // Keep the pipes flowing even after abort, timeout or overflow: otherwise
      // backpressure could prevent the wrapper and its native child from exiting.
      if (failure !== null) return
      bytes += chunk.length
      if (bytes > MAX_OUTPUT_BYTES) {
        fail('FEISHU_MAXBUFFER')
        return
      }
      if (isStdout) stdout.push(chunk)
    }
    const onAbort = () => fail('ABORT_ERR')
    child.on('error', () => fail('FEISHU_SPAWN_FAILED'))
    child.stdout.on('data', collect(true))
    child.stderr.on('data', collect(false))
    child.stdout.on('error', () => fail('FEISHU_STREAM_FAILED'))
    child.stderr.on('error', () => fail('FEISHU_STREAM_FAILED'))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) onAbort()
      if (failure !== null) return reject(processError(failure))
      // Never accept even apparently successful JSON from an abnormal exit.
      if (code !== 0 || exitSignal !== null) return reject(processError('FEISHU_EXIT_FAILED'))
      resolve(Buffer.concat(stdout).toString('utf8'))
    })
  })
}

// The lark-cli Node wrapper synchronously waits for its native child. Killing that
// wrapper can orphan the native process, so cancellation and deadlines invalidate
// output but intentionally do not terminate it. The caller must keep its physical
// slot occupied until this promise settles, and separately release subscribers.
// The caller supplies its deadline through signal; this helper has no timer.
export function runFeishuProcess(command, args, { signal } = {}) {
  if (signal?.aborted) return Promise.reject(processError('ABORT_ERR'))
  if (typeof command !== 'string' || !command || command.includes('\0')) {
    return Promise.reject(processError('FEISHU_SPAWN_FAILED'))
  }
  if (/\.cmd$/i.test(command)) {
    return (async () => {
      let entryScript
      try {
        entryScript = await resolveWindowsCmdScript(command)
      } catch {
        throw processError(signal?.aborted ? 'ABORT_ERR' : 'FEISHU_SPAWN_FAILED')
      }
      if (signal?.aborted) throw processError('ABORT_ERR')
      return await spawnFeishuChild(process.execPath, [entryScript, ...args], { signal })
    })()
  }
  return spawnFeishuChild(command, args, { signal })
}
