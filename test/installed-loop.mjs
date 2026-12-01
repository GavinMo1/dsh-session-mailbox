// Run via the installed Electron with ELECTRON_RUN_AS_NODE=1; no real model.
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { recordDispatchTicket, readTicketTable } from '../lib/receiptstore.js'
import { isDone } from '../lib/receipts.js'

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
  for (let i = 0; i < 200 && !targets.every((target) => isDone(readTicketTable(), caller.id, target.id)); i++) await delay(10)
  assert.ok(targets.every((target) => isDone(readTicketTable(), caller.id, target.id)), 'receipt batch not produced')
  const own = () => requests.filter((request) => request.sessionId === caller.id)
  assert.equal(own().length, 0, 'receipt woke the caller')
  caller.followup(message('next ordinary input'))
  await caller.whenIdle()
  assert.equal(own().length, 1)
  const receipts = own()[0].messages.filter((m) => m.source.kind === 'session-receipt')
  assert.equal(receipts.length, 1)
  assert.match(receipts[0].content[0].text, count === 1 ? /^回执：/ : /回执汇总（2 条）/)
  for (const target of targets) assert.ok(receipts[0].content[0].text.includes(target.id))
  caller.followup(message('next ordinary input again'))
  await caller.whenIdle()
  assert.equal(own().length, 2)
  assert.equal(own()[1].messages.filter((m) => m.source.kind === 'session-receipt').length, 1)
  assert.equal(caller.session.snapshotEvents().filter((e) => e.type === 'user/message' && e.data.source.kind === 'session-receipt').length, 1)
  console.log(`PASS ${count === 1 ? 'single' : 'batch'}: receipt-only calls=0; first user request=1 receipt; no duplicate on second request`)
}
