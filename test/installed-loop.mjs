// Run via the installed Electron with ELECTRON_RUN_AS_NODE=1; no real model.
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { recordDispatchTicket, readTicketTable } from '../lib/receiptstore.js'
import { isDone, ticketOf } from '../lib/receipts.js'

assert.ok(process.env.SESSION_MAILBOX_STATE, 'supply an isolated temporary state directory')
const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const require = createRequire(anchor)
const schema = pathToFileURL(require.resolve('@deepseek-ai/schemastery')).href
registerHooks({ resolve(spec, ctx, next) {
  return spec === '@deepseek-ai/schemastery' && ctx.parentURL === new URL('../index.js', import.meta.url).href
    ? { url: schema, shortCircuit: true } : next(spec, ctx)
} })
const plugin = await import('../index.js')
const load = (name) => require(`@deepseek-ai/${name}`)
const ctx = new (load('cordis').Context)()
for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-tools',
  'dsh-tool-executor-native', 'dsh-system-prompt', 'dsh-agent-loop']) {
  const mod = load(name)
  ctx.plugin(mod.default ?? { apply: mod.apply, inject: mod.inject })
}
for (let i = 0; i < 100 && !ctx.get('agentLoop'); i++) await delay(10)
const loop = ctx.get('agentLoop')
assert.ok(loop)
const requests = []
ctx.on('agent/error', ({ error }) => console.error(error))
ctx.on('llm/stream', async function* (request) {
  requests.push(request)
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fixture answer' } }
  yield { type: 'finish', reason: { kind: 'stop' } }
})
ctx.provide('profileContext', { installAnchor: anchor })
ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
const message = (text, kind = 'user') => load('dsh-llm').createUserMessage({
  content: [{ type: 'text', text }], source: kind === 'user' ? { kind } : { kind, form: 'relay' },
})
ctx.plugin(plugin, { receiptsQuietMs: 100, receiptsBatchMax: 2 })
await delay(50)
const options = { provider: 'fixture', model: 'capture' }
for (const count of [1, 2]) {
  const caller = await loop.create(`caller-${count}`, options)
  const targets = await Promise.all(Array.from({ length: count }, (_, i) => loop.create(`target-${count}-${i}`, options)))
  for (const target of targets) {
    recordDispatchTicket({ callerId: caller.id, targetId: target.id, at: Date.now(), name: target.id })
    target.followup(message('finish work'))
  }
  await Promise.all(targets.map((target) => target.whenIdle()))
  // "Produced" now means HANDED TO THE DEFERRED QUEUE (`deferredAt`), not
  // delivered: the ticket is closed later, by the caller actually reading it.
  const staged = () => targets.every((target) => ticketOf(readTicketTable(), caller.id, target.id)?.deferredAt !== undefined)
  for (let i = 0; i < 200 && !staged(); i++) await delay(10)
  assert.ok(staged(), 'receipt batch not produced')
  assert.ok(
    targets.every((target) => !isDone(readTicketTable(), caller.id, target.id)),
    'a handover must not close the ticket',
  )
  const own = () => requests.filter((request) => request.sessionId === caller.id)
  assert.equal(own().length, 0, 'receipt woke the caller')
  caller.followup(message('next ordinary input'))
  await caller.whenIdle()
  assert.equal(own().length, 1)
  const receipts = own()[0].messages.filter((m) => m.source.kind === 'session-receipt')
  assert.equal(receipts.length, 1)
  assert.match(receipts[0].content[0].text, count === 1 ? /^回执：/ : /回执汇总（2 条）/)
  for (const target of targets) assert.ok(receipts[0].content[0].text.includes(target.id))
  // Reading it is what settles the ticket.
  for (let i = 0; i < 200 && !targets.every((target) => isDone(readTicketTable(), caller.id, target.id)); i++) await delay(10)
  assert.ok(
    targets.every((target) => isDone(readTicketTable(), caller.id, target.id)),
    'reading the receipt must close the ticket',
  )
  caller.followup(message('next ordinary input again'))
  await caller.whenIdle()
  assert.equal(own().length, 2)
  assert.equal(own()[1].messages.filter((m) => m.source.kind === 'session-receipt').length, 1)
  assert.equal(caller.session.snapshotEvents().filter((e) => e.type === 'user/message' && e.data.source.kind === 'session-receipt').length, 1)
  console.log(`PASS ${count === 1 ? 'single' : 'batch'}: receipt-only calls=0; first user request=1 receipt; no duplicate on second request`)
}

// ---------------------------------------------------------------------------
// CASE consecutive: the SAME caller dispatches to the SAME target twice before
// either receipt has been consumed, then receives ONE human input. Both
// receipts must arrive (one batch or two messages — both pass).
//
// The twice-dispatched pair is the shape that lost a receipt in production on
// 2026-12-01: 13:44:13 dispatch #1, target quiet at 13:44:56, 13:48:16 one human
// input (no receipt in the caller's log), 13:48:21 dispatch #2 rewrote the same
// `caller|target` ticket, 13:52:46 only dispatch #2's receipt arrived.
//
// Two gaps are covered, because the loss depends on where the second dispatch
// lands relative to the first receipt:
//   * `wide`  — after dispatch #1's receipt reached the deferred queue.
//   * `tight` — inside the plugin's 500ms idle-settle window, i.e. while the
//               target is already busy with job two. THIS is the one that lost
//               the first receipt before the fix: the settle bailed on `busy`,
//               and by its next chance the ticket had been rewritten, so the
//               older dispatch no longer existed anywhere.
// ---------------------------------------------------------------------------
const waitFor = async (predicate, why) => {
  for (let i = 0; i < 400 && !predicate(); i++) await delay(10)
  assert.ok(predicate(), why)
}

/** Receipts in one request, counting a batch as its bullets. */
const countReceipts = (messages) => messages.reduce((total, m) => {
  if (m.source.kind !== 'session-receipt') return total
  const body = m.content[0].text
  const batch = /回执汇总（(\d+) 条）/.exec(body)
  return total + (batch === null ? 1 : Number(batch[1]))
}, 0)

const consecutive = async (gap) => {
  const label = 'consecutive-' + gap
  const caller = await loop.create('caller-' + label, options)
  const target = await loop.create('target-' + label, options)
  const mine = () => requests.filter((request) => request.sessionId === caller.id)
  const logged = () => caller.session.snapshotEvents()
    .filter((e) => e.type === 'user/message' && e.data.source.kind === 'session-receipt')
  // A batch is ONE `user/message` event carrying several receipts.
  const loggedCount = () => logged().reduce((total, e) => {
    const batch = /回执汇总（(\d+) 条）/.exec(e.data.content[0].text)
    return total + (batch === null ? 1 : Number(batch[1]))
  }, 0)
  const ticket = () => ticketOf(readTicketTable(), caller.id, target.id)

  // Dispatch #1.
  recordDispatchTicket({ callerId: caller.id, targetId: target.id, at: Date.now(), name: target.id })
  target.followup(message('job one'))
  await target.whenIdle()
  if (gap === 'wide') {
    await waitFor(() => ticket()?.deferredAt !== undefined, label + ': dispatch #1 receipt never reached the deferred queue')
    assert.equal(ticket().status, 'open', label + ': handed over must not read as delivered')
    assert.deepEqual(ticket().owed.length, 1, label + ': one outstanding dispatch')
  }
  assert.equal(mine().length, 0, label + ': a receipt woke the caller')

  // Dispatch #2 to the SAME target. `tight` fires before the first settle.
  const secondAt = Date.now()
  recordDispatchTicket({ callerId: caller.id, targetId: target.id, at: secondAt, name: target.id })
  target.followup(message('job two'))
  await target.whenIdle()
  // Staged means a handover happened AFTER dispatch #2, so both are waiting for
  // the caller: `deferredAt` is stamped by each handoff.
  await waitFor(
    () => (ticket()?.deferredAt ?? 0) > secondAt,
    label + ': no receipt was staged for the pair after the second dispatch',
  )
  assert.deepEqual(ticket().owed.length, 2, label + ': both dispatches are still owed')
  assert.equal(mine().length, 0, label + ': a receipt woke the caller')

  // ONE human input. Both receipts are owed to it.
  caller.followup(message('one human input'))
  await caller.whenIdle()
  const first = mine()
  assert.equal(first.length, 1, label + ': the human input produced a single caller request')
  const shown = first[0].messages
    .filter((m) => m.source.kind === 'session-receipt')
    .map((m) => m.content[0].text.replace(/\s+/g, ' ').slice(0, 70))
  assert.equal(countReceipts(first[0].messages), 2, label + ': expected both receipts, got ' + JSON.stringify(shown))
  assert.ok(shown.some((text) => /target-/.test(text)), label + ': the receipts must name the target')
  assert.equal(loggedCount(), 2, label + ": both receipts are in the caller's log, not just in the request")
  await waitFor(() => ticket()?.status === 'done', label + ': the ticket closes when the receipts are read, not when they are handed over')
  console.log('CASE ' + label + ' receipts:', JSON.stringify(shown))

  // And exactly once: the next human turn brings no copy.
  caller.followup(message('a later ordinary input'))
  await caller.whenIdle()
  assert.equal(mine().length, 2)
  await delay(50)
  assert.equal(loggedCount(), 2, label + ': a receipt was delivered twice')
  console.log(`PASS ${label}: ticket stayed open while staged, both receipts arrived with the first human input, nothing duplicated`)
}

await consecutive('tight')
await consecutive('wide')
