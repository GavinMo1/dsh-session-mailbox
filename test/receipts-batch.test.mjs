import test from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

// Receipt batching: several dispatches finishing close together must produce ONE
// message, not one wake each. The batching lives in the plugin's receipt section
// (timers + a per-caller queue), so these tests drive the real listeners through a
// fake ctx and a real (temporary) ticket file.
//
// Same scaffolding as compact-async.test.mjs — this repo ships no node_modules on
// purpose (see AGENTS.md).
register(new URL('./fixtures/host-resolver.mjs', import.meta.url))

const anchorRoot = mkdtempSync(join(tmpdir(), 'mailbox-batch-'))
// Before importing index.js: stateDir() reads the environment at call time, and
// tickets must land in a throwaway directory.
process.env.SESSION_MAILBOX_STATE = mkdtempSync(join(tmpdir(), 'mailbox-batch-state-'))

const { apply } = await import('../index.js')
const { recordDispatchTicket, readTicketTable } = await import('../lib/receiptstore.js')
const receiptsLib = await import('../lib/receipts.js')

const writeStub = (name, source) => {
  const dir = join(anchorRoot, 'node_modules', '@deepseek-ai', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), source)
}
writeFileSync(join(anchorRoot, 'package.json'), JSON.stringify({ name: 'batch-anchor', version: '0.0.0' }))
writeStub('dsh-tools', 'exports.defineTool = (definition) => definition\n')
writeStub('dsh-llm', 'exports.createUserMessage = (message) => message\n')

/** Temporary state directories, so nothing outlives the run. */
const stateDirs = []

test.after(() => {
  rmSync(anchorRoot, { recursive: true, force: true })
  for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true })
})

const CALLER_ID = 'session-caller-0000-00000031'
const TARGET_A = 'session-target-0000-00000032'
const TARGET_B = 'session-target-0000-00000033'
const TARGET_C = 'session-target-0000-00000034'

const makeAgent = (id) => ({
  id,
  status: 'idle',
  session: {
    header: { origin: 'top-level', createdAt: 1, cwd: anchorRoot },
    deriveMessages: () => [{ role: 'assistant', text: '收到，收工。' }],
  },
  inbox: [],
  followup(message) { this.inbox.push(message) },
  steer(message) { this.inbox.push(message) },
})

/**
 * A ctx with the services the receipt path touches. `emit` drives the Cordis
 * events the plugin actually subscribes to, and `dispose` runs whatever
 * `ctx.effect` registered (that is where an unshed batch is reported).
 */
const boot = (config = {}) => {
  // A private state directory per test: the ticket file is the plugin's durable
  // memory, so a case that leaves an open ticket behind must not be visible to
  // the next one.
  const stateDir = mkdtempSync(join(tmpdir(), 'mailbox-batch-state-'))
  process.env.SESSION_MAILBOX_STATE = stateDir
  stateDirs.push(stateDir)
  const registered = new Map()
  const listeners = []
  const disposers = []
  const warnings = []
  const caller = makeAgent(CALLER_ID)
  const targets = { [TARGET_A]: makeAgent(TARGET_A), [TARGET_B]: makeAgent(TARGET_B), [TARGET_C]: makeAgent(TARGET_C) }
  const all = [caller, ...Object.values(targets)]

  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: join(anchorRoot, 'package.json') }
      if (name === 'sessions') return { flush() {} }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      return undefined
    },
    on: (name, listener) => {
      listeners.push({ name, listener })
      return () => {}
    },
    effect: (fn) => {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    logger: { warn: (message) => warnings.push(String(message)) },
    agents: {
      list: () => all,
      get: (id) => all.find((a) => String(a.id) === String(id)),
      withoutInitiator: (send) => send(),
    },
    tools: { register: (definition) => registered.set(definition.name, definition) },
    systemPrompt: { context: () => {}, getContextOrder: () => 0 },
    workspaceRegistry: { archivedSessionIds: [] },
  }

  apply(ctx, config)

  return {
    caller,
    targets,
    warnings,
    emit: (name, payload) => {
      for (const entry of listeners) if (entry.name === name) entry.listener(payload)
    },
    dispose: () => { for (const disposer of disposers) disposer() },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (check, label, ms = 4000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(10)
  }
  throw new Error(label + ' did not happen within ' + ms + 'ms')
}

const textOf = (message) => {
  const part = message?.content?.[0]
  return typeof part?.text === 'string' ? part.text : ''
}

const dispatch = (targetId, name) => {
  recordDispatchTicket({ callerId: CALLER_ID, targetId, at: Date.now(), name })
}

const idle = (harness, id) => harness.emit('agent/status', { status: 'idle', agent: harness.targets[id] })

const bulletCount = (text) => text.split('\n').filter((line) => line.startsWith('- ')).length

test('receipts-in-one-window-become-one-message', async () => {
  console.log('CASE receipts-in-one-window-become-one-message')
  const h = boot({ receiptsQuietMs: 120, receiptsBatchMax: 5 })
  for (const [id, name] of [[TARGET_A, 'alpha'], [TARGET_B, 'beta'], [TARGET_C, 'gamma']]) {
    dispatch(id, name)
    idle(h, id)
  }

  await waitFor(() => h.caller.inbox.length >= 1, 'the batched receipt')
  await sleep(300)   // room for a second message to show up if batching failed

  assert.strictEqual(h.caller.inbox.length, 1, 'three receipts, one message')
  const text = textOf(h.caller.inbox[0])
  assert.match(text, /回执汇总（3 条）/)
  assert.strictEqual(bulletCount(text), 3, 'one line per receipt')
  assert.match(text, /单向通知，不必回应/)
  for (const name of ['alpha', 'beta', 'gamma']) assert.match(text, new RegExp(name))
  // LEGACY followup path: this ctx mounts no `agentLoop`, so the receipt goes out
  // through `deliverNotice` and a resolved followup IS the delivery signal — the
  // ticket closes there. The deferred main path (staged, then closed by the
  // caller actually reading it) is covered by receipts-deferred.test.mjs.
  const table = readTicketTable()
  for (const id of [TARGET_A, TARGET_B, TARGET_C]) {
    assert.strictEqual(receiptsLib.isDone(table, CALLER_ID, id), true, 'ticket closed: ' + id)
  }
  console.log('  one message, ' + bulletCount(text) + ' lines, all tickets closed')
})

test('a-gap-longer-than-the-window-delivers-twice', async () => {
  console.log('CASE a-gap-longer-than-the-window-delivers-twice')
  const h = boot({ receiptsQuietMs: 120, receiptsBatchMax: 5 })
  dispatch(TARGET_A, 'alpha')
  idle(h, TARGET_A)
  await waitFor(() => h.caller.inbox.length === 1, 'the first receipt')

  dispatch(TARGET_B, 'beta')
  idle(h, TARGET_B)
  await waitFor(() => h.caller.inbox.length === 2, 'the second receipt')
  await sleep(250)

  assert.strictEqual(h.caller.inbox.length, 2, 'a quiet gap means a separate message')
  for (const message of h.caller.inbox) {
    const text = textOf(message)
    assert.match(text, /^回执：/, 'each is the single-line form')
    assert.doesNotMatch(text, /回执汇总/, 'no batch header for one item')
  }
  assert.equal(h.warnings.filter((warning) => warning.includes('继续使用 followup')).length, 1)
  console.log('  two separate single-line receipts; one compatibility warning')
})

test('a-full-queue-flushes-without-waiting-out-the-window', async () => {
  console.log('CASE a-full-queue-flushes-without-waiting-out-the-window')
  const h = boot({ receiptsQuietMs: 5000, receiptsBatchMax: 2 })
  const started = Date.now()
  dispatch(TARGET_A, 'alpha')
  idle(h, TARGET_A)
  dispatch(TARGET_B, 'beta')
  idle(h, TARGET_B)

  await waitFor(() => h.caller.inbox.length >= 1, 'the batch', 3000)
  const elapsed = Date.now() - started
  assert.ok(elapsed < 3000, 'the 2nd receipt flushed the queue instead of waiting 5000ms (' + elapsed + 'ms)')
  assert.strictEqual(h.caller.inbox.length, 1)
  assert.strictEqual(bulletCount(textOf(h.caller.inbox[0])), 2)
  console.log('  flushed after ' + elapsed + 'ms with receiptsQuietMs = 5000')
})

test('receipts-off-produces-nothing', async () => {
  console.log('CASE receipts-off-produces-nothing')
  const h = boot({ receipts: 'off', receiptsQuietMs: 50, receiptsBatchMax: 1 })
  dispatch(TARGET_A, 'alpha')
  idle(h, TARGET_A)
  await sleep(900)
  assert.strictEqual(h.caller.inbox.length, 0, 'mode off registers no listener at all')
  console.log('  nothing sent, nothing queued')
})

test('a-lone-receipt-goes-out-when-the-window-expires', async () => {
  console.log('CASE a-lone-receipt-goes-out-when-the-window-expires')
  // The trap this guards: waiting for "enough receipts" would leave a single
  // finished dispatch unreported forever.
  const h = boot({ receiptsQuietMs: 150, receiptsBatchMax: 3 })
  dispatch(TARGET_A, 'alpha')
  idle(h, TARGET_A)

  await waitFor(() => h.caller.inbox.length === 1, 'the single receipt')
  const text = textOf(h.caller.inbox[0])
  assert.match(text, /^回执：alpha \(session-target/)
  assert.match(text, /收到，收工。/)
  assert.doesNotMatch(text, /回执汇总/, 'single form preserved')
  console.log('  single receipt delivered after the window')
})

test('quiet-zero-delivers-each-receipt-immediately', async () => {
  console.log('CASE quiet-zero-delivers-each-receipt-immediately')
  const h = boot({ receiptsQuietMs: 0, receiptsBatchMax: 3 })
  dispatch(TARGET_A, 'alpha')
  dispatch(TARGET_B, 'beta')
  idle(h, TARGET_A)
  idle(h, TARGET_B)

  await waitFor(() => h.caller.inbox.length === 2, 'both receipts')
  for (const message of h.caller.inbox) assert.match(textOf(message), /^回执：/)
  console.log('  two messages, the pre-0.17 behaviour')
})

test('an-undeliverable-batch-is-kept-and-reported', async () => {
  console.log('CASE an-undeliverable-batch-is-kept-and-reported')
  const h = boot({ receiptsQuietMs: 30, receiptsBatchMax: 1 })
  // A ticket whose caller is not live in this process: the batch must not vanish.
  recordDispatchTicket({ callerId: 'session-gone-0000-00000039', targetId: TARGET_A, at: Date.now(), name: 'alpha' })
  idle(h, TARGET_A)

  await waitFor(() => h.warnings.length > 0, 'the warning')
  assert.ok(h.warnings.some((w) => w.includes('undeliverable') && w.includes('1 receipt(s)')), h.warnings.join(' | '))
  assert.strictEqual(h.caller.inbox.length, 0, 'nothing was sent')
  assert.strictEqual(
    receiptsLib.isDone(readTicketTable(), 'session-gone-0000-00000039', TARGET_A),
    false,
    'the ticket stays open, so the receipt can still be produced later',
  )
  // The same shape a REBUILT caller produces: the id in the ticket is live no
  // more, so the receipt cannot be delivered — but the dispatch is still owed,
  // it is not marked delivered, and nothing was staged for a session that is gone.
  const row = readTicketTable()[`session-gone-0000-00000039|${TARGET_A}`]
  assert.strictEqual(row.status, 'open', 'an undeliverable receipt leaves the row open')
  assert.strictEqual(row.owed.length, 1, 'the dispatch is still on the books')
  assert.strictEqual(row.deferredAt, undefined, 'nothing was staged')
  console.log('  warning: ' + h.warnings[0])
})

test('disposal-reports-what-was-never-sent', async () => {
  console.log('CASE disposal-reports-what-was-never-sent')
  const h = boot({ receiptsQuietMs: 5000, receiptsBatchMax: 5 })
  dispatch(TARGET_A, 'alpha')
  idle(h, TARGET_A)
  await sleep(700)          // the queue file has one item, the window has not expired
  assert.strictEqual(h.caller.inbox.length, 0, 'still waiting for company')
  h.dispose()
  assert.ok(h.warnings.some((w) => w.includes('never delivered') && w.includes('1 receipt(s)')), h.warnings.join(' | '))
  console.log('  warning: ' + h.warnings[0])
})
