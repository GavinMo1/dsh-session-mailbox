// The DEFERRED path, end to end: a receipt is handed to the in-memory queue and
// only settles its ticket when the caller's own log really receives it.
//
// Why this file exists: `receipts-live` / `receipts-batch` drive a ctx with no
// `agentLoop` service, so they take the legacy `followup` branch and would stay
// green even if `onConsumed` never fired. Here a stub `@deepseek-ai/dsh-agent-loop`
// is resolvable from the install anchor — the plugin's `instanceof AgentLoop` and
// `supportsDeferredReceipts()` checks both pass against it — so the real
// `installDeferredReceipts` listeners are the ones under test.
//
// What it pins down: the ticket is `open` + `deferredAt` while staged (NOT done),
// nothing reaches the caller until it reads, the pre-step hook hands the receipt
// over as the first message of the human's request, consumption closes the ticket,
// and the turn after that gets no copy.

import { createRequire, register } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

register(new URL('./fixtures/host-resolver.mjs', import.meta.url))

const anchorRoot = mkdtempSync(join(tmpdir(), 'mailbox-deferred-anchor-'))
const writeStub = (name, source) => {
  const dir = join(anchorRoot, 'node_modules', '@deepseek-ai', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), `${source}\n`)
}
writeFileSync(join(anchorRoot, 'package.json'), JSON.stringify({ name: 'deferred-anchor', version: '0.0.0' }))

// `supportsDeferredReceipts()` matches three literal fragments of the INSTALLED
// loop artifact; the comments carry them so this stub passes the same check the
// real host does. `AgentLoop` is what the plugin's `instanceof` needs.
writeStub('dsh-agent-loop', `
class AgentLoop {}
exports.AgentLoop = AgentLoop
// dispatch.waterfall('agent/pre-step', { messages: claimed, ...position }, next)
// const step = phase.step + 1;
// this.session.append('user/message', message, { surfaceOp: 'append' });
// const request = this.buildRequest(config, preparedCall, assembly.tools, { turn, step })
`)
writeStub('dsh-tools', 'exports.defineTool = (definition) => definition')
writeStub('dsh-llm', `
let minted = 0
exports.createUserMessage = (message) => ({ ...message, id: message.id ?? 'msg-' + (++minted) })
`)

const require = createRequire(join(anchorRoot, 'package.json'))
const { AgentLoop } = require('@deepseek-ai/dsh-agent-loop')

const stateRoot = mkdtempSync(join(tmpdir(), 'mailbox-deferred-state-'))
process.env.SESSION_MAILBOX_STATE = stateRoot
/** State directories this file creates, so none of them outlives the run. */
const stateDirs = [stateRoot]

const { apply } = await import('../index.js')
const { recordDispatchTicket, recordReceiptDeferred, clearDeferredMarks, readTickets } =
  await import('../lib/receiptstore.js')

test.after(() => {
  rmSync(anchorRoot, { recursive: true, force: true })
  for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true })
})

const CALLER_ID = 'session-deferred-caller'
const TARGET_ID = 'session-deferred-target'

const makeAgent = (id) => {
  const agent = {
    id,
    status: 'idle',
    inbox: { hasPending: false, pushed: [] },
    followup(message) { agent.inbox.pushed.push(message) },
    steer(message) { agent.inbox.pushed.push(message) },
  }
  agent.session = {
    id,
    header: { origin: 'top-level', createdAt: 1, cwd: anchorRoot },
    deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: '收到，收工。' }] }],
  }
  return agent
}

/** A ctx whose `agentLoop` makes the plugin take the deferred branch. */
const boot = () => {
  const registered = new Map()
  const listeners = []
  const caller = makeAgent(CALLER_ID)
  const target = makeAgent(TARGET_ID)
  const agents = [caller, target]
  const agentLoop = new AgentLoop()
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: join(anchorRoot, 'package.json') }
      if (name === 'sessions') return { flush() {} }
      if (name === 'workspaceRegistry') return { archivedSessionIds: [] }
      if (name === 'agentLoop') return agentLoop
      return undefined
    },
    on(name, listener) {
      listeners.push({ name, listener })
      return () => {}
    },
    effect: (fn) => { fn(); return () => {} },
    agents: {
      list: () => agents,
      get: (id) => agents.find((a) => String(a.id) === String(id)),
      withoutInitiator: (send) => send(),
    },
    tools: { register: (definition) => registered.set(definition.name, definition) },
    systemPrompt: { context: () => {}, getContextOrder: () => 0 },
    workspaceRegistry: { archivedSessionIds: [] },
  }
  apply(ctx, { receiptsQuietMs: 0 })
  return { caller, target, registered, listeners }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (check, label, ms = 3000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  throw new Error(label + ' did not happen within ' + ms + 'ms')
}

const row = () => readTickets().tickets[`${CALLER_ID}|${TARGET_ID}`]

/** What the host does for the first step of a human turn: waterfall, then append. */
const preStep = async (listeners, agent, messages) => {
  const hooks = listeners.filter((entry) => entry.name === 'agent/pre-step')
  assert.ok(hooks.length > 0, 'the deferred queue must register an agent/pre-step hook')
  let decision
  for (const hook of hooks) {
    decision = await hook.listener(
      { agent, messages, step: 1, signal: new AbortController().signal },
      () => ({ kind: 'enter', messages }),
    )
  }
  return decision
}

const append = (listeners, session, message) => {
  for (const entry of listeners) {
    if (entry.name === 'session/event') entry.listener(session, { type: 'user/message', data: message })
  }
}

test('deferred-receipt-settles-only-when-read', async () => {
  console.log('CASE deferred-receipt-settles-only-when-read')
  const { caller, target, registered, listeners } = boot()
  const tool = registered.get('send_session_message')
  await tool.execute({ agent: TARGET_ID, message: '跑一下' }, { agent: caller })
  for (const entry of listeners) {
    if (entry.name === 'agent/status') entry.listener({ agent: target, status: 'idle' })
  }

  // Handed over, NOT delivered: the ticket stays open and says so, and the
  // caller was not woken.
  await waitFor(() => row()?.deferredAt !== undefined, 'the receipt was never staged')
  assert.equal(row().status, 'open', 'a staged receipt must not close the ticket')
  assert.equal(row().owed.length, 1)
  assert.equal(caller.inbox.pushed.length, 0, 'the deferred path must not wake the caller')
  console.log('  staged: status=' + row().status + ' owed=' + row().owed.length)

  // The human turn: the receipt is prepended to the request the model sees.
  const human = { id: 'human-1', role: 'user', content: [{ type: 'text', text: '我回来了' }], source: { kind: 'user' } }
  const decision = await preStep(listeners, caller, [human])
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].source.kind, 'session-receipt', 'the receipt goes first')
  assert.equal(decision.messages[1].id, 'human-1', 'the human message is preserved, not replaced')

  // The host appends what the step carried; that is what settles the ticket.
  for (const message of decision.messages) {
    if (message.source.kind === 'session-receipt') append(listeners, caller.session, message)
  }
  await waitFor(() => row()?.status === 'done', 'reading the receipt must close the ticket')
  assert.deepEqual(row().owed, [], 'nothing is owed after the receipt was read')
  assert.equal(row().deferredAt, undefined, 'the staged mark is gone')
  assert.equal(typeof row().doneAt, 'number')
  assert.equal(caller.inbox.pushed.length, 0, 'still no wake: the receipt rode on the human turn')

  // The next human turn carries no copy.
  const again = await preStep(listeners, caller, [
    { id: 'human-2', role: 'user', content: [{ type: 'text', text: '再看一眼' }], source: { kind: 'user' } },
  ])
  assert.equal(again.messages.length, 1, 'a consumed receipt is never handed out twice')
  assert.equal(again.messages[0].id, 'human-2')
  console.log('  consumed: status=' + row().status + '; next turn carried 0 receipts')
})

test('clear-deferred-marks-reopens-an-orphaned-row', async () => {
  console.log('CASE clear-deferred-marks-reopens-an-orphaned-row')
  // A fresh state file: the deferred queue is memory only, so a `deferredAt` left
  // by a previous process describes a batch that no longer exists.
  const clearRoot = mkdtempSync(join(tmpdir(), 'mailbox-deferred-clear-'))
  stateDirs.push(clearRoot)
  process.env.SESSION_MAILBOX_STATE = clearRoot
  const at = Date.now()
  recordDispatchTicket({ callerId: CALLER_ID, targetId: TARGET_ID, at, name: 'target' })
  recordReceiptDeferred({ callerId: CALLER_ID, targetId: TARGET_ID, at: at + 10 })
  assert.equal(typeof row().deferredAt, 'number', 'the mark is on the row')

  assert.equal(clearDeferredMarks().cleared, 1)
  assert.equal(row().deferredAt, undefined, 'the orphaned mark is gone')
  assert.deepEqual(row().owed, [at], 'the dispatch is still owed its receipt')
  assert.equal(row().status, 'open', 'and the row is still open, so a later idle reports it')
  assert.equal(clearDeferredMarks().cleared, 0, 'nothing left to clear is not a write')
  console.log('  cleared=1; owed kept, status=' + row().status)
})
