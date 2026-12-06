import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { getEventListeners } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseWindowsCmdWrapper, runFeishuProcess } from '../feishu-process.js'

const LIMIT = 2 * 1024 * 1024
const turn = () => new Promise(resolve => setImmediate(resolve))

// Observe only processes created by these tests. Never send signals to them: each
// fixture exits naturally after a short, bounded interval even if an assertion fails.
function observeSpawn(t, { onSpawn } = {}) {
  const original = childProcess.spawn
  const state = { child: null, closed: false, exits: 0, bytes: 0, text: '', killCalls: 0 }
  const ready = Promise.withResolvers(), overflow = Promise.withResolvers()
  childProcess.spawn = (...args) => {
    const child = original(...args)
    state.args = args
    state.child = child
    const originalKill = child.kill.bind(child)
    child.kill = (...killArgs) => { state.killCalls++; return originalKill(...killArgs) }
    const observe = chunk => {
      state.bytes += chunk.length
      state.text = (state.text + chunk.toString('utf8')).slice(-1024)
      if (state.text.includes('NATIVE_READY')) ready.resolve()
      if (state.bytes > LIMIT) overflow.resolve()
    }
    child.stdout?.on('data', observe)
    child.stderr?.on('data', observe)
    child.once('exit', () => { state.exits++ })
    child.once('close', () => { state.closed = true })
    onSpawn?.(child)
    return child
  }
  syncBuiltinESMExports()
  t.after(() => { childProcess.spawn = original; syncBuiltinESMExports() })
  return { state, ready: ready.promise, overflow: overflow.promise }
}

function outcome(promise) {
  return promise.then(value => ({ value }), error => ({ error }))
}

function assertSafeError(error, code) {
  assert.equal(error.code, code)
  assert.equal(error.message, 'Feishu process unavailable')
  assert.equal(error.stdout, undefined)
  assert.equal(error.stderr, undefined)
  assert.equal(error.cause, undefined)
  assert.ok(!JSON.stringify(error).includes('SECRET'))
  assert.ok(!error.stack.includes('SECRET'))
}

test('successful UTF-8 stdout is unchanged, arguments are literal, and shell is disabled', async t => {
  const observed = observeSpawn(t)
  const expected = '进度\n{"ok":true,"data":{"title":"飞书 😀"}}\n'
  const script = `const b = Buffer.from(${JSON.stringify(expected)}); process.stdout.write(b.subarray(0, 2)); process.stdout.write(b.subarray(2)); process.stderr.write('info');`
  const value = await runFeishuProcess(process.execPath, ['-e', script, 'literal; $(SECRET)'])
  assert.equal(value, expected)
  assert.equal(JSON.parse(value.slice(value.indexOf('{'))).data.title, '飞书 😀')
  assert.equal(observed.state.args[1][2], 'literal; $(SECRET)')
  assert.equal(observed.state.args[2].shell, false)
  assert.equal(observed.state.args[2].signal, undefined)
  assert.equal(observed.state.args[2].env, process.env)
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
})

test('stdout plus stderr accepts exactly 2 MiB in total', async () => {
  const script = `process.stdout.write('x'.repeat(${LIMIT - 4})); process.stderr.write('info')`
  const value = await runFeishuProcess(process.execPath, ['-e', script])
  assert.equal(Buffer.byteLength(value), LIMIT - 4)
  assert.equal(value, 'x'.repeat(LIMIT - 4))
})

test('combined overflow discards output but drains until natural close', { timeout: 5000 }, async t => {
  const observed = observeSpawn(t)
  const script = `process.stderr.write('SECRET'); process.stdout.write('x'.repeat(${LIMIT})); setTimeout(() => process.stdout.write('DRAINED'), 350)`
  const result = outcome(runFeishuProcess(process.execPath, ['-e', script]))
  let settled = false
  result.then(() => { settled = true })
  await observed.overflow
  await turn()
  assert.equal(settled, false, 'overflow must not release the physical slot')
  assert.equal(observed.state.closed, false)
  const { error } = await result
  assertSafeError(error, 'FEISHU_MAXBUFFER')
  assert.equal(observed.state.closed, true)
  assert.ok(observed.state.text.includes('DRAINED'), 'must continue draining after overflow')
  assert.equal(observed.state.killCalls, 0)
})

test('abort leaves synchronous wrapper and native grandchild alive until natural close', { timeout: 5000 }, async t => {
  const observed = observeSpawn(t)
  const controller = new AbortController()
  const native = `process.stdout.write('NATIVE_READY SECRET\\n'); setTimeout(() => { process.stdout.write('x'.repeat(${LIMIT + 128})); process.stdout.write('NATIVE_DONE\\n') }, 450)`
  const wrapper = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(native)}], {stdio:'inherit'}); process.stdout.write('WRAPPER_DONE\\n')`
  const result = outcome(runFeishuProcess(process.execPath, ['-e', wrapper], { signal: controller.signal }))
  let settled = false
  result.then(() => { settled = true })
  await observed.ready
  controller.abort(new Error('SECRET abort reason'))
  await turn()
  assert.equal(settled, false)
  assert.equal(observed.state.closed, false)
  assert.equal(observed.state.child.killed, false)
  const { error } = await result
  assertSafeError(error, 'ABORT_ERR')
  assert.equal(error.name, 'AbortError')
  assert.equal(observed.state.closed, true)
  assert.ok(observed.state.bytes > LIMIT, 'continue draining after cancellation')
  assert.ok(observed.state.text.includes('NATIVE_DONE'))
  assert.ok(observed.state.text.includes('WRAPPER_DONE'))
  assert.equal(observed.state.killCalls, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('pre-aborted signal never starts a process or exposes its reason', async t => {
  const observed = observeSpawn(t)
  const controller = new AbortController()
  controller.abort(new Error('SECRET reason'))
  const { error } = await outcome(runFeishuProcess(process.execPath, ['-e', ''], { signal: controller.signal }))
  assertSafeError(error, 'ABORT_ERR')
  assert.equal(observed.state.child, null)
})

test('abort during spawn is noticed, does not kill and still waits for close', { timeout: 5000 }, async t => {
  const controller = new AbortController()
  const observed = observeSpawn(t, { onSpawn: () => controller.abort(new Error('SECRET')) })
  const result = outcome(runFeishuProcess(process.execPath, ['-e', "setTimeout(() => process.stdout.write('done'), 200)"], { signal: controller.signal }))
  let settled = false
  result.then(() => { settled = true })
  await turn()
  assert.equal(settled, false)
  assert.equal(observed.state.closed, false)
  const { error } = await result
  assertSafeError(error, 'ABORT_ERR')
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('abort after exit but before close invalidates stdout exactly once', { timeout: 5000 }, async t => {
  const controller = new AbortController()
  const observed = observeSpawn(t, { onSpawn: child => child.once('exit', () => controller.abort()) })
  const result = outcome(runFeishuProcess(process.execPath, ['-e', "process.stdout.write('{\\\"ok\\\":true}')"], { signal: controller.signal }))
  const { error } = await result
  assertSafeError(error, 'ABORT_ERR')
  assert.equal(observed.state.exits, 1)
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.text, '{"ok":true}')
  assert.equal(observed.state.killCalls, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('a nonzero exit rejects even when stdout contains valid success JSON', async t => {
  const observed = observeSpawn(t)
  const result = await outcome(runFeishuProcess(process.execPath, ['-e', `process.stdout.write('{"ok":true,"data":{"title":"SECRET"}}'); process.stderr.write('SECRET'); process.exitCode = 3`]))
  assertSafeError(result.error, 'FEISHU_EXIT_FAILED')
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
})

test('asynchronous spawn errors reject only on close, without exposing paths', async t => {
  const observed = observeSpawn(t)
  const result = await outcome(runFeishuProcess('/definitely-missing-SECRET/cli', []))
  assertSafeError(result.error, 'FEISHU_SPAWN_FAILED')
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
})

test('abort racing an asynchronous spawn error settles only after close', async t => {
  const controller = new AbortController()
  const observed = observeSpawn(t, { onSpawn: () => controller.abort() })
  const result = await outcome(runFeishuProcess('/definitely-missing-SECRET/cli', [], { signal: controller.signal }))
  assertSafeError(result.error, 'ABORT_ERR')
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('stream errors are sanitized and hold the slot until close', { timeout: 5000 }, async t => {
  const observed = observeSpawn(t)
  const result = outcome(runFeishuProcess(process.execPath, ['-e', "setTimeout(() => process.stdout.write('done'), 200)"]))
  let settled = false
  result.then(() => { settled = true })
  observed.state.child.stdout.emit('error', new Error('SECRET stream error'))
  await turn()
  assert.equal(settled, false)
  assert.equal(observed.state.closed, false)
  const { error } = await result
  assertSafeError(error, 'FEISHU_STREAM_FAILED')
  assert.equal(observed.state.closed, true)
  assert.equal(observed.state.killCalls, 0)
})

test('synchronous spawn errors are sanitized and cannot start a child', async () => {
  const result = await outcome(runFeishuProcess('bad\0SECRET', []))
  assertSafeError(result.error, 'FEISHU_SPAWN_FAILED')
})

test('abort after a successful close does not change the result or leak listeners', async t => {
  const observed = observeSpawn(t)
  const controller = new AbortController()
  const value = await runFeishuProcess(process.execPath, ['-e', "process.stdout.write('complete')"], { signal: controller.signal })
  assert.equal(value, 'complete')
  assert.equal(observed.state.closed, true)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  controller.abort()
  assert.equal(value, 'complete')
  assert.equal(observed.state.killCalls, 0)
})

test('parseWindowsCmdWrapper validates npm/pnpm shims and rejects traversal or unsafe targets', () => {
  assert.equal(
    parseWindowsCmdWrapper(
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd',
      '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@larksuite\\cli\\bin\\lark-cli.js" %*\r\n)',
      path.win32,
    ),
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@larksuite\\cli\\bin\\lark-cli.js',
  )
  assert.equal(
    parseWindowsCmdWrapper(
      'C:\\Users\\alice\\.pnpm-global\\bin\\lark-cli.cmd',
      '"%dp0%\\..\\5\\node_modules\\@larksuite\\cli\\bin\\lark-cli.mjs" %*\r\n',
      path.win32,
    ),
    'C:\\Users\\alice\\.pnpm-global\\5\\node_modules\\@larksuite\\cli\\bin\\lark-cli.mjs',
  )

  for (const [cmdPath, content] of [
    ['C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd', '"%dp0%\\..\\evil.js" %*'],
    ['C:\\Users\\alice\\.pnpm-global\\bin\\lark-cli.cmd', '"%dp0%\\..\\..\\evil.js" %*'],
    ['C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd', '"%dp0%\\lark-cli.exe" %*'],
    ['C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd', '"%dp0%\\node_modules\\cli\\bin.js"'],
    ['C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd', '"%dp0%\\bad\u0000.js" %*'],
    ['', '"%dp0%\\cli.js" %*'],
  ]) {
    assert.equal(parseWindowsCmdWrapper(cmdPath, content, path.win32), null, content)
  }
})

test('runFeishuProcess safely resolves .cmd wrappers and launches process.execPath with shell: false', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'feishu-cmd-test-'))
  t.after(() => rm(tmpDir, { recursive: true, force: true }))
  const entryDir = path.join(tmpDir, 'node_modules', 'cli')
  await mkdir(entryDir, { recursive: true })
  const entryJs = path.join(entryDir, 'entry.cjs')
  await writeFile(entryJs, "process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }))\n", 'utf8')
  const cmdShim = path.join(tmpDir, 'lark-cli.cmd')
  await writeFile(cmdShim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\cli\\entry.cjs" %*\r\n', 'utf8')

  const observed = observeSpawn(t)
  const output = await runFeishuProcess(cmdShim, ['--format', 'literal; $(SECRET)'])
  assert.deepEqual(JSON.parse(output), { ok: true, argv: ['--format', 'literal; $(SECRET)'] })
  assert.equal(observed.state.args[0], process.execPath)
  assert.deepEqual(observed.state.args[1], [entryJs, '--format', 'literal; $(SECRET)'])
  assert.equal(observed.state.args[2].shell, false)

  const evilShim = path.join(tmpDir, 'evil.cmd')
  await writeFile(evilShim, '"%dp0%\\..\\escape.js" %*\r\n', 'utf8')
  const missingTargetShim = path.join(tmpDir, 'missing-target.cmd')
  await writeFile(missingTargetShim, '"%dp0%\\node_modules\\cli\\missing.js" %*\r\n', 'utf8')
  for (const bad of [evilShim, missingTargetShim, path.join(tmpDir, 'nonexistent.cmd')]) {
    const res = await outcome(runFeishuProcess(bad, ['--version']))
    assertSafeError(res.error, 'FEISHU_SPAWN_FAILED')
  }
})

