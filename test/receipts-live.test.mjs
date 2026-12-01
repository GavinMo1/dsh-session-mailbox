// The receipt, end to end through `apply`, with a ctx that only fakes the host
// event bus: the listeners this plugin registers are real, and the test fires the
// two events the host fires (`agent/status`, `session/event`).
//
// What this pins down that the pure tests cannot: that a receipt is sent exactly
// once per dispatch, that `receipts: 'off'` really means off, that a target with
// queued input is not reported as finished, that the receipt goes out as its own
// kind of message and starts no second delivery, and that `list_sessions` shows
// the third `done` state.

import { register } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { STATE_ENV } from '../lib/peerstore.js'
import { readPeers } from '../lib/peerstore.js'
import { readTickets } from '../lib/receiptstore.js'

// index.js resolves its two host packages through the install anchor, exactly as
// it does in the Host process; the fixture teaches the loader to find the stubs.
register(new URL('./fixtures/host-resolver.mjs', import.meta.url))
const { apply } = await import('../index.js')

const anchorRoot = mkdtempSync(join(tmpdir(), 'mailbox-receipts-anchor-'))

const writeStub = (name, source) => {
  const dir = join(anchorRoot, 'node_modules', '@deepseek-ai', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), `${source}\n`)
}

writeStub('dsh-tools', 'exports.defineTool = (definition) => definition')
writeStub('dsh-llm', 'exports.createUserMessage = (message) => message')

test.after(() => {
  rmSync(anchorRoot, { recursive: true, force: true })
})

const CALLER_ID = 'session-00000001'
const TARGET_ID = 'session-00000002'

const makeAgent = (id) => {
  const agent = {
    id,
    status: 'idle',
    // What `deriveMessages()` returns for this session: the model-visible
    // history, which is where the quoted line comes from.
    said: [],
    inbox: { hasPending: false, pushed: [] },
    steered: 0,
    followup(message) { agent.inbox.pushed.push(message) },
    steer(message) { agent.steered += 1; agent.inbox.pushed.push(message) },
  }
  agent.session = {
    header: { origin: 'top-level', createdAt: 1, cwd: '/tmp' },
    deriveMessages() { return agent.said },
  }
  return agent
}

const makeCtx = (agents) => {
  const registered = new Map()
  const listeners = []
  // The archived set is read as a PROPERTY (`ctx.workspaceRegistry`), not through
  // `get()`: a missing one makes delivery fail closed, which these tests do not want.
  const workspaceRegistry = { archivedSessionIds: [] }
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: join(anchorRoot, 'package.json') }
      if (name === 'sessions') return { flush() {} }
      if (name === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
    workspaceRegistry,
    on(name, listener) {
      listeners.push({ name, listener })
      return () => {}
    },
    agents: {
      list: () => agents,
      get: (id) => agents.find((a) => String(a.id) === String(id)),
      withoutInitiator: (send) => send(),
    },
    tools: { register: (definition) => registered.set(definition.name, definition) },
    systemPrompt: { context: () => {}, getContextOrder: () => 0 },
  }
  const emit = (name, ...args) => {
    for (const entry of listeners) {
      if (entry.name === name) entry.listener(...args)
    }
  }
  return { ctx, registered, listeners, emit }
}

/**
 * Fresh state directory per test: the ticket file is the subject of the test.
 *
 * `receiptsQuietMs: 0` by default here on purpose. These tests are about WHEN a
 * receipt is owed and what it carries; the batching window is timed in
 * receipts-batch.test.mjs. A non-zero window would only make every assertion here
 * wait half a minute to see the same thing.
 */
const boot = ({ receipts, receiptsQuietMs = 0, receiptsBatchMax } = {}) => {
  process.env[STATE_ENV] = mkdtempSync(join(tmpdir(), 'mailbox-receipts-state-'))
  const caller = makeAgent(CALLER_ID)
  const target = makeAgent(TARGET_ID)
  const built = makeCtx([caller, target])
  const config = {
    ...(receipts === undefined ? {} : { receipts }),
    receiptsQuietMs,
    ...(receiptsBatchMax === undefined ? {} : { receiptsBatchMax }),
  }
  apply(built.ctx, config)
  return { caller, target, ...built }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (check, label, ms = 2000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  throw new Error(label + ' did not happen within ' + ms + 'ms')
}

const textOf = (message) => {
  const part = message?.content?.[0]
  return typeof part?.text === 'string' ? part.text : ''
}

const receiptsTo = (agent) => agent.inbox.pushed.filter((m) => m?.source?.kind === 'session-receipt')
const peerMessagesTo = (agent) => agent.inbox.pushed.filter((m) => m?.source?.kind === 'agent-message')

/** Dispatch one message and let it land in the target's inbox. */
const dispatch = async (registered, caller, text = '跑一下') => {
  const tool = registered.get('send_session_message')
  assert.ok(tool !== undefined, 'send_session_message must be registered')
  const value = await tool.execute({ agent: TARGET_ID, message: text }, { agent: caller })
  assert.equal(value.queued, true)
}

test('receipt-once-per-dispatch', async () => {
  console.log('CASE receipt-once-per-dispatch')
  const { caller, target, registered, emit } = boot()
  target.said = [
    { role: 'user', content: [{ type: 'text', text: '跑一下' }] },
    { role: 'assistant', content: [{ type: 'text', text: '完成：a3f9\n第二行不该出现在回执里' }] },
  ]
  await dispatch(registered, caller)
  assert.equal(target.inbox.pushed.length, 1, 'the dispatch itself landed')

  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the receipt')
  const message = receiptsTo(caller)[0]
  const text = textOf(message)
  console.log('  ' + text)
  assert.equal(message.source.kind, 'session-receipt')
  assert.equal(message.source.form, 'notice')
  assert.equal(message.source.senderSessionId, TARGET_ID)
  assert.match(text, /^回执：/)
  assert.match(text, new RegExp(TARGET_ID))
  assert.match(text, /期间未回信/)
  assert.match(text, /「完成：a3f9」/)
  assert.ok(!text.includes('第二行'), 'only the first line is quoted')

  // Every later idle of the same dispatch is silent: the ticket is spent.
  emit('agent/status', { agent: target, status: 'running' })
  emit('agent/status', { agent: target, status: 'idle' })
  await sleep(700)
  assert.equal(receiptsTo(caller).length, 1, 'one dispatch, one receipt')
  assert.equal(readTickets().tickets[`${CALLER_ID}|${TARGET_ID}`].status, 'done')
  console.log('  idles emitted: 3, receipts sent: 1')
})

test('receipt-reflects-a-peer-reply', async () => {
  console.log('CASE receipt-reflects-a-peer-reply')
  const { caller, target, registered, emit } = boot()
  await dispatch(registered, caller)
  // The target answers through the mailbox — the same tool, from the other side.
  const tool = registered.get('send_session_message')
  await tool.execute({ agent: CALLER_ID, message: '做完了' }, { agent: target })
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the receipt')
  const text = textOf(receiptsTo(caller)[0])
  console.log('  ' + text)
  assert.match(text, /期间已回信/)
  assert.ok(!text.includes('未回信'))
})

test('receipts-off-sends-nothing', async () => {
  console.log('CASE receipts-off-sends-nothing')
  const { caller, target, registered, emit, listeners } = boot({ receipts: 'off' })
  await dispatch(registered, caller)
  emit('agent/status', { agent: target, status: 'idle' })
  await sleep(700)
  assert.equal(receiptsTo(caller).length, 0, 'off means off')
  assert.deepEqual(listeners, [], 'off registers no listener at all')
  assert.equal(readTickets().kind, 'absent', 'off writes no ticket either')
  // And the listing keeps its old two-state answer.
  const rows = await registered.get('list_sessions').execute({}, { agent: caller })
  const row = rows.find((r) => r.id === TARGET_ID)
  assert.equal(row.reply, 'awaiting', 'without a ticket the third state cannot appear')
})

test('queued-input-suppresses-the-receipt', async () => {
  console.log('CASE queued-input-suppresses-the-receipt')
  const { caller, target, registered, emit } = boot()
  await dispatch(registered, caller)

  // Idle, but the host is about to wake the driver again: not finished.
  target.inbox.hasPending = true
  emit('agent/status', { agent: target, status: 'idle' })
  await sleep(700)
  assert.equal(receiptsTo(caller).length, 0, 'nothing is reported while input is queued')

  // Really idle now.
  target.inbox.hasPending = false
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the receipt after going quiet')
  console.log('  pending=true: 0 receipts, pending=false: 1 receipt')
})

test('a-receipt-starts-no-second-delivery', async () => {
  console.log('CASE a-receipt-starts-no-second-delivery')
  const { caller, target, registered, emit } = boot()
  await dispatch(registered, caller)
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the receipt')
  await sleep(300)

  const receipt = receiptsTo(caller)[0]
  assert.equal(caller.steered, 0, 'a notice is never steered into a running caller')
  assert.equal(target.inbox.pushed.length, 1, 'nothing new reaches the target')
  assert.equal(receiptsTo(target).length, 0, 'the target is told nothing in return')
  assert.equal(peerMessagesTo(caller).length, 0, 'the receipt is not a peer message')
  assert.match(textOf(receipt), /单向通知，不必回应。$/)
  // The peer table still holds exactly the dispatch edge: a receipt is not a
  // reply, so it must not create `target -> caller`.
  const { entries } = readPeers()
  assert.deepEqual(Object.keys(entries), [`${CALLER_ID}|${TARGET_ID}`])
  assert.equal(entries[`${TARGET_ID}|${CALLER_ID}`], undefined)
  console.log('  peer edges: ' + Object.keys(entries).length + ' (' + Object.keys(entries)[0] + ')')
})

test('list-sessions-shows-done', async () => {
  console.log('CASE list-sessions-shows-done')
  const { caller, target, registered, emit } = boot()
  await dispatch(registered, caller)
  const listTool = registered.get('list_sessions')

  const before = await listTool.execute({}, { agent: caller })
  assert.equal(before.find((r) => r.id === TARGET_ID).reply, 'awaiting', 'still waiting while it works')

  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the receipt')
  await sleep(50)

  const after = await listTool.execute({}, { agent: caller })
  const row = after.find((r) => r.id === TARGET_ID)
  assert.equal(row.reply, 'done')
  assert.equal(typeof row.replySince, 'number')
  const rendered = listTool.output.render({}, after)[0].text
  console.log('  ' + rendered)
  assert.match(rendered, /已完工（/)
  assert.match(rendered, /未回信/)
})

test('mode-all-reports-every-turn', async () => {
  console.log('CASE mode-all-reports-every-turn')
  const { caller, target, registered, emit } = boot({ receipts: 'all' })
  await dispatch(registered, caller)

  emit('session/event', target.session, { type: 'turn/end', turn: 1, reason: 'stop' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the first turn receipt')
  emit('session/event', target.session, { type: 'turn/end', turn: 2, reason: 'stop' })
  await waitFor(() => receiptsTo(caller).length === 2, 'the second turn receipt')
  assert.notEqual(textOf(receiptsTo(caller)[0]), undefined)

  // Going quiet ends the ticket without a third notice: that turn was reported.
  emit('agent/status', { agent: target, status: 'idle' })
  await sleep(700)
  assert.equal(receiptsTo(caller).length, 2, 'idle closes the ticket, it does not report it')
  assert.equal(readTickets().tickets[`${CALLER_ID}|${TARGET_ID}`].status, 'done')
  console.log('  turn/end x2 -> 2 receipts; idle -> ticket closed, 0 further notices')
})

test('a-later-dispatch-reopens-the-ticket', async () => {
  console.log('CASE a-later-dispatch-reopens-the-ticket')
  const { caller, target, registered, emit } = boot()
  await dispatch(registered, caller, '第一次')
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 1, 'the first receipt')

  await dispatch(registered, caller, '第二次')
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 2, 'the second receipt')
  assert.match(textOf(receiptsTo(caller)[1]), /^回执：/)
  console.log('  two dispatches, two receipts')
})

test('consecutive-dispatches-are-both-reported', async () => {
  console.log('CASE consecutive-dispatches-are-both-reported')
  const { caller, target, registered, emit } = boot()
  // Two handovers, NEITHER answered yet: the second rewrite must not erase the
  // first, or the caller is never told the first job finished.
  await dispatch(registered, caller, '第一次')
  await sleep(5)   // distinct dispatch instants: they are the receipts' identity
  await dispatch(registered, caller, '第二次')
  emit('agent/status', { agent: target, status: 'idle' })
  await waitFor(() => receiptsTo(caller).length === 2, 'one receipt per dispatch')
  await sleep(50)
  assert.equal(receiptsTo(caller).length, 2, 'two dispatches, two receipts')
  for (const message of receiptsTo(caller)) assert.match(textOf(message), new RegExp(TARGET_ID))
  assert.equal(readTickets().tickets[`${CALLER_ID}|${TARGET_ID}`].status, 'done')
  console.log('  two dispatches, one quiet moment, ' + receiptsTo(caller).length + ' receipts')
})

test('an-archived-caller-is-not-woken-and-the-ticket-says-so', async () => {
  console.log('CASE an-archived-caller-is-not-woken-and-the-ticket-says-so')
  const { caller, target, registered, emit, ctx } = boot()
  ctx.workspaceRegistry.archivedSessionIds = [CALLER_ID]
  await dispatch(registered, caller)
  emit('agent/status', { agent: target, status: 'idle' })

  const row = () => readTickets().tickets[`${CALLER_ID}|${TARGET_ID}`]
  await waitFor(() => row()?.undelivered === 'archived', 'the archived refusal on the ticket')
  assert.equal(receiptsTo(caller).length, 0, 'an archived session is not woken by a receipt')
  assert.equal(row().status, 'open', 'a refused receipt does not close the ticket')
  assert.equal(row().deferredAt, undefined, 'nothing was staged either')
  console.log('  ticket: status=' + row().status + ' undelivered=' + row().undelivered)
})
