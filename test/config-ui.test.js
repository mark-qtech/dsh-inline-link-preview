import assert from 'node:assert/strict'
import test from 'node:test'
import { createDnsConfigController, createDnsConfigModel } from '../config-ui.js'

const m = createDnsConfigModel()
const form = (value, revision = 1, mutate = async () => true, writable = true) => ({
  state: { status: 'ready', writable, value: { cloudflareDnsFallback: value }, revision }, mutate,
})
const snap = (value, revision = 1, writable = true) => m.readSnapshot(form(value, revision, async () => true, writable))

function edited(value, draft, revision = 1) {
  const snapshot = snap(value, revision)
  return { snapshot, state: m.edit(m.initial(snapshot), snapshot, draft) }
}

test('reads only a validated ready Host value; never defaults unknown state to off', () => {
  for (const input of [undefined, null, {}, { state: { status: 'unavailable' } },
    { state: { status: 'ready', value: {}, revision: 1, writable: true } },
    { state: { status: 'ready', value: { cloudflareDnsFallback: 'false' }, revision: 1, writable: true } },
    { state: { status: 'ready', value: { cloudflareDnsFallback: false }, writable: true } },
    { state: { status: 'ready', value: { cloudflareDnsFallback: false }, revision: Infinity, writable: true } }]) {
    assert.equal(m.readSnapshot(input).kind, 'unavailable')
    assert.equal(m.initial(m.readSnapshot(input)).draft, undefined)
  }
  assert.deepEqual(m.readSnapshot({ state: { status: 'loading', value: { cloudflareDnsFallback: false } } }), { kind: 'loading' })
  assert.deepEqual(m.readSnapshot(form(false, 0)), { kind: 'ready', value: false, revision: 0, writable: true })
  assert.deepEqual(m.readSnapshot(form(true, 4)), { kind: 'ready', value: true, revision: 4, writable: true })
  const missingMutate = { state: form(false).state }
  assert.equal(m.readSnapshot(missingMutate).writable, false)
})

test('draft is independent, strictly boolean, and no write happens before explicit save', () => {
  let writes = 0
  const f = form(false, 10, async () => { writes++; return true })
  const snapshot = m.readSnapshot(f)
  const before = m.initial(snapshot)
  assert.equal(m.request(before, snapshot), null)
  assert.equal(m.edit(before, snapshot, 'true'), before)
  const next = m.edit(before, snapshot, true)
  assert.equal(next.draft, true)
  assert.equal(next.baseValue, false)
  assert.equal(next.baseRevision, 10)
  assert.equal(f.state.value.cloudflareDnsFallback, false)
  assert.equal(writes, 0)
  assert.equal(m.canSave(next, snapshot), true)
  assert.equal(m.edit(next, snapshot, false).draft, false)
  assert.equal(m.canSave(m.edit(next, snapshot, false), snapshot), false)
})

test('off is an explicit set false, never unset, fenced by the read revision', async () => {
  const { snapshot, state } = edited(true, false, 17)
  const operation = m.request(state, snapshot)
  assert.deepEqual(operation, { ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: false }], revision: 17 })
  let received
  assert.equal(await m.perform(form(true, 17, async (ops, revision) => { received = { ops, revision }; return true }), operation), true)
  assert.deepEqual(received, operation)
})

test('only literal true is acceptance; false, throws and missing form are not confirmed', async () => {
  const { snapshot, state } = edited(false, true)
  const operation = m.request(state, snapshot)
  for (const result of [false, undefined, null, 1, 'true']) {
    assert.equal(await m.perform(form(false, 1, async () => result), operation), false)
  }
  assert.equal(await m.perform(form(false, 1, async () => { throw new Error('connection lost') }), operation), false)
  assert.equal(await m.perform(undefined, operation), false)
  assert.equal(await m.perform({}, operation), false)
  assert.equal(await m.perform(form(false), null), false)
  assert.equal(await m.perform(form(false), operation), true)
})

test('failure or uncertain transport preserves the draft and presents an unconfirmed outcome', async () => {
  for (const mutate of [async () => false, async () => { throw new Error('response lost') }]) {
    const f = form(false, 8, mutate)
    const snapshot = m.readSnapshot(f)
    const draft = m.edit(m.initial(snapshot), snapshot, true)
    const pending = m.begin(draft, snapshot)
    assert.equal(pending.phase, 'saving')
    assert.equal(m.canEdit(pending, snapshot), false)
    assert.equal(m.canSave(pending, snapshot), false)
    const accepted = await m.perform(f, m.request(draft, snapshot))
    const failed = m.finish(pending, snapshot, accepted)
    assert.equal(failed.notice, 'notConfirmed')
    assert.equal(failed.draft, true)
    assert.equal(failed.baseValue, false)
    assert.equal(failed.baseRevision, 8)
    assert.equal(m.canSave(failed, snapshot), false)
    assert.equal(m.canSave(m.keepDraft(failed, snapshot), snapshot), true)
  }
})

test('an accepted write waits for a matching Host read before saved is announced', async () => {
  const { snapshot, state } = edited(false, true, 4)
  const pending = m.begin(state, snapshot)
  assert.equal(m.request(pending, snapshot), null)
  const confirming = m.finish(pending, snapshot, true)
  assert.equal(confirming.phase, 'confirming')
  assert.notEqual(confirming.notice, 'saved')
  assert.equal(m.canSave(confirming, snapshot), false)
  assert.equal(m.sync(confirming, { kind: 'loading' }), confirming)
  const accepted = m.sync(confirming, snap(true, 5))
  assert.equal(accepted.phase, 'idle')
  assert.equal(accepted.notice, 'saved')
  assert.equal(accepted.baseRevision, 5)
  assert.equal(accepted.draft, true)
  assert.equal(m.canSave(accepted, snap(true, 5)), false)
})

test('a same or older revision is not proof of the accepted value', () => {
  const { snapshot, state } = edited(false, true, 4)
  const pending = m.begin(state, snapshot)
  for (const revision of [4, 3]) {
    const result = m.finish(pending, snap(true, revision), true)
    assert.notEqual(result.notice, 'saved')
    assert.equal(result.draft, true)
    assert.equal(m.conflict(result, snap(true, revision)), true)
  }
})

test('new revision while editing blocks the old write until explicit acknowledgement', () => {
  const { snapshot, state } = edited(false, true, 11)
  const other = snap(false, 12)
  assert.equal(m.conflict(m.sync(state, other), other), true)
  assert.equal(m.canEdit(state, other), false)
  assert.equal(m.request(state, other), null)
  assert.equal(state.draft, true)
  const rebased = m.keepDraft(state, other)
  assert.equal(rebased.draft, true)
  assert.equal(rebased.baseRevision, 12)
  assert.deepEqual(m.request(rebased, other), {
    ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: true }], revision: 12,
  })
  assert.equal(m.request(state, snapshot).revision, 11)
})

test('concurrent Host update equal to draft still needs acknowledgement and does not claim a save', () => {
  const { state } = edited(false, true, 1)
  const other = snap(true, 2)
  assert.equal(m.conflict(state, other), true)
  assert.equal(m.request(state, other), null)
  const acknowledged = m.keepDraft(state, other)
  assert.equal(acknowledged.draft, true)
  assert.equal(acknowledged.baseValue, true)
  assert.equal(acknowledged.notice, undefined)
  assert.equal(m.request(acknowledged, other), null)
})

test('revision conflict during a pending write preserves the draft and uses the old fence', async () => {
  let resolveWrite, seen
  const f = form(false, 20, (ops, revision) => {
    seen = { ops, revision }
    return new Promise(resolve => { resolveWrite = resolve })
  })
  const before = m.readSnapshot(f)
  const draft = m.edit(m.initial(before), before, true)
  const op = m.request(draft, before)
  const pending = m.begin(draft, before)
  const write = m.perform(f, op)
  const newer = snap(false, 21)
  assert.equal(m.sync(pending, newer), pending)
  assert.equal(m.request(pending, newer), null)
  resolveWrite(false)
  const failed = m.finish(pending, newer, await write)
  assert.equal(seen.revision, 20)
  assert.equal(failed.notice, 'notConfirmed')
  assert.equal(failed.draft, true)
  assert.equal(failed.baseRevision, 20)
  assert.equal(m.conflict(failed, newer), true)
  assert.equal(m.request(failed, newer), null)
  const rechecked = m.keepDraft(failed, newer)
  assert.equal(m.request(rechecked, newer).revision, 21)
})

test('an accepted write overtaken by another revision does not erase the draft', () => {
  const { snapshot, state } = edited(false, true, 100)
  const pending = m.begin(state, snapshot)
  const overwritten = snap(false, 102)
  const result = m.finish(pending, overwritten, true)
  assert.equal(result.phase, 'idle')
  assert.equal(result.draft, true)
  assert.equal(result.notice, 'notConfirmed')
  assert.equal(result.uncertain, true)
  assert.equal(m.conflict(result, overwritten), true)
})

test('loading, unavailable, and read-only transitions preserve drafts without making writes', () => {
  const { snapshot, state } = edited(false, true, 9)
  for (const hidden of [{ kind: 'loading' }, { kind: 'unavailable' }]) {
    assert.equal(m.sync(state, hidden), state)
    assert.equal(m.request(state, hidden), null)
    assert.equal(m.edit(state, hidden, false), state)
  }
  const readonly = snap(false, 9, false)
  assert.equal(m.canEdit(state, readonly), false)
  assert.equal(m.request(state, readonly), null)
  assert.equal(m.sync(state, readonly).draft, true)
  assert.equal(m.sync(state, snapshot).draft, true)
})

test('clean values follow the Host; a same-revision value inconsistency is not overwritten', () => {
  const start = snap(false, 1)
  const clean = m.initial(start)
  const changed = m.sync(clean, snap(true, 2))
  assert.equal(changed.draft, true)
  assert.equal(changed.baseRevision, 2)
  const draft = m.edit(clean, start, true)
  assert.equal(m.conflict(draft, snap(true, 1)), true)
  assert.equal(m.request(draft, snap(true, 1)), null)
})

function clock() {
  let now = 0, next = 0
  const timers = new Map()
  return {
    schedule(callback, delay) {
      const id = ++next
      timers.set(id, { callback, at: now + delay })
      return id
    },
    cancel(id) { timers.delete(id) },
    tick(ms) {
      now += ms
      for (;;) {
        const due = [...timers.entries()].filter(([, item]) => item.at <= now).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        due[1].callback()
      }
    },
    pending() { return timers.size },
    callbacks() { return [...timers.values()].map(item => item.callback) },
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function controller(getForm, time, onChange) {
  return createDnsConfigController({ getForm, onChange, schedule: time.schedule, cancel: time.cancel })
}

test('summary with no usable form is neutral instead of reporting off or failure', () => {
  assert.equal(m.summaryKey(undefined), 'summaryDescription')
  assert.equal(m.summaryKey({ state: { status: 'loading' } }), 'summaryDescription')
  assert.equal(m.summaryKey({ state: { status: 'unavailable' } }), 'summaryDescription')
  assert.equal(m.summaryKey(form(false)), 'summaryOff')
  assert.equal(m.summaryKey(form(true)), 'summaryOn')
})

test('draft messaging distinguishes never submitted from submitted but unconfirmed', () => {
  const { snapshot, state } = edited(false, true, 6)
  assert.equal(m.draftKey(state), 'unsaved')
  const pending = m.begin(state, snapshot)
  assert.equal(m.draftKey(pending), 'draftUnconfirmed')
  const uncertain = m.finish(pending, snapshot, false)
  assert.equal(m.draftKey(uncertain), 'draftUnconfirmed')
  const rechecked = m.keepDraft(uncertain, snapshot)
  assert.equal(m.draftKey(rechecked), 'draftUnconfirmed')
  const reset = m.discard(uncertain, snapshot)
  assert.equal(m.draftKey(reset), undefined)
  const completed = m.finish(pending, snap(true, 7), true)
  assert.equal(completed.notice, 'saved')
  assert.equal(completed.submitted, false)
  assert.equal(m.draftKey(completed), undefined)
})

test('discard conflict uses the last read snapshot locally even while read-only', () => {
  const { state } = edited(false, true, 1)
  for (const writable of [true, false]) {
    const next = snap(false, 2, writable)
    assert.equal(m.conflict(state, next), true)
    const reset = m.discard(state, next)
    assert.equal(reset.draft, false)
    assert.equal(reset.baseRevision, 2)
    assert.equal(m.dirty(reset), false)
    assert.equal(m.request(reset, next), null)
  }
  assert.equal(m.discard(state, { kind: 'loading' }), state)
})

test('unresolved mutation times out without permitting stacked retries', async () => {
  const time = clock(), wait = deferred(), calls = []
  let current = form(false, 1, (ops, revision) => { calls.push({ ops, revision }); return wait.promise })
  const c = controller(() => current, time)
  c.edit(true)
  assert.equal(c.save(), true)
  assert.equal(c.save(), false)
  time.tick(9_999)
  assert.equal(c.getState().phase, 'saving')
  time.tick(1)
  assert.equal(c.getState().phase, 'idle')
  assert.equal(c.getState().notice, 'notConfirmed')
  assert.equal(c.getState().draft, true)
  assert.equal(c.getState().pendingUnknown, true)
  c.keepDraft()
  assert.equal(c.getState().uncertain, true)
  assert.equal(c.save(), false)
  current = form(false, 2, current.mutate)
  c.observe()
  assert.equal(c.save(), false)
  assert.equal(calls.length, 1)
  c.discard()
  assert.equal(c.getState().draft, false)
  assert.equal(c.getState().pendingUnknown, true)
  c.edit(true)
  assert.equal(c.getState().draft, false)
  wait.resolve(true)
  await flush()
  assert.equal(c.getState().notice, 'notConfirmed')
  assert.equal(c.getState().pendingUnknown, false)
  assert.equal(c.getState().uncertain, true)
  assert.equal(calls.length, 1)
  c.dispose()
})

test('late outcomes never declare success, and retry uses the latest acknowledged revision', async () => {
  for (const lateValue of [true, false, 'reject']) {
    const time = clock(), wait = deferred(), calls = []
    let current = form(false, 3, (ops, revision) => { calls.push({ ops, revision }); return wait.promise })
    const c = controller(() => current, time)
    c.edit(true)
    c.save()
    time.tick(10_000)
    current = form(false, 4, async (ops, revision) => { calls.push({ ops, revision }); return false })
    c.observe()
    assert.equal(c.save(), false)
    if (lateValue === 'reject') wait.reject(new Error('offline transport failed'))
    else wait.resolve(lateValue)
    await flush()
    assert.equal(c.getState().pendingUnknown, false)
    assert.equal(c.getState().notice, 'notConfirmed')
    assert.equal(c.save(), false)
    c.keepDraft()
    assert.equal(c.getState().draft, true)
    assert.equal(c.save(), true)
    await flush()
    assert.equal(calls.length, 2)
    assert.equal(calls[0].revision, 3)
    assert.equal(calls[1].revision, 4)
    assert.equal(c.getState().notice, 'notConfirmed')
    c.dispose()
  }
})

test('a callback starting a new attempt after late settlement does not lose its timer', async () => {
  const time = clock(), first = deferred(), second = deferred()
  let c, retry = false, current = form(false, 1, () => first.promise)
  c = controller(() => current, time, state => {
    if (retry && state.uncertain && !state.pendingUnknown && state.phase === 'idle') {
      retry = false
      c.keepDraft()
      c.save()
    }
  })
  c.edit(true)
  c.save()
  time.tick(10_000)
  current = form(false, 2, () => second.promise)
  retry = true
  first.resolve(false)
  await flush()
  assert.equal(c.getState().phase, 'saving')
  assert.equal(time.pending(), 1)
  time.tick(10_000)
  assert.equal(c.getState().pendingUnknown, true)
  second.resolve(false)
  await flush()
  c.dispose()
})

test('accepted write without an updated snapshot is bounded and remains unconfirmed', async () => {
  const time = clock(), calls = []
  const current = form(false, 7, async (ops, revision) => { calls.push({ ops, revision }); return true })
  const c = controller(() => current, time)
  c.edit(true)
  assert.equal(c.save(), true)
  await flush()
  assert.equal(c.getState().phase, 'confirming')
  time.tick(10_000)
  assert.equal(c.getState().phase, 'idle')
  assert.equal(c.getState().pendingUnknown, false)
  assert.equal(c.getState().notice, 'notConfirmed')
  assert.equal(c.getState().draft, true)
  assert.equal(c.save(), false)
  c.keepDraft()
  assert.equal(c.getState().baseRevision, 7)
  assert.equal(calls.length, 1)
  c.dispose()
})

test('settlement reads the latest committed form, not the submit-time snapshot', async () => {
  const time = clock(), wait = deferred()
  let current = form(false, 20, () => wait.promise)
  const c = controller(() => current, time)
  c.edit(true)
  c.save()
  current = form(true, 21)
  c.observe()
  wait.resolve(true)
  await flush()
  assert.equal(c.getState().notice, 'saved')
  assert.equal(c.getState().baseRevision, 21)
  assert.equal(time.pending(), 0)
  c.dispose()
})

test('stale timer cannot alter a later attempt; no retry happens automatically', async () => {
  const time = clock(), first = deferred(), second = deferred(), calls = []
  let current = form(false, 1, (ops, revision) => { calls.push({ ops, revision }); return first.promise })
  const c = controller(() => current, time)
  c.edit(true)
  c.save()
  const oldTimer = time.callbacks()[0]
  first.resolve(false)
  await flush()
  assert.equal(c.getState().notice, 'notConfirmed')
  current = form(false, 2, (ops, revision) => { calls.push({ ops, revision }); return second.promise })
  c.observe()
  c.keepDraft()
  assert.equal(c.save(), true)
  oldTimer()
  assert.equal(c.getState().phase, 'saving')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].revision, 2)
  second.resolve(false)
  await flush()
  assert.equal(c.getState().notice, 'notConfirmed')
  c.dispose()
})

test('disposing clears the timer and a late result cannot update an unmounted controller', async () => {
  const time = clock(), wait = deferred(), seen = []
  const current = form(false, 3, () => wait.promise)
  const c = controller(() => current, time, state => seen.push(state))
  c.edit(true)
  c.save()
  assert.equal(time.pending(), 1)
  const oldTimer = time.callbacks()[0]
  c.dispose()
  assert.equal(time.pending(), 0)
  const count = seen.length
  oldTimer()
  wait.resolve(true)
  await flush()
  assert.equal(seen.length, count)
  assert.equal(c.save(), false)
})

test('no form and read-only form cannot submit or acknowledge an unavailable value', () => {
  const time = clock()
  let current
  const c = controller(() => current, time)
  c.edit(true)
  assert.equal(c.save(), false)
  assert.equal(c.getState().draft, undefined)
  current = form(false, 8, async () => true, false)
  c.observe()
  c.edit(true)
  assert.equal(c.getState().draft, false)
  assert.equal(c.save(), false)
  c.dispose()
})

test('a stale last-read revision cannot overwrite a concurrent Host change', async () => {
  const time = clock(), calls = []
  let hostRevision = 2, hostValue = false
  const current = form(false, 1, async (ops, revision) => {
    calls.push(revision)
    if (revision !== hostRevision) return false
    hostValue = ops[0].value
    hostRevision += 1
    return true
  })
  const c = controller(() => current, time)
  c.edit(true)
  assert.equal(c.save(), true)
  await flush()
  assert.deepEqual(calls, [1])
  assert.equal(hostRevision, 2)
  assert.equal(hostValue, false)
  assert.equal(c.getState().notice, 'notConfirmed')
  c.dispose()
})
