// Self-contained source for the Client module loader. The Host owns the Config schema,
// transport and slot registration; this module has no DOM, network or profile access.
export function createDnsConfigModel() {
  function readSnapshot(form) {
    if (!form || !form.state) return { kind: 'unavailable' }
    const state = form.state
    if (state.status === 'loading') return { kind: 'loading' }
    if (state.status !== 'ready' || !state.value ||
        typeof state.value.cloudflareDnsFallback !== 'boolean' ||
        typeof state.revision !== 'number' || !Number.isFinite(state.revision)) {
      return { kind: 'unavailable' }
    }
    return {
      kind: 'ready',
      value: state.value.cloudflareDnsFallback,
      revision: state.revision,
      writable: state.writable === true && typeof form.mutate === 'function',
    }
  }

  function initial(snapshot) {
    const ready = snapshot.kind === 'ready'
    return {
      draft: ready ? snapshot.value : undefined,
      baseValue: ready ? snapshot.value : undefined,
      baseRevision: ready ? snapshot.revision : undefined,
      phase: 'idle',
      notice: undefined,
      uncertain: false,
      pendingUnknown: false,
      submitted: false,
    }
  }

  function summaryKey(form) {
    const snapshot = readSnapshot(form)
    return snapshot.kind !== 'ready' ? 'summaryDescription' : snapshot.value ? 'summaryOn' : 'summaryOff'
  }

  function dirty(state) {
    return typeof state.draft === 'boolean' && state.draft !== state.baseValue
  }

  function draftKey(state) {
    if (!dirty(state)) return undefined
    return state.submitted || state.uncertain ? 'draftUnconfirmed' : 'unsaved'
  }

  // Only follow fresh Host values when there is no draft to protect. A successful
  // write waits for a matching accepted snapshot before announcing it as saved.
  function sync(state, snapshot) {
    if (snapshot.kind !== 'ready' || state.phase === 'saving') return state
    if (state.baseRevision === undefined) return initial(snapshot)
    if (state.phase === 'confirming') {
      // A changed value on the same/older revision is inconsistent, not confirmation.
      if (snapshot.value === state.draft && snapshot.revision > state.baseRevision) {
        return { ...state, baseValue: snapshot.value, baseRevision: snapshot.revision, phase: 'idle', notice: 'saved', submitted: false }
      }
      if (snapshot.revision !== state.baseRevision || snapshot.value !== state.baseValue) {
        return { ...state, phase: 'idle', notice: 'notConfirmed', uncertain: true }
      }
      return state
    }
    if (dirty(state) || (snapshot.revision === state.baseRevision && snapshot.value === state.baseValue)) return state
    return { ...state, draft: snapshot.value, baseValue: snapshot.value, baseRevision: snapshot.revision, notice: state.uncertain ? state.notice : undefined }
  }

  function conflict(state, snapshot) {
    return snapshot.kind === 'ready' && state.phase === 'idle' && dirty(state) &&
      (snapshot.revision !== state.baseRevision || snapshot.value !== state.baseValue)
  }

  function canEdit(state, snapshot) {
    return snapshot.kind === 'ready' && snapshot.writable && state.phase === 'idle' && !state.uncertain &&
      !state.pendingUnknown && !conflict(state, snapshot)
  }

  function canSave(state, snapshot) {
    return canEdit(state, snapshot) && dirty(state)
  }

  function edit(state, snapshot, value) {
    state = sync(state, snapshot)
    if (!canEdit(state, snapshot) || typeof value !== 'boolean' || value === state.draft) return state
    return { ...state, draft: value, notice: undefined, submitted: false }
  }

  // Acknowledge the last readable Host revision without replacing the draft.
  // No acknowledgement can queue another write while a timed-out one is pending.
  function keepDraft(state, snapshot) {
    state = sync(state, snapshot)
    if (snapshot.kind !== 'ready' || state.phase !== 'idle' || state.pendingUnknown ||
        (!state.uncertain && !conflict(state, snapshot))) return state
    return { ...state, baseValue: snapshot.value, baseRevision: snapshot.revision, notice: undefined, uncertain: false }
  }

  // Discard changes only the local draft. It cannot prove a submitted write did
  // not take effect; an uncertain outcome still needs an explicit Host review.
  function discard(state, snapshot) {
    state = sync(state, snapshot)
    if (snapshot.kind !== 'ready' || state.phase !== 'idle') return state
    const uncertain = state.uncertain || state.pendingUnknown
    return {
      ...state, draft: snapshot.value, baseValue: snapshot.value, baseRevision: snapshot.revision,
      uncertain, notice: uncertain ? 'notConfirmed' : undefined, submitted: false,
    }
  }

  function request(state, snapshot) {
    state = sync(state, snapshot)
    if (!canSave(state, snapshot)) return null
    return {
      ops: [{ op: 'set', path: ['cloudflareDnsFallback'], value: state.draft }],
      revision: state.baseRevision,
    }
  }

  function begin(state, snapshot) {
    state = sync(state, snapshot)
    return canSave(state, snapshot) ? { ...state, phase: 'saving', notice: undefined, submitted: true } : state
  }

  // false, rejection, and a missing form all mean *not confirmed*, not success.
  async function perform(form, operation) {
    try {
      if (!operation || !form || typeof form.mutate !== 'function') return false
      return await form.mutate(operation.ops, operation.revision) === true
    } catch {
      return false
    }
  }

  function finish(state, snapshot, accepted) {
    if (state.phase !== 'saving') return state
    const next = {
      ...state, phase: accepted === true ? 'confirming' : 'idle',
      notice: accepted === true ? undefined : 'notConfirmed', uncertain: accepted !== true, pendingUnknown: false,
    }
    return sync(next, snapshot)
  }

  function timeout(state, snapshot, pending) {
    if (state.phase === 'idle') return state
    return sync({ ...state, phase: 'idle', notice: 'notConfirmed', uncertain: true, pendingUnknown: pending === true }, snapshot)
  }

  function settleUnknown(state, snapshot) {
    if (!state.uncertain || !state.pendingUnknown) return state
    return sync({ ...state, pendingUnknown: false }, snapshot)
  }

  return { readSnapshot, summaryKey, initial, dirty, draftKey, sync, conflict, canEdit, canSave, edit, keepDraft, discard, request, begin, perform, finish, timeout, settleUnknown }
}

// A DOM-free controller owns the timer and generation fence. Scheduling and the
// current committed form are injectable so asynchronous races can be tested offline.
export function createDnsConfigController({ getForm, onChange = () => {}, schedule = setTimeout, cancel = clearTimeout, timeoutMs = 10_000 }) {
  const model = createDnsConfigModel()
  let state = model.initial(model.readSnapshot(getForm()))
  let alive = true
  let generation = 0
  let timer
  let attempt

  function stopTimer() {
    if (timer !== undefined) cancel(timer)
    timer = undefined
  }

  function release() {
    stopTimer()
    generation += 1
    attempt = undefined
  }

  function update(next) {
    if (!alive || next === state) return state
    const previous = state
    state = next
    if (previous.phase !== 'idle' && next.phase === 'idle') {
      stopTimer()
      // Keep tracking an unresolved call only to unblock the UI when it settles.
      // Its eventual result can never claim success or trigger another write.
      if (!next.pendingUnknown) release()
    }
    onChange(state)
    return state
  }

  function snapshot() { return model.readSnapshot(getForm()) }
  function observe() { return update(model.sync(state, snapshot())) }
  function matches(current, expected) {
    return current.kind === 'ready' && expected.kind === 'ready' && current.value === expected.value &&
      current.revision === expected.revision && current.writable === expected.writable
  }
  function edit(value, expected) {
    const current = snapshot()
    if (expected && !matches(current, expected)) return update(model.sync(state, current))
    return update(model.edit(state, current, value))
  }
  function keepDraft(expected) {
    const current = snapshot()
    // A recovery click only acknowledges the revision that was actually shown.
    if (expected && !matches(current, expected)) return update(model.sync(state, current))
    return update(model.keepDraft(state, current))
  }
  function discard() { return update(model.discard(state, snapshot())) }

  function save() {
    if (!alive) return false
    const form = getForm()
    const current = model.readSnapshot(form)
    const operation = model.request(state, current)
    if (!operation) return false
    const ticket = ++generation
    attempt = { pending: true, timedOut: false }
    update(model.begin(state, current))
    if (!alive || ticket !== generation || state.phase !== 'saving') return false
    timer = schedule(() => {
      if (!alive || ticket !== generation || !attempt) return
      attempt.timedOut = true
      update(model.timeout(state, snapshot(), attempt.pending))
    }, timeoutMs)
    // `form` is the submit target; settlement always re-reads the latest form.
    model.perform(form, operation).then(accepted => {
      if (!alive || ticket !== generation || !attempt) return
      attempt.pending = false
      if (attempt.timedOut) {
        const next = model.settleUnknown(state, snapshot())
        release()
        update(next)
      } else {
        update(model.finish(state, snapshot(), accepted))
      }
    })
    return true
  }

  function dispose() {
    if (!alive) return
    alive = false
    release()
  }

  return { getState: () => state, observe, edit, keepDraft, discard, save, dispose }
}

// The store belongs to the plugin/service context, never to an individual page.
// It subscribes to, but does not own or dispose, the shared Host form. A page
// can unsubscribe and re-enter while the same controller still fences its write.
export function createDnsConfigStore({ form, schedule = setTimeout, cancel = clearTimeout, timeoutMs = 10_000 }) {
  const model = createDnsConfigModel()
  const listeners = new Set()
  const settingsListeners = new Set()
  const fieldPending = new Set()
  let alive = true
  let connected = false
  let unsubscribeForm
  let current
  let currentSettings
  let controller

  function readRawState() {
    if (!alive || !connected) return undefined
    try { return form.getSnapshot() } catch { return undefined }
  }

  function getForm() {
    const state = readRawState()
    if (state === undefined) return undefined
    try {
      return {
        state,
        mutate: typeof form.mutate === 'function' ? (...args) => form.mutate(...args) : undefined,
      }
    } catch {
      return undefined
    }
  }

  function sameHost(a, b) {
    return a?.kind === b.kind && a?.value === b.value &&
      a?.revision === b?.revision && a?.writable === b?.writable
  }

  function buildSettingsSnapshot() {
    const raw = readRawState()
    const ready = raw?.status === 'ready' && raw?.value && typeof raw.value === 'object' &&
      typeof raw.revision === 'number' && Number.isFinite(raw.revision)
    const val = ready ? raw.value : {}
    return {
      kind: !raw ? 'unavailable' : raw.status === 'loading' ? 'loading' : ready ? 'ready' : 'unavailable',
      revision: ready ? raw.revision : undefined,
      writable: ready && raw.writable === true && typeof form?.mutate === 'function',
      pendingKeys: [...fieldPending],
      values: {
        cloudflareDnsFallback: typeof val.cloudflareDnsFallback === 'boolean' ? val.cloudflareDnsFallback : true,
        historyMessagePreview: typeof val.historyMessagePreview === 'boolean' ? val.historyMessagePreview : false,
      },
    }
  }

  function sameSettings(a, b) {
    if (!a || !b) return false
    if (a.kind !== b.kind || a.revision !== b.revision || a.writable !== b.writable) return false
    if (a.pendingKeys.length !== b.pendingKeys.length || a.pendingKeys.some((k, i) => k !== b.pendingKeys[i])) return false
    return a.values.cloudflareDnsFallback === b.values.cloudflareDnsFallback &&
      a.values.historyMessagePreview === b.values.historyMessagePreview
  }

  function publishSettings() {
    if (!alive) return
    const next = buildSettingsSnapshot()
    if (currentSettings && sameSettings(currentSettings, next)) return
    currentSettings = next
    for (const listener of [...settingsListeners]) listener()
  }

  // Cache the whole projection: useSyncExternalStore must get the same object
  // until either the model state or the readable Host snapshot really changes.
  function publish() {
    if (!alive) return
    const host = model.readSnapshot(getForm())
    const state = controller.getState()
    const hostUnchanged = current && current.state === state && sameHost(current.host, host)
    if (!hostUnchanged) {
      current = {
        host, state,
        dirty: model.dirty(state),
        conflict: model.conflict(state, host),
        editable: model.canEdit(state, host),
        saveable: model.canSave(state, host),
        draftKey: model.draftKey(state),
      }
      for (const listener of [...listeners]) listener()
    }
    publishSettings()
  }

  controller = createDnsConfigController({ getForm, onChange: publish, schedule, cancel, timeoutMs })
  function observe() {
    if (!alive || !connected) return
    controller.observe()
    // Even while saving, a changed Host value must be visible as the last read.
    publish()
  }

  if (form && typeof form.getSnapshot === 'function' && typeof form.subscribe === 'function') {
    try {
      const stop = form.subscribe(observe)
      // Without a disposer the page cannot safely own this subscription.
      if (typeof stop === 'function') {
        unsubscribeForm = stop
        connected = true
      }
    } catch {
      // Fail closed if the shared provider cannot be observed.
    }
  }
  // Close the gap between the controller's initial read and subscribing, even
  // if the provider changed or synchronously emitted during subscribe().
  observe()
  publish()

  function subscribe(listener) {
    if (!alive) return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function subscribeSettings(listener) {
    if (!alive) return () => {}
    settingsListeners.add(listener)
    return () => { settingsListeners.delete(listener) }
  }

  async function setField(key, value) {
    if (!alive || !connected || typeof key !== 'string' || !key) return false
    const raw = readRawState()
    if (!raw || raw.status !== 'ready' || raw.writable !== true || typeof form.mutate !== 'function') return false
    const revision = raw.revision
    if (typeof revision !== 'number' || !Number.isFinite(revision)) return false
    if (fieldPending.has(key)) return false
    fieldPending.add(key)
    publishSettings()
    try {
      return await form.mutate([{ op: 'set', path: [key], value }], revision) === true
    } catch {
      return false
    } finally {
      fieldPending.delete(key)
      observe()
    }
  }

  function set(value, expectedHost, expectedDraft) {
    // The checkbox event is the consent for precisely this value and displayed
    // revision. Never submit a pre-existing or reentrantly changed draft.
    const before = controller.getState()
    if (expectedHost && (!sameHost(expectedHost, model.readSnapshot(getForm())) || before.draft !== expectedDraft)) {
      observe()
      return false
    }
    const after = controller.edit(value, expectedHost)
    if (after === before || after.draft !== value) return false
    if (expectedHost && !sameHost(expectedHost, model.readSnapshot(getForm()))) {
      observe()
      return false
    }
    return controller.save()
  }

  function review(expectedHost, expectedDraft, shouldSave = false) {
    const actual = model.readSnapshot(getForm())
    const before = controller.getState()
    if (!alive || actual.kind !== 'ready' || !sameHost(expectedHost, actual) ||
        typeof expectedDraft !== 'boolean' || before.draft !== expectedDraft ||
        before.phase !== 'idle' || before.pendingUnknown) {
      observe()
      return false
    }
    controller.keepDraft(expectedHost)
    const checked = controller.getState()
    const after = model.readSnapshot(getForm())
    if (!sameHost(expectedHost, after) || checked.draft !== expectedDraft ||
        checked.phase !== 'idle' || checked.uncertain || checked.pendingUnknown || model.conflict(checked, after)) {
      observe()
      return false
    }
    return shouldSave ? controller.save() : true
  }

  function keepDraft(expectedHost, expectedDraft) {
    // The public store must not acknowledge an outcome on a caller's behalf:
    // require the same displayed Host snapshot and draft as the review action.
    review(expectedHost, expectedDraft)
    return controller.getState()
  }

  function dispose() {
    if (!alive) return
    alive = false
    try {
      if (unsubscribeForm) unsubscribeForm()
    } finally {
      controller.dispose()
      listeners.clear()
      settingsListeners.clear()
    }
  }

  return {
    getSnapshot: () => current,
    subscribe,
    getSettings: () => currentSettings,
    subscribeSettings,
    setField,
    edit: controller.edit,
    save: controller.save,
    set,
    review,
    keepDraft,
    discard: controller.discard,
    dispose,
  }
}

// `require` is the DSH Client module-loader function; React is the only import.
export function createDnsConfigUi(require) {
  const React = require('react')
  const h = React.createElement
  const model = createDnsConfigModel()

  const textStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: 1.5, margin: 0 }
  const buttonStyle = {
    border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6,
    background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
    padding: '6px 12px', font: 'inherit',
  }

  function ConfigPage({ store, t }) {
    const { host, state, dirty, conflict, editable, draftKey } = React.useSyncExternalStore(
      store.subscribe, store.getSnapshot, store.getSnapshot,
    )
    const settings = store.getSettings && store.subscribeSettings
      ? React.useSyncExternalStore(store.subscribeSettings, store.getSettings, store.getSettings)
      : { kind: 'unavailable', writable: false, pendingKeys: [], values: { historyMessagePreview: false } }
    const descriptionId = React.useId()
    const historyDescId = React.useId()
    const busy = state.phase !== 'idle'
    const children = [
      h('p', { key: 'disclosure', id: descriptionId, style: textStyle }, t('disclosure')),
      h('details', { key: 'condition' },
        h('summary', { style: { ...textStyle, cursor: 'pointer' } }, t('conditionSummary')),
        h('p', { style: textStyle }, t('conditionDetail')),
      ),
    ]

    if (host.kind !== 'ready' || typeof state.draft !== 'boolean') {
      children.push(h('p', { key: 'unavailable', role: 'status', style: textStyle }, t(host.kind === 'loading' ? 'loading' : 'unavailable')))
    } else {
      children.push(h('p', { key: 'current', style: textStyle }, t(host.value ? 'currentOn' : 'currentOff')))
      children.push(h('label', { key: 'label', style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('input', {
          type: 'checkbox', checked: state.draft, disabled: !editable,
          'aria-describedby': descriptionId,
          style: { accentColor: 'var(--dsw-alias-brand-primary)' },
          onChange: event => store.set(event.target.checked, host, state.draft),
        }),
        h('span', null, t('label')),
      ))
      if (!busy && draftKey) children.push(h('p', { key: 'draft', role: 'status', style: textStyle }, t(draftKey)))
      if (!host.writable) children.push(h('p', { key: 'readonly', style: textStyle }, t('readOnly')))
      if (conflict) children.push(h('p', { key: 'conflict', role: 'alert', style: textStyle }, t('conflict')))
      if (!busy && !state.pendingUnknown && (dirty || state.uncertain || conflict)) {
        const needsWrite = state.draft !== host.value
        if (!needsWrite || host.writable) children.push(h('div', { key: 'review' }, h('button', {
          type: 'button', style: buttonStyle,
          // Check the exact displayed revision/draft again before acknowledgement.
          // A save here is an explicit retry, never an automatic one.
          onClick: () => store.review(host, state.draft, needsWrite),
        }, t(needsWrite ? 'reviewAndSave' : 'acknowledge'))))
      }
      if (!busy && dirty) children.push(h('div', { key: 'discard' }, h('button', {
        type: 'button', style: buttonStyle, onClick: () => store.discard(),
      }, t('discardDraft'))))
    }
    let notice
    if (state.phase === 'saving') notice = 'saving'
    else if (state.phase === 'confirming') notice = 'confirming'
    else if (state.notice === 'notConfirmed') notice = 'notConfirmed'
    if (notice) children.push(h('p', {
      key: 'notice', role: notice === 'notConfirmed' ? 'alert' : 'status', style: textStyle,
    }, t(notice)))
    if (state.pendingUnknown) children.push(h('p', { key: 'pending', style: textStyle }, t('stillPending')))

    if (settings.kind === 'ready') {
      const historyPending = settings.pendingKeys.includes('historyMessagePreview')
      children.push(h('hr', { key: 'sep-history', style: { border: 0, borderTop: '1px solid var(--dsw-alias-border-l2)', margin: '4px 0' } }))
      children.push(h('label', { key: 'history-label', style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('input', {
          type: 'checkbox',
          checked: Boolean(settings.values.historyMessagePreview),
          disabled: !settings.writable || historyPending,
          'aria-describedby': historyDescId,
          style: { accentColor: 'var(--dsw-alias-brand-primary)' },
          onChange: event => store.setField('historyMessagePreview', event.target.checked),
        }),
        h('span', null, t('historyPreviewLabel')),
      ))
      children.push(h('p', { key: 'history-help', id: historyDescId, style: textStyle }, t('historyPreviewHelp')))
    }

    return h('div', { style: { display: 'grid', gap: 12, color: 'var(--dsw-alias-label-primary)' } }, children)
  }

  function ConfigSlot({ form, store, t, view }) {
    if (view === 'summary') {
      if (!store) return t(model.summaryKey(form))
      const host = store.getSnapshot().host
      return t(host.kind !== 'ready' ? 'summaryDescription' : host.value ? 'summaryOn' : 'summaryOff')
    }
    if (view !== 'page') return null
    // Never create a page-owned controller as a fallback: that would lose an
    // unresolved write when the page unmounts. The parent must provide a store.
    if (!store) return h('div', { style: { display: 'grid', gap: 12 } },
      h('p', { style: textStyle }, t('disclosure')),
      h('p', { role: 'status', style: textStyle }, t('unavailable')),
    )
    return h(ConfigPage, { store, t })
  }

  return { ConfigSlot, createDnsConfigStore, ...model }
}
