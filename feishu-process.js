import {
  parseWindowsCmdWrapper,
  resolveWindowsCmdScript as resolveCmdScript,
  runCliProcess,
} from './cli-process.js'

export { parseWindowsCmdWrapper }

export function resolveWindowsCmdScript(cmdPath) {
  return resolveCmdScript(cmdPath, {
    errorCode: 'FEISHU_SPAWN_FAILED',
    errorMessage: 'Feishu process unavailable',
  })
}

// The lark-cli Node wrapper synchronously waits for its native child. Killing that
// wrapper can orphan the native process, so cancellation and deadlines invalidate
// output but intentionally do not terminate it. The caller must keep its physical
// slot occupied until this promise settles, and separately release subscribers.
export function runFeishuProcess(command, args, { signal } = {}) {
  return runCliProcess(command, args, {
    signal,
    errorCodePrefix: 'FEISHU',
    errorMessage: 'Feishu process unavailable',
  })
}
