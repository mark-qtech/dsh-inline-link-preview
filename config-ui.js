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
export function createDnsConfigStore({ form, schedule = setTimeout, cancel = clearTimeout, timeoutMs = 10_000, onClearCache } = {}) {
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
  let proxyDraft = null
  let larkDraft = null
  let ignoredDraft = null
  let diagState = { status: 'idle', data: null }
  let cacheStatus = 'idle'
  let testUrl = ''
  let testResult = { status: 'idle', data: null }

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
    return a?.kind === b.kind && a?.value === b?.value &&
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
        proxyMode: val.proxyMode === 'env' ? 'env' : 'off',
        proxyUrl: typeof val.proxyUrl === 'string' ? val.proxyUrl : '',
        historyMessagePreview: typeof val.historyMessagePreview === 'boolean' ? val.historyMessagePreview : false,
        githubCliPrivate: typeof val.githubCliPrivate === 'boolean' ? val.githubCliPrivate : false,
        larkCliPath: typeof val.larkCliPath === 'string' ? val.larkCliPath : '',
        ignoredDomains: typeof val.ignoredDomains === 'string' ? val.ignoredDomains : '',
        atRecentLinks: typeof val.atRecentLinks === 'boolean' ? val.atRecentLinks : true,
        stripTrackingParams: typeof val.stripTrackingParams === 'boolean' ? val.stripTrackingParams : true,
      },
      drafts: {
        proxyUrl: proxyDraft,
        larkCliPath: larkDraft,
        ignoredDomains: ignoredDraft,
      },
      diag: diagState,
      cacheStatus,
      testUrl,
      testResult,
    }
  }

  function sameSettings(a, b) {
    if (!a || !b) return false
    if (a.kind !== b.kind || a.revision !== b.revision || a.writable !== b.writable) return false
    if (a.pendingKeys.length !== b.pendingKeys.length || a.pendingKeys.some((k, i) => k !== b.pendingKeys[i])) return false
    const av = a.values, bv = b.values
    return av.cloudflareDnsFallback === bv.cloudflareDnsFallback &&
      av.proxyMode === bv.proxyMode &&
      av.proxyUrl === bv.proxyUrl &&
      av.historyMessagePreview === bv.historyMessagePreview &&
      av.githubCliPrivate === bv.githubCliPrivate &&
      av.larkCliPath === bv.larkCliPath &&
      av.ignoredDomains === bv.ignoredDomains &&
      av.atRecentLinks === bv.atRecentLinks &&
      av.stripTrackingParams === bv.stripTrackingParams &&
      a.drafts.proxyUrl === b.drafts.proxyUrl &&
      a.drafts.larkCliPath === b.drafts.larkCliPath &&
      a.drafts.ignoredDomains === b.drafts.ignoredDomains &&
      a.diag === b.diag &&
      a.cacheStatus === b.cacheStatus &&
      a.testUrl === b.testUrl &&
      a.testResult === b.testResult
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
      const ok = await form.mutate([{ op: 'set', path: [key], value }], revision) === true
      if (ok) {
        if (key === 'proxyUrl') proxyDraft = null
        if (key === 'larkCliPath') larkDraft = null
        if (key === 'ignoredDomains') ignoredDraft = null
      }
      return ok
    } catch {
      return false
    } finally {
      fieldPending.delete(key)
      observe()
    }
  }

  function setTextDraft(key, value) {
    if (!alive) return
    if (key === 'proxyUrl') proxyDraft = String(value ?? '')
    else if (key === 'larkCliPath') larkDraft = String(value ?? '')
    else if (key === 'ignoredDomains') ignoredDraft = String(value ?? '')
    publishSettings()
  }

  async function checkDiagnostics() {
    if (!alive || typeof fetch !== 'function') return
    diagState = { status: 'loading', data: diagState.data }
    publishSettings()
    try {
      const res = await fetch('/feishu-link-preview/diagnostics', {
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
        cache: 'no-store',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      })
      if (!res.ok) throw Error('diag failed')
      const body = await res.json()
      if (!alive || !body?.ok) throw Error('diag invalid')
      diagState = { status: 'ready', data: body }
    } catch {
      if (!alive) return
      diagState = { status: 'error', data: null }
    }
    publishSettings()
  }

  async function clearServerCache() {
    if (!alive) return
    cacheStatus = 'clearing'
    publishSettings()
    try {
      if (typeof onClearCache === 'function') onClearCache()
      if (typeof fetch === 'function') {
        const res = await fetch('/feishu-link-preview/cache/clear', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
          cache: 'no-store',
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
        })
        if (!res.ok) throw Error('clear failed')
      }
      if (!alive) return
      cacheStatus = 'cleared'
      if (diagState.status === 'ready' && diagState.data) {
        diagState = { status: 'ready', data: { ...diagState.data, cacheEntries: 0 } }
      }
    } catch {
      if (!alive) return
      cacheStatus = 'error'
    }
    publishSettings()
  }

  function setTestUrl(value) {
    if (!alive) return
    testUrl = String(value ?? '')
    if (testResult.status !== 'idle') testResult = { status: 'idle', data: null }
    publishSettings()
  }

  async function runTestLookup() {
    if (!alive || typeof fetch !== 'function') return
    const target = testUrl.trim()
    if (!target) return
    testResult = { status: 'loading', data: null }
    publishSettings()
    try {
      const endpoint = `/feishu-link-preview?url=${encodeURIComponent(target)}&debug=1`
      const res = await fetch(endpoint, {
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
        cache: 'no-store',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      })
      const body = await res.json().catch(() => null)
      if (!alive) return
      testResult = { status: res.ok && body ? 'ready' : 'error', data: body }
    } catch {
      if (!alive) return
      testResult = { status: 'error', data: null }
    }
    publishSettings()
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
    setTextDraft,
    checkDiagnostics,
    clearServerCache,
    setTestUrl,
    runTestLookup,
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
  const subLabelStyle = { fontWeight: 500, fontSize: 13, color: 'var(--dsw-alias-label-primary)' }
  const buttonStyle = {
    border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6,
    background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
    padding: '6px 12px', font: 'inherit', cursor: 'pointer',
  }
  const inputStyle = {
    flex: '1 1 220px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 6,
    padding: '6px 10px',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 13,
  }
  const sectionCardStyle = {
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 8,
    padding: 12,
    display: 'grid',
    gap: 10,
  }

  function ConfigPage({ store, t }) {
    const { host, state, dirty, conflict, editable, draftKey } = React.useSyncExternalStore(
      store.subscribe, store.getSnapshot, store.getSnapshot,
    )
    const settings = store.getSettings && store.subscribeSettings
      ? React.useSyncExternalStore(store.subscribeSettings, store.getSettings, store.getSettings)
      : {
          kind: 'unavailable', writable: false, pendingKeys: [],
          values: {
            proxyMode: 'off', proxyUrl: '', historyMessagePreview: false, githubCliPrivate: false,
            larkCliPath: '', ignoredDomains: '', atRecentLinks: true, stripTrackingParams: true,
          },
          drafts: { proxyUrl: null, larkCliPath: null, ignoredDomains: null },
          diag: { status: 'idle', data: null }, cacheStatus: 'idle', testUrl: '', testResult: { status: 'idle', data: null },
        }

    const descriptionId = React.useId()
    const proxyDescId = React.useId()
    const historyDescId = React.useId()
    const ghDescId = React.useId()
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
        h('span', { style: subLabelStyle }, t('label')),
      ))
      if (!busy && draftKey) children.push(h('p', { key: 'draft', role: 'status', style: textStyle }, t(draftKey)))
      if (!host.writable) children.push(h('p', { key: 'readonly', style: textStyle }, t('readOnly')))
      if (conflict) children.push(h('p', { key: 'conflict', role: 'alert', style: textStyle }, t('conflict')))
      if (!busy && !state.pendingUnknown && (dirty || state.uncertain || conflict)) {
        const needsWrite = state.draft !== host.value
        if (!needsWrite || host.writable) children.push(h('div', { key: 'review' }, h('button', {
          type: 'button', style: buttonStyle,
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
      const pending = settings.pendingKeys
      const vals = settings.values
      const checkRow = (keyName, checked, labelKey, helpKey, descId, onToggle, extra) => h('div', { key: `row-${keyName}`, style: { display: 'grid', gap: 4 } },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            checked,
            disabled: !settings.writable || pending.includes(keyName),
            'aria-describedby': descId,
            style: { accentColor: 'var(--dsw-alias-brand-primary)' },
            onChange: event => onToggle(event.target.checked),
          }),
          h('span', { style: subLabelStyle }, t(labelKey)),
        ),
        h('p', { id: descId, style: textStyle }, t(helpKey)),
        extra || null,
      )

      children.push(h('hr', { key: 'sep-core', style: { border: 0, borderTop: '1px solid var(--dsw-alias-border-l2)', margin: '4px 0' } }))

      const proxyValue = settings.drafts.proxyUrl !== null ? settings.drafts.proxyUrl : (vals.proxyUrl ?? '')
      children.push(checkRow(
        'proxyMode',
        vals.proxyMode === 'env',
        'proxyLabel',
        'proxyHelp',
        proxyDescId,
        checked => store.setField('proxyMode', checked ? 'env' : 'off'),
        h('div', { style: { display: 'grid', gap: 6 } },
          vals.proxyMode === 'env'
            ? h('div', { style: { display: 'grid', gap: 4 } },
                h('span', { style: subLabelStyle }, t('proxyUrlLabel')),
                h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h('input', {
                    type: 'url',
                    value: proxyValue,
                    placeholder: 'http://127.0.0.1:7890',
                    disabled: !settings.writable || pending.includes('proxyUrl'),
                    style: inputStyle,
                    onChange: event => store.setTextDraft?.('proxyUrl', event.target.value),
                  }),
                  h('button', {
                    type: 'button', style: buttonStyle,
                    disabled: !settings.writable || pending.includes('proxyUrl') || proxyValue.trim() === (vals.proxyUrl ?? ''),
                    onClick: () => store.setField('proxyUrl', proxyValue.trim()),
                  }, t('save')),
                ),
              )
            : null,
          h('p', { style: { ...textStyle, fontSize: 12 } }, t('proxyBoundary')),
        ),
      ))

      children.push(checkRow(
        'historyMessagePreview',
        Boolean(vals.historyMessagePreview),
        'historyPreviewLabel',
        'historyPreviewHelp',
        historyDescId,
        checked => store.setField('historyMessagePreview', checked),
      ))

      children.push(checkRow(
        'githubCliPrivate',
        Boolean(vals.githubCliPrivate),
        'githubCliLabel',
        'githubCliHelp',
        ghDescId,
        checked => store.setField('githubCliPrivate', checked),
      ))

      const diag = settings.diag
      const diagNodes = []
      if (diag.status === 'ready' && diag.data) {
        const d = diag.data
        const authLabel = item => !item?.found ? t('diagMissing') : item.auth === 'authenticated' ? t('diagAuthOk') : t('diagAuthFail')
        diagNodes.push(h('div', { key: 'diag-summary', style: { display: 'grid', gap: 4, ...textStyle } },
          h('span', null, `lark-cli: ${authLabel(d.larkCli)}`),
          h('span', null, `gh CLI: ${authLabel(d.ghCli)}`),
          h('span', null, `${t('diagProxyLabel')}: ${t(`proxyStatus_${d.proxyStatus}`) || d.proxyStatus}`),
          h('span', null, `${t('diagCacheLabel')}: ${d.cacheEntries ?? 0}`),
        ))
      } else if (diag.status === 'error') {
        diagNodes.push(h('p', { key: 'diag-err', style: textStyle }, t('diagError')))
      }

      const tr = settings.testResult
      let testSummaryNode = null
      if (tr.status === 'ready' && tr.data) {
        const dbg = tr.data.debug
        const dbgSuffix = dbg ? ` [${dbg.source}, ${dbg.cacheHit ? 'cache' : 'live'}, ${dbg.elapsedMs}ms]` : ''
        testSummaryNode = h('p', { key: 'test-ok', style: textStyle },
          tr.data.ok ? `${tr.data.title}${dbgSuffix}` : `${t('testUnavailable')}${dbgSuffix}`)
      } else if (tr.status === 'error') {
        testSummaryNode = h('p', { key: 'test-err', style: textStyle }, t('testUnavailable'))
      }

      children.push(h('div', { key: 'diag-box', style: sectionCardStyle },
        h('div', { style: subLabelStyle }, t('diagTitle')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          h('button', {
            type: 'button', style: buttonStyle,
            disabled: diag.status === 'loading',
            onClick: () => store.checkDiagnostics?.(),
          }, diag.status === 'loading' ? t('diagChecking') : t('diagCheckBtn')),
          h('button', {
            type: 'button', style: buttonStyle,
            disabled: settings.cacheStatus === 'clearing',
            onClick: () => store.clearServerCache?.(),
          }, settings.cacheStatus === 'clearing' ? t('cacheClearing') : settings.cacheStatus === 'cleared' ? t('cacheCleared') : t('cacheClearBtn')),
        ),
        ...diagNodes,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
          h('input', {
            type: 'url',
            value: settings.testUrl,
            placeholder: t('testUrlPlaceholder'),
            style: inputStyle,
            onChange: event => store.setTestUrl?.(event.target.value),
          }),
          h('button', {
            type: 'button', style: buttonStyle,
            disabled: tr.status === 'loading' || !settings.testUrl.trim(),
            onClick: () => store.runTestLookup?.(),
          }, tr.status === 'loading' ? t('testRunning') : t('testBtn')),
        ),
        testSummaryNode,
      ))

      const larkValue = settings.drafts.larkCliPath !== null ? settings.drafts.larkCliPath : vals.larkCliPath
      const ignoredValue = settings.drafts.ignoredDomains !== null ? settings.drafts.ignoredDomains : vals.ignoredDomains

      children.push(h('details', { key: 'advanced-box', style: sectionCardStyle },
        h('summary', { style: { ...subLabelStyle, cursor: 'pointer' } }, t('advancedSummary')),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(vals.atRecentLinks),
            disabled: !settings.writable || pending.includes('atRecentLinks'),
            style: { accentColor: 'var(--dsw-alias-brand-primary)' },
            onChange: event => store.setField('atRecentLinks', event.target.checked),
          }),
          h('span', { style: subLabelStyle }, t('atRecentLinksLabel')),
        ),
        h('p', { style: textStyle }, t('atRecentLinksHelp')),
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(vals.stripTrackingParams),
            disabled: !settings.writable || pending.includes('stripTrackingParams'),
            style: { accentColor: 'var(--dsw-alias-brand-primary)' },
            onChange: event => store.setField('stripTrackingParams', event.target.checked),
          }),
          h('span', { style: subLabelStyle }, t('stripTrackingLabel')),
        ),
        h('p', { style: textStyle }, t('stripTrackingHelp')),
        h('div', { style: { display: 'grid', gap: 4 } },
          h('span', { style: subLabelStyle }, t('larkCliPathLabel')),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('input', {
              type: 'text',
              value: larkValue,
              placeholder: '/opt/homebrew/bin/lark-cli',
              disabled: !settings.writable || pending.includes('larkCliPath'),
              style: inputStyle,
              onChange: event => store.setTextDraft?.('larkCliPath', event.target.value),
            }),
            h('button', {
              type: 'button', style: buttonStyle,
              disabled: !settings.writable || pending.includes('larkCliPath') || larkValue === vals.larkCliPath,
              onClick: () => store.setField('larkCliPath', larkValue.trim()),
            }, t('save')),
          ),
        ),
        h('div', { style: { display: 'grid', gap: 4 } },
          h('span', { style: subLabelStyle }, t('ignoredDomainsLabel')),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('input', {
              type: 'text',
              value: ignoredValue,
              placeholder: 'intranet.example.com, internal.site',
              disabled: !settings.writable || pending.includes('ignoredDomains'),
              style: inputStyle,
              onChange: event => store.setTextDraft?.('ignoredDomains', event.target.value),
            }),
            h('button', {
              type: 'button', style: buttonStyle,
              disabled: !settings.writable || pending.includes('ignoredDomains') || ignoredValue === vals.ignoredDomains,
              onClick: () => store.setField('ignoredDomains', ignoredValue.trim()),
            }, t('save')),
          ),
        ),
      ))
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
    if (!store) return h('div', { style: { display: 'grid', gap: 12 } },
      h('p', { style: textStyle }, t('disclosure')),
      h('p', { role: 'status', style: textStyle }, t('unavailable')),
    )
    return h(ConfigPage, { store, t })
  }

  return { ConfigSlot, createDnsConfigStore, ...model }
}
