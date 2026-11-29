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
    return snapshot.kind === 'ready' && snapshot.writable && state.phase === 'idle' && !state.uncertain && !conflict(state, snapshot)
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

  // This changes local state only; it never cancels an already submitted write.
  function discard(state, snapshot) {
    state = sync(state, snapshot)
    if (snapshot.kind !== 'ready' || state.phase !== 'idle') return state
    return {
      ...state, draft: snapshot.value, baseValue: snapshot.value, baseRevision: snapshot.revision,
      uncertain: state.pendingUnknown, notice: state.pendingUnknown ? 'notConfirmed' : undefined, submitted: false,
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
  function edit(value) { return update(model.edit(state, snapshot(), value)) }
  function keepDraft() { return update(model.keepDraft(state, snapshot())) }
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

// `require` is the DSH Client module-loader function; React is the only import.
// The component owns its ephemeral draft and releases it when its slot unmounts.
export function createDnsConfigUi(require) {
  const React = require('react')
  const h = React.createElement
  const model = createDnsConfigModel()
  const { readSnapshot, summaryKey, initial, sync, dirty, draftKey, conflict, canEdit, canSave } = model

  const textStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: 1.5, margin: 0 }
  const buttonStyle = {
    border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6,
    background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
    padding: '6px 12px', font: 'inherit',
  }
  const primaryStyle = {
    ...buttonStyle, background: 'var(--dsw-alias-button-primary-fill)',
    color: 'var(--dsw-alias-label-primary-foreground)',
  }

  function ConfigPage({ form, t }) {
    const snapshot = readSnapshot(form)
    const [state, setState] = React.useState(() => initial(snapshot))
    const formRef = React.useRef(form)
    const controllerRef = React.useRef()
    const descriptionId = React.useId()

    // Read only committed props after asynchronous settlements, not a stale
    // submit closure or an uncommitted concurrent render.
    React.useLayoutEffect(() => {
      formRef.current = form
      const controller = createDnsConfigController({ getForm: () => formRef.current, onChange: setState })
      controllerRef.current = controller
      setState(controller.getState())
      return () => {
        controller.dispose()
        if (controllerRef.current === controller) controllerRef.current = undefined
      }
    }, [])
    React.useLayoutEffect(() => {
      formRef.current = form
      controllerRef.current?.observe()
    }, [form, snapshot.kind, snapshot.value, snapshot.revision, snapshot.writable])

    const shown = sync(state, snapshot)
    const changed = conflict(shown, snapshot)
    const busy = shown.phase !== 'idle'
    const editable = canEdit(shown, snapshot)
    const saveable = canSave(shown, snapshot)

    function save(event) {
      event.preventDefault()
      controllerRef.current?.save()
    }

    const children = [
      h('p', { key: 'disclosure', id: descriptionId, style: textStyle }, t('disclosure')),
    ]
    if (snapshot.kind !== 'ready' || typeof shown.draft !== 'boolean') {
      children.push(h('p', { key: 'unavailable', role: 'status', style: textStyle }, t(snapshot.kind === 'loading' ? 'loading' : 'unavailable')))
    } else {
      children.push(h('p', { key: 'current', style: textStyle }, t(snapshot.value ? 'currentOn' : 'currentOff')))
      children.push(h('label', { key: 'label', style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('input', {
          type: 'checkbox', checked: shown.draft, disabled: !editable,
          'aria-describedby': descriptionId,
          style: { accentColor: 'var(--dsw-alias-brand-primary)' },
          onChange: event => controllerRef.current?.edit(event.target.checked),
        }),
        h('span', null, t('label')),
      ))
      if (draftKey(shown)) children.push(h('p', { key: 'draft', role: 'status', style: textStyle }, t(draftKey(shown))))
      if (!snapshot.writable) children.push(h('p', { key: 'readonly', style: textStyle }, t('readOnly')))
      if (changed) children.push(h('p', { key: 'conflict', role: 'alert', style: textStyle }, t('conflict')))
      if (!busy && (changed || shown.uncertain)) children.push(h('div', { key: 'review' }, h('button', {
        type: 'button', style: buttonStyle, disabled: shown.pendingUnknown,
        onClick: () => controllerRef.current?.keepDraft(),
      }, t(dirty(shown) ? 'keepDraft' : 'acknowledge'))))
      if (!busy && dirty(shown)) children.push(h('div', { key: 'discard' }, h('button', {
        type: 'button', style: buttonStyle, onClick: () => controllerRef.current?.discard(),
      }, t('discardDraft'))))
      children.push(h('div', { key: 'save' }, h('button', {
        type: 'submit', disabled: !saveable,
        style: saveable ? primaryStyle : { ...primaryStyle, opacity: 0.55 },
      }, t('save'))))
    }
    let notice
    if (shown.phase === 'saving') notice = 'saving'
    else if (shown.phase === 'confirming') notice = 'confirming'
    else if (shown.notice === 'notConfirmed') notice = 'notConfirmed'
    else if (shown.notice === 'saved') notice = 'saved'
    if (notice) children.push(h('p', {
      key: 'notice', role: notice === 'notConfirmed' ? 'alert' : 'status', style: textStyle,
    }, t(notice)))
    if (shown.pendingUnknown) children.push(h('p', { key: 'pending', style: textStyle }, t('stillPending')))

    return h('form', { onSubmit: save, style: { display: 'grid', gap: 12, color: 'var(--dsw-alias-label-primary)' } }, children)
  }

  function ConfigSlot({ form, t, view }) {
    if (view === 'summary') return t(summaryKey(form))
    if (view !== 'page') return null
    return h(ConfigPage, { form, t })
  }

  return { ConfigSlot, ...model }
}
