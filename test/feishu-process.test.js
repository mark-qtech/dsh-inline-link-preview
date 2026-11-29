import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { getEventListeners } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { runFeishuProcess } from '../feishu-process.js'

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
