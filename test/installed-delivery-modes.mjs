// Run via installed Electron with ELECTRON_RUN_AS_NODE=1; no real model or profile.
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readTicketTable } from '../lib/receiptstore.js'
import { ticketOf } from '../lib/receipts.js'

assert.ok(process.env.SESSION_MAILBOX_STATE, 'supply an isolated temporary state directory')
const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const require = createRequire(anchor)
const load = (name) => require(`@deepseek-ai/${name}`)
const schema = pathToFileURL(require.resolve('@deepseek-ai/schemastery')).href
registerHooks({ resolve(spec, ctx, next) {
  return spec === '@deepseek-ai/schemastery' && ctx.parentURL === new URL('../index.js', import.meta.url).href
    ? { url: schema, shortCircuit: true } : next(spec, ctx)
} })
const plugin = await import('../index.js')
const ctx = new (load('cordis').Context)()
const archivedSessionIds = []
ctx.provide('profileContext', { installAnchor: anchor })
ctx.provide('workspaceRegistry', { archivedSessionIds })
for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-tools',
  'dsh-tool-executor-native', 'dsh-system-prompt', 'dsh-agent-loop']) {
  const mod = load(name)
  ctx.plugin(mod.default ?? { apply: mod.apply, inject: mod.inject })
}
ctx.plugin(plugin, { receiptsQuietMs: 100 })
const within = (promise, label) => Promise.race([
  promise, delay(3000, undefined, { ref: false }).then(() => assert.fail(label)),
])
for (let i = 0; i < 100 && !ctx.get('tools')?.get('send_session_message'); i++) await delay(10)
const loop = ctx.get('agentLoop')
const send = ctx.tools.get('send_session_message')
assert.ok(send && loop)
assert.deepEqual(send.parameters.properties.mode.enum, ['auto', 'queue', 'steer'])


let tool
ctx.tools.register(load('dsh-tools').defineTool({
  name: 'hold_fixture', description: 'Wait for the test to release this tool.', parameters: {},
  output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'released' }] },
  async execute(_args, { signal }) {
    tool.entered.resolve(signal)
    await tool.release.promise
    return 'released'
  },
}))
ctx.on('agent/error', ({ error }) => console.error(error))
let invokeTool = false
ctx.on('llm/stream', async function* () {
  if (invokeTool) {
    invokeTool = false
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'hold', name: 'hold_fixture', arguments: {} } }
  } else {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'fixture answer' } }
  }
  yield { type: 'finish', reason: { kind: 'stop' } }
})
const options = { provider: 'fixture', model: 'capture' }
const caller = await loop.create('mailbox-mode-caller', options)
const dispatch = (target, mode) => send.execute({ agent: target.id, message: 'peer input', ...(mode === undefined ? {} : { mode }) }, { agent: caller })
const initial = () => load('dsh-llm').createUserMessage({
  content: [{ type: 'text', text: 'initial human input' }], source: { kind: 'user' },
})
const startHeld = async (target) => {
  tool = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
  invokeTool = true
  target.followup(initial())
  return within(tool.entered.promise, 'fixture tool never started')
}
const positions = new Map()
ctx.on('agent/pre-step', (event, next) => {
  const own = positions.get(event.agent.id) ?? []
  own.push([event.turn, event.step, event.messages.some((m) => m.source.kind === 'agent-message')])
  positions.set(event.agent.id, own)
  return next()
})

for (const [label, mode, primitive] of [
  ['queue', 'queue', 'followup'], ['steer', 'steer', 'steer'],
  ['explicit-auto', 'auto', 'steer'], ['omitted', undefined, 'steer'],
]) {
  const target = await loop.create(`busy-${label}`, options)
  const signal = await startHeld(target)
  try {
    const result = await within(dispatch(target, mode), 'send waited for the held tool')
    assert.equal(result.primitive, primitive)
    assert.equal(result.statusBefore, 'running')
    assert.equal(result.queued, true)
    assert.equal(signal.aborted, false)
    assert.deepEqual(positions.get(target.id), [[1, 1, false]])
    assert.equal(target.inbox.nextTurn.length, primitive === 'followup' ? 1 : 0)
    assert.equal(target.inbox.nextStep.length, primitive === 'steer' ? 1 : 0)
    assert.equal(ticketOf(readTicketTable(), caller.id, target.id)?.owed.length, 1)
  } finally {
    tool.release.resolve()
    await within(target.whenIdle(), 'held target did not finish')
  }
  const expected = primitive === 'followup'
    ? [[1, 1, false], [1, 2, false], [2, 1, true]]
    : [[1, 1, false], [1, 2, true]]
  assert.deepEqual(positions.get(target.id), expected)
  console.log(`CASE running ${label}: tool not aborted; steps ${JSON.stringify(expected)}; one receipt ticket`)
  if (mode === 'queue') {
    const ticket = () => ticketOf(readTicketTable(), caller.id, target.id)
    for (let i = 0; i < 300 && ticket()?.deferredAt === undefined; i++) await delay(10)
    assert.ok(ticket()?.deferredAt, 'receipt for the queued turn was never staged')
    assert.equal(ticket().status, 'open')
    assert.equal(positions.has(caller.id), false, 'receipt woke the caller')
    caller.followup(initial())
    await within(caller.whenIdle(), 'caller did not read its deferred receipt')
    assert.equal(caller.session.snapshotEvents().filter((e) => e.type === 'user/message'
      && e.data.source.kind === 'session-receipt').length, 1)
    assert.equal(ticket().status, 'done')
    console.log('CASE queue receipt: no autonomous wake; human input consumes receipt and closes ticket')
  }
}

for (const mode of ['queue', 'steer', 'auto', undefined]) {
  const target = await loop.create(`idle-${mode}`, options)
  const result = await dispatch(target, mode)
  assert.equal(result.primitive, 'followup')
  assert.equal(result.statusBefore, 'inactive')
  await within(target.whenIdle(), 'idle target did not finish')
  assert.deepEqual(positions.get(target.id), [[1, 1, true]])
  console.log(`CASE idle ${mode ?? 'omitted'}: followup starts turn 1 step 1`)
}

const invalidTarget = await loop.create('idle-invalid-mode', options)
await assert.rejects(dispatch(invalidTarget, 'typo'), /mode/)
assert.equal(positions.has(invalidTarget.id), false)
assert.equal(ticketOf(readTicketTable(), caller.id, invalidTarget.id), undefined)
console.log('CASE invalid mode: rejected before waking target or writing a receipt ticket')

for (const archive of [false, true]) {
  const target = await loop.create(`stop-${archive}`, options)
  const signal = await startHeld(target)
  try {
    await dispatch(target, 'queue')
    if (archive) {
      archivedSessionIds.push(target.id)
      await ctx.parallel('workspace/session-stop', { sessionId: target.id })
      for (const mode of ['queue', 'steer', 'auto', undefined]) {
        await assert.rejects(dispatch(target, mode), /target session is archived/)
      }
      assert.equal(ticketOf(readTicketTable(), caller.id, target.id)?.owed.length, 1)
    } else {
      // The installed session controller uses keepInbox for an ordinary stop.
      target.cancel({ kind: 'user' }, { keepInbox: true })
    }
    assert.equal(signal.aborted, true)
    assert.equal(target.inbox.nextTurn.length, archive ? 0 : 1)
    const discarded = target.session.snapshotEvents().some((e) => e.type === 'agent/inbox/spliced'
      && e.data.target === 'next-turn' && e.data.outcome === 'canceled')
    assert.equal(discarded, archive)
  } finally {
    tool.release.resolve()
    await within(target.whenIdle(), 'stopped target did not settle')
  }
  assert.deepEqual(positions.get(target.id), [[1, 1, false]])
  if (!archive) {
    target.followup(initial())
    await within(target.whenIdle(), 'preserved input did not drain after a new wake')
    assert.deepEqual(positions.get(target.id), [[1, 1, false], [2, 1, true], [3, 1, false]])
  }
  console.log(`CASE ${archive ? 'stop and archive: canceled splice; all modes refused without new tickets' : 'ordinary stop: pending input preserved until a new wake'}`)
}
