import assert from 'node:assert/strict'
import test from 'node:test'
import { createDnsConfigController, createDnsConfigModel, createDnsConfigStore, createDnsConfigUi } from '../config-ui.js'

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

test('discard does not acknowledge a failed or pending submitted write', () => {
  const { snapshot, state } = edited(false, true, 6)
  const pending = m.begin(state, snapshot)
  for (const uncertain of [m.finish(pending, snapshot, false), m.timeout(pending, snapshot, true)]) {
    const reset = m.discard(uncertain, snapshot)
    assert.equal(reset.draft, false)
    assert.equal(reset.baseValue, false)
    assert.equal(reset.baseRevision, 6)
    assert.equal(reset.notice, 'notConfirmed')
    assert.equal(reset.uncertain, true)
    assert.equal(reset.pendingUnknown, uncertain.pendingUnknown)
    assert.equal(m.dirty(reset), false)
    assert.equal(m.canEdit(reset, snapshot), false)
    assert.equal(m.canSave(reset, snapshot), false)
    assert.equal(m.request(reset, snapshot), null)
    if (reset.pendingUnknown) {
      assert.equal(m.keepDraft(reset, snapshot).uncertain, true)
      const settled = m.settleUnknown(reset, snapshot)
      assert.equal(m.discard(settled, snapshot).uncertain, true)
      assert.equal(m.keepDraft(settled, snapshot).uncertain, false)
    } else {
      assert.equal(m.keepDraft(reset, snapshot).uncertain, false)
    }
  }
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

const hostState = (value, revision = 1, writable = true) => ({
  status: 'ready', writable, value: { cloudflareDnsFallback: value }, revision,
})

// This is a deliberately small test double for the shared form contract, not a
// React or DOM renderer. The store's subscription outlives page subscriptions.
function sharedForm(initial, mutate = async () => true) {
  let state = initial, providerDisposes = 0
  const listeners = new Set()
  return {
    getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate(ops, revision) { return mutate(ops, revision) },
    update(next) { state = next; for (const listener of [...listeners]) listener() },
    listenerCount: () => listeners.size,
    dispose() { providerDisposes++ },
    providerDisposes: () => providerDisposes,
  }
}

function storeFor(form, time = clock()) {
  return createDnsConfigStore({ form, schedule: time.schedule, cancel: time.cancel })
}

test('discard after false, throw, or rejection requires an explicit current-snapshot review', async () => {
  for (const result of ['false', 'throw', 'reject']) {
    const calls = []
    const f = sharedForm(hostState(false, 40), (ops, revision) => {
      calls.push({ ops, revision })
      if (result === 'throw') throw new Error('transport exception')
      if (result === 'reject') return Promise.reject(new Error('transport rejected'))
      return false
    })
    const store = storeFor(f)
    assert.equal(store.set(true), true)
    await flush()
    let view = store.getSnapshot()
    assert.equal(view.state.submitted, true)
    assert.equal(view.state.notice, 'notConfirmed')
    assert.equal(view.state.uncertain, true)
    assert.equal(view.state.pendingUnknown, false)
    // A failed response cannot prove that the Host did not apply the request.
    f.update(hostState(true, 41))
    assert.equal(store.getSnapshot().conflict, true)
    store.discard()
    view = store.getSnapshot()
    assert.equal(view.state.draft, true)
    assert.equal(view.state.baseRevision, 41)
    assert.equal(view.dirty, false)
    assert.equal(view.state.uncertain, true)
    assert.equal(view.state.notice, 'notConfirmed')
    assert.equal(view.editable, false)
    assert.equal(store.set(false, view.host, view.state.draft), false)
    assert.equal(store.save(), false)
    store.keepDraft() // Missing displayed facts must not clear uncertainty.
    assert.equal(store.getSnapshot().state.uncertain, true)
    assert.equal(calls.length, 1)

    // An old screen's acknowledgement cannot approve an unseen revision.
    const stale = view
    f.update(hostState(true, 42))
    assert.equal(store.review(stale.host, stale.state.draft), false)
    store.keepDraft(stale.host, stale.state.draft)
    view = store.getSnapshot()
    assert.equal(view.state.uncertain, true)
    assert.equal(view.editable, false)
    if (result === 'throw') store.keepDraft(view.host, view.state.draft)
    else assert.equal(store.review(view.host, view.state.draft), true)
    assert.equal(store.getSnapshot().state.uncertain, false)
    assert.equal(store.getSnapshot().state.notice, undefined)
    assert.equal(store.getSnapshot().editable, true)
    assert.equal(calls.length, 1)
    assert.equal(store.set(false), true)
    await flush()
    assert.deepEqual(calls, [
      { ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: true }], revision: 40 },
      { ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: false }], revision: 42 },
    ])
    store.dispose()
  }
})

test('discard before or after late settlement cannot bypass pending or uncertain barriers', async () => {
  for (const result of [true, false, 'reject']) {
    const time = clock(), wait = deferred(), calls = []
    const f = sharedForm(hostState(false, 8), (ops, revision) => {
      calls.push({ ops, revision })
      return wait.promise
    })
    const store = storeFor(f, time)
    assert.equal(store.set(true), true)
    time.tick(10_000)
    f.update(hostState(true, 9))
    store.discard()
    let view = store.getSnapshot()
    assert.equal(view.state.draft, true)
    assert.equal(view.state.pendingUnknown, true)
    assert.equal(view.state.uncertain, true)
    assert.equal(view.state.notice, 'notConfirmed')
    assert.equal(view.editable, false)
    store.keepDraft()
    assert.equal(store.review(view.host, view.state.draft), false)
    assert.equal(store.getSnapshot().state.uncertain, true)
    assert.equal(store.set(false), false)
    assert.equal(store.save(), false)
    assert.equal(calls.length, 1)

    if (result === 'reject') wait.reject(new Error('late rejection'))
    else wait.resolve(result)
    await flush()
    view = store.getSnapshot()
    assert.equal(view.state.pendingUnknown, false)
    assert.equal(view.state.uncertain, true)
    assert.equal(view.state.notice, 'notConfirmed')
    store.discard()
    view = store.getSnapshot()
    assert.equal(view.state.uncertain, true)
    assert.equal(view.state.notice, 'notConfirmed')
    assert.equal(view.editable, false)
    assert.equal(store.set(false), false)
    assert.equal(store.save(), false)
    assert.equal(calls.length, 1)
    assert.equal(store.review(view.host, view.state.draft), true)
    assert.equal(store.getSnapshot().state.uncertain, false)
    assert.equal(calls.length, 1)
    store.dispose()
  }
})

test('read-only discard preserves uncertainty; review is read-only and never writes', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 1), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  assert.equal(store.set(true), true)
  await flush()
  f.update({ status: 'loading' })
  const unknown = store.getSnapshot()
  store.discard()
  assert.equal(store.getSnapshot().state, unknown.state)
  assert.equal(store.getSnapshot().state.uncertain, true)
  assert.equal(store.review(unknown.host, unknown.state.draft), false)
  f.update(hostState(true, 2, false))
  store.discard()
  let view = store.getSnapshot()
  assert.equal(view.state.draft, true)
  assert.equal(view.state.baseRevision, 2)
  assert.equal(view.state.uncertain, true)
  assert.equal(view.state.notice, 'notConfirmed')
  assert.equal(view.editable, false)
  assert.equal(store.set(false), false)
  assert.equal(calls.length, 1)
  assert.equal(store.review(view.host, view.state.draft), true)
  view = store.getSnapshot()
  assert.equal(view.state.uncertain, false)
  assert.equal(view.editable, false)
  assert.equal(store.set(false), false)
  assert.equal(store.save(), false)
  assert.equal(calls.length, 1)
  f.update(hostState(true, 3, true))
  assert.equal(store.set(false), true)
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].revision, 3)
  store.dispose()
})

test('page projection keeps the checkbox disabled after discard until a current review', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 1), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) } },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
    useId() { return 'dns-disclosure' },
  }
  const { ConfigSlot } = createDnsConfigUi(name => {
    assert.equal(name, 'react')
    return fakeReact
  })
  function renderNodes() {
    const slot = ConfigSlot({ view: 'page', store, t: key => key })
    const root = slot.type(slot.props)
    const nodes = []
    function walk(node) {
      if (!node || typeof node !== 'object') return
      nodes.push(node)
      for (const child of node.children) walk(child)
    }
    walk(root)
    return nodes
  }
  assert.equal(store.set(true), true)
  await flush()
  f.update(hostState(true, 2))
  store.discard()
  let nodes = renderNodes()
  const input = nodes.find(node => node.type === 'input')
  assert.equal(input.props.disabled, true)
  assert.equal(input.props.checked, true)
  assert.equal(input.props['aria-describedby'], 'dns-disclosure')
  assert.ok(nodes.some(node => node.props.id === 'dns-disclosure' && node.children.includes('disclosure')))
  assert.ok(nodes.some(node => node.type === 'details'))
  assert.ok(nodes.some(node => node.props.role === 'alert' && node.children.includes('notConfirmed')))
  const staleReview = nodes.find(node => node.type === 'button' && node.children.includes('acknowledge'))
  assert.ok(staleReview)
  f.update(hostState(true, 3))
  staleReview.props.onClick()
  assert.equal(store.getSnapshot().state.uncertain, true)
  nodes = renderNodes()
  nodes.find(node => node.type === 'button' && node.children.includes('acknowledge')).props.onClick()
  assert.equal(store.getSnapshot().state.uncertain, false)
  assert.equal(calls.length, 1)
  nodes = renderNodes()
  assert.equal(nodes.find(node => node.type === 'input').props.disabled, false)
  assert.ok(!nodes.some(node => node.props.role === 'alert' && node.children.includes('notConfirmed')))
  store.dispose()
})

test('shared store caches snapshots and stays subscribed without a page', () => {
  const f = sharedForm(hostState(false, 1)), store = storeFor(f)
  assert.equal(f.listenerCount(), 1)
  const initial = store.getSnapshot()
  assert.deepEqual(initial.host, { kind: 'ready', value: false, revision: 1, writable: true })
  assert.equal(store.getSnapshot(), initial)
  let pageUpdates = 0
  const unmount = store.subscribe(() => { pageUpdates++ })
  f.update(hostState(false, 1))
  assert.equal(store.getSnapshot(), initial)
  assert.equal(pageUpdates, 0)
  f.update(hostState(true, 2))
  const next = store.getSnapshot()
  assert.notEqual(next, initial)
  assert.equal(next.state.draft, true)
  assert.equal(pageUpdates, 1)
  unmount()
  unmount()
  f.update(hostState(false, 3))
  assert.equal(pageUpdates, 1)
  assert.equal(f.listenerCount(), 1)
  assert.equal(store.getSnapshot().host.revision, 3)
  assert.equal(store.getSnapshot().state.draft, false)
  store.dispose()
  assert.equal(f.listenerCount(), 0)
  assert.equal(f.providerDisposes(), 0)
})

test('switch sends one explicit set true or false with its last-read revision', async () => {
  const calls = [], time = clock()
  let f
  f = sharedForm(hostState(false, 17), async (ops, revision) => {
    calls.push({ ops, revision })
    f.update(hostState(ops[0].value, revision + 1))
    return true
  })
  const store = storeFor(f, time)
  assert.equal(store.set(true), true)
  assert.equal(store.set(true), false)
  await flush()
  assert.equal(store.getSnapshot().state.notice, 'saved')
  assert.equal(store.getSnapshot().host.value, true)
  assert.equal(store.set(false), true)
  await flush()
  assert.equal(store.getSnapshot().host.value, false)
  assert.equal(store.getSnapshot().state.baseRevision, 19)
  assert.deepEqual(calls, [
    { ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: true }], revision: 17 },
    { ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: false }], revision: 18 },
  ])
  assert.equal(time.pending(), 0)
  store.dispose()
})

test('closing and reopening while a write is unresolved preserves the barrier across timeout', async () => {
  const wait = deferred(), time = clock(), calls = []
  const f = sharedForm(hostState(true, 1), (ops, revision) => { calls.push({ ops, revision }); return wait.promise })
  const store = storeFor(f, time)
  const unmount = store.subscribe(() => {})
  assert.equal(store.set(false), true)
  unmount()
  assert.equal(f.listenerCount(), 1)
  assert.equal(time.pending(), 1)
  const reopen = store.subscribe(() => {})
  assert.equal(store.getSnapshot().state.phase, 'saving')
  assert.equal(store.set(true), false)
  time.tick(10_000)
  assert.equal(store.getSnapshot().state.pendingUnknown, true)
  assert.equal(store.set(false), false)
  store.keepDraft()
  assert.equal(store.save(), false)
  store.discard()
  assert.equal(store.getSnapshot().state.draft, true)
  assert.equal(store.getSnapshot().state.pendingUnknown, true)
  assert.equal(store.set(false), false)
  assert.deepEqual(calls, [{ ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: false }], revision: 1 }])
  reopen()
  wait.resolve(true)
  await flush()
  assert.equal(store.getSnapshot().state.pendingUnknown, false)
  assert.equal(store.getSnapshot().state.uncertain, true)
  assert.equal(store.getSnapshot().state.notice, 'notConfirmed')
  assert.equal(calls.length, 1)
  assert.equal(store.review(store.getSnapshot().host, true), true)
  assert.equal(store.getSnapshot().state.uncertain, false)
  assert.equal(calls.length, 1)
  store.dispose()
})

test('a matching Host read confirms acceptance while no page is subscribed', async () => {
  const wait = deferred(), time = clock(), calls = []
  const f = sharedForm(hostState(false, 4), (ops, revision) => { calls.push({ ops, revision }); return wait.promise })
  const store = storeFor(f, time)
  const unmount = store.subscribe(() => {})
  assert.equal(store.set(true), true)
  unmount()
  f.update(hostState(true, 5))
  wait.resolve(true)
  await flush()
  assert.equal(store.getSnapshot().state.notice, 'saved')
  assert.equal(store.getSnapshot().state.baseRevision, 5)
  assert.equal(time.pending(), 0)
  const reopen = store.subscribe(() => {})
  assert.equal(store.getSnapshot().host.value, true)
  assert.equal(store.set(true), false)
  assert.equal(calls.length, 1)
  reopen()
  store.dispose()
})

test('late success, refusal, or rejection never retries or claims confirmation', async () => {
  for (const result of [true, false, 'reject']) {
    const wait = deferred(), time = clock(), calls = []
    const f = sharedForm(hostState(false, 3), (ops, revision) => { calls.push({ ops, revision }); return wait.promise })
    const store = storeFor(f, time)
    assert.equal(store.set(true), true)
    time.tick(10_000)
    f.update(hostState(true, 4))
    assert.equal(store.getSnapshot().state.pendingUnknown, true)
    if (result === 'reject') wait.reject(new Error('connection lost'))
    else wait.resolve(result)
    await flush()
    assert.equal(store.getSnapshot().state.pendingUnknown, false)
    assert.equal(store.getSnapshot().state.notice, 'notConfirmed')
    assert.equal(store.getSnapshot().state.uncertain, true)
    assert.equal(store.save(), false)
    assert.equal(calls.length, 1)
    const current = store.getSnapshot()
    assert.equal(store.review(current.host, current.state.draft), true)
    assert.equal(store.getSnapshot().state.uncertain, false)
    assert.equal(calls.length, 1)
    store.dispose()
  }
})

test('initial unknown, invalid, read-only, and unobservable forms never silently write false', async () => {
  const calls = []
  const f = sharedForm({ status: 'loading' }, async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  for (const value of [false, true, undefined, 'false']) assert.equal(store.set(value), false)
  assert.equal(store.getSnapshot().state.draft, undefined)
  f.update({ status: 'ready', value: {}, revision: 1, writable: true })
  assert.equal(store.getSnapshot().host.kind, 'unavailable')
  assert.equal(store.set(false), false)
  f.update(hostState(true, 2, false))
  assert.equal(store.getSnapshot().state.draft, true)
  assert.equal(store.getSnapshot().editable, false)
  assert.equal(store.set(false), false)
  assert.equal(calls.length, 0)
  f.update(hostState(true, 2))
  assert.equal(store.set(false), true)
  await flush()
  assert.deepEqual(calls, [{ ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: false }], revision: 2 }])
  assert.equal(store.getSnapshot().state.notice, 'notConfirmed')
  store.dispose()

  for (const bad of [undefined, { getSnapshot: () => hostState(false), mutate: () => calls.push('bad') },
    { getSnapshot: () => hostState(false), subscribe() { throw new Error('no subscription') }, mutate: () => calls.push('bad') }]) {
    const unavailable = storeFor(bad)
    assert.equal(unavailable.getSnapshot().host.kind, 'unavailable')
    assert.equal(unavailable.set(true), false)
    assert.equal(unavailable.save(), false)
    unavailable.dispose()
  }
  assert.equal(calls.length, 1)
})

test('a switch event from a stale render cannot write against an unseen revision', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 1), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  const displayed = store.getSnapshot()
  f.update(hostState(false, 2))
  assert.equal(store.set(true, displayed.host, displayed.state.draft), false)
  assert.equal(calls.length, 0)
  const current = store.getSnapshot()
  assert.equal(store.set(true, current.host, current.state.draft), true)
  await flush()
  assert.deepEqual(calls, [{ ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: true }], revision: 2 }])
  store.dispose()
})

test('a revision change during the switch event prevents an unreviewed write', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 1), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  let changed = false
  const stop = store.subscribe(() => {
    const snapshot = store.getSnapshot()
    if (!changed && snapshot.dirty && snapshot.state.phase === 'idle') {
      changed = true
      f.update(hostState(false, 2))
    }
  })
  assert.equal(store.set(true), false)
  assert.equal(store.getSnapshot().conflict, true)
  assert.equal(store.getSnapshot().state.draft, true)
  assert.equal(calls.length, 0)
  const reviewed = store.getSnapshot()
  assert.equal(store.review(reviewed.host, reviewed.state.draft, true), true)
  await flush()
  assert.deepEqual(calls, [{ ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: true }], revision: 2 }])
  stop()
  store.dispose()
})

test('conflict recovery refuses a stale displayed revision and requires explicit retry', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 10), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  assert.equal(store.set(true), true)
  await flush()
  f.update(hostState(false, 11))
  const displayed = store.getSnapshot()
  assert.equal(displayed.conflict, true)
  f.update(hostState(false, 12))
  assert.equal(store.review(displayed.host, displayed.state.draft, true), false)
  assert.equal(calls.length, 1)
  assert.equal(store.getSnapshot().state.uncertain, true)
  const current = store.getSnapshot()
  assert.equal(store.review(current.host, current.state.draft, true), true)
  await flush()
  assert.deepEqual(calls.map(call => call.revision), [10, 12])
  assert.equal(store.getSnapshot().state.notice, 'notConfirmed')
  store.dispose()
})

test('a Host change during recovery prevents the rebase from immediately saving', async () => {
  const calls = []
  const f = sharedForm(hostState(false, 1), async (ops, revision) => { calls.push({ ops, revision }); return false })
  const store = storeFor(f)
  store.set(true)
  await flush()
  f.update(hostState(false, 2))
  const displayed = store.getSnapshot()
  let changed = false
  const unmount = store.subscribe(() => {
    const snapshot = store.getSnapshot()
    if (!changed && snapshot.dirty && !snapshot.state.uncertain) {
      changed = true
      f.update(hostState(false, 3))
    }
  })
  assert.equal(store.review(displayed.host, displayed.state.draft, true), false)
  assert.equal(store.getSnapshot().conflict, true)
  assert.equal(calls.length, 1)
  unmount()
  store.dispose()
})

test('plugin disposal unsubscribes only the store, cancels its timer, and ignores late results', async () => {
  const wait = deferred(), time = clock(), f = sharedForm(hostState(false, 1), () => wait.promise)
  const store = storeFor(f, time), seen = []
  const unmount = store.subscribe(() => seen.push(store.getSnapshot()))
  store.set(true)
  unmount()
  const viewAtDispose = store.getSnapshot(), count = seen.length
  assert.equal(time.pending(), 1)
  assert.equal(f.listenerCount(), 1)
  store.dispose()
  store.dispose()
  assert.equal(time.pending(), 0)
  assert.equal(f.listenerCount(), 0)
  assert.equal(f.providerDisposes(), 0)
  f.update(hostState(true, 2))
  wait.resolve(true)
  await flush()
  assert.equal(store.getSnapshot(), viewAtDispose)
  assert.equal(seen.length, count)
  assert.equal(store.set(false), false)
  assert.equal(store.save(), false)
})

test('Milestone 3 settings store handles setField, drafts, diagnostics, clearServerCache, and layered UI', async t => {
  const calls = []
  let clearedLocal = 0
  const state = {
    status: 'ready',
    revision: 5,
    writable: true,
    value: {
      cloudflareDnsFallback: true,
      proxyMode: 'off',
      proxyUrl: '',
      historyMessagePreview: false,
      githubCliPrivate: false,
      larkCliPath: '',
      ignoredDomains: '',
      atRecentLinks: true,
      stripTrackingParams: true,
    },
  }
  const f = sharedForm({ ...state }, async (ops, revision) => {
    calls.push({ ops, revision })
    if (revision !== f.getSnapshot().revision) return false
    const nextVal = { ...f.getSnapshot().value, [ops[0].path[0]]: ops[0].value }
    f.update({ status: 'ready', revision: revision + 1, writable: true, value: nextVal })
    return true
  })
  const fetched = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    fetched.push({ url, init })
    if (url === '/feishu-link-preview/diagnostics') {
      return {
        ok: true,
        async json() {
          return {
            ok: true,
            larkCli: { found: true, auth: 'authenticated' },
            ghCli: { found: false, auth: 'missing' },
            proxyStatus: 'active-loopback',
            cacheEntries: 4,
          }
        },
      }
    }
    if (url === '/feishu-link-preview/cache/clear') {
      return { ok: true, async json() { return { ok: true, cleared: true } } }
    }
    if (url.startsWith('/feishu-link-preview?url=')) {
      return {
        ok: true,
        async json() {
          return { ok: true, title: 'Debug Looked Up Title', debug: { source: 'html', cacheHit: false, elapsedMs: 12 } }
        },
      }
    }
    return { ok: false }
  })

  const store = createDnsConfigStore({
    form: f,
    onClearCache: () => { clearedLocal++ },
  })
  assert.equal(store.getSettings().kind, 'ready')
  assert.equal(await store.setField('proxyMode', 'env'), true)
  assert.equal(store.getSettings().values.proxyMode, 'env')

  store.setTextDraft('proxyUrl', 'http://127.0.0.1:7890')
  assert.equal(store.getSettings().drafts.proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(await store.setField('proxyUrl', 'http://127.0.0.1:7890'), true)
  assert.equal(store.getSettings().values.proxyUrl, 'http://127.0.0.1:7890')
  assert.equal(store.getSettings().drafts.proxyUrl, null)

  store.setTextDraft('larkCliPath', '/custom/lark-cli')
  assert.equal(store.getSettings().drafts.larkCliPath, '/custom/lark-cli')
  assert.equal(await store.setField('larkCliPath', '/custom/lark-cli'), true)
  assert.equal(store.getSettings().values.larkCliPath, '/custom/lark-cli')
  assert.equal(store.getSettings().drafts.larkCliPath, null)

  await store.checkDiagnostics()
  assert.equal(store.getSettings().diag.status, 'ready')
  assert.equal(store.getSettings().diag.data.cacheEntries, 4)

  await store.clearServerCache()
  assert.equal(clearedLocal, 1)
  assert.equal(store.getSettings().cacheStatus, 'cleared')
  assert.equal(store.getSettings().diag.data.cacheEntries, 0)

  store.setTestUrl('https://example.org/')
  await store.runTestLookup()
  assert.equal(store.getSettings().testResult.status, 'ready')
  assert.equal(store.getSettings().testResult.data.title, 'Debug Looked Up Title')
  assert.ok(fetched.some(req => req.url.endsWith('&debug=1')))

  // Verify ConfigSlot/ConfigPage renders 4 main toggles, custom proxyUrl input when enabled, diag card, and <details> advanced section.
  let seq = 0
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) } },
    useSyncExternalStore(_sub, snap) { return snap() },
    useId() { return `id-${++seq}` },
  }
  const { ConfigSlot } = createDnsConfigUi(() => fakeReact)
  const slot = ConfigSlot({ view: 'page', store, t: k => k })
  const root = slot.type(slot.props)
  const nodes = []
  const walk = n => { if (n && typeof n === 'object') { nodes.push(n); for (const c of n.children) walk(c) } }
  walk(root)
  const checkboxes = nodes.filter(n => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(checkboxes.length, 6) // 4 main + 2 advanced
  assert.ok(nodes.some(n => n.type === 'input' && n.props.placeholder === 'http://127.0.0.1:7890' && n.props.value === 'http://127.0.0.1:7890'))
  assert.ok(nodes.some(n => n.children.includes('diagTitle')))
  assert.ok(nodes.some(n => n.type === 'details' && n.children.some(c => c?.type === 'summary' && c.children?.includes('advancedSummary'))))
  store.dispose()
})

