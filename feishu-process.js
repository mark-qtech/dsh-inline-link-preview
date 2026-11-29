import { spawn } from 'node:child_process'

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024

function processError(code) {
  // Do not include command, arguments, output, AbortSignal.reason or OS error details.
  const error = new Error('Feishu process unavailable')
  error.code = code
  if (code === 'ABORT_ERR') error.name = 'AbortError'
  return error
}

// The lark-cli Node wrapper synchronously waits for its native child. Killing that
// wrapper can orphan the native process, so cancellation and deadlines invalidate
// output but intentionally do not terminate it. The caller must keep its physical
// slot occupied until this promise settles, and separately release subscribers.
// The caller supplies its deadline through signal; this helper has no timer.
export function runFeishuProcess(command, args, { signal } = {}) {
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
