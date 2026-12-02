// Run via installed Electron with ELECTRON_RUN_AS_NODE=1 (in-memory read handles).
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.ok(process.env.SESSION_MAILBOX_STATE, 'supply an isolated state directory')
const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const load = (name) => require(`@deepseek-ai/${name}`)
const schema = pathToFileURL(require.resolve('@deepseek-ai/schemastery')).href
registerHooks({ resolve(spec, context, next) {
  return spec === '@deepseek-ai/schemastery' && context.parentURL === new URL('../index.js', import.meta.url).href
    ? { url: schema, shortCircuit: true } : next(spec, context)
} })
const plugin = await import('../index.js')
const ctx = new (load('cordis').Context)()
const archivedSessionIds = []
ctx.provide('profileContext', { installAnchor: join(process.env.DSH_INSTALL_DIR, 'package.json') })
ctx.provide('workspaceRegistry', { archivedSessionIds })
for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-agent', 'dsh-llm', 'dsh-tools',
  'dsh-tool-executor-native', 'dsh-system-prompt', 'dsh-agent-loop']) {
  const mod = load(name)
  ctx.plugin(mod.default ?? { apply: mod.apply, inject: mod.inject })
}
const stored = new Map()
const handles = []
ctx.provide('sessionPersistence', {
  async list() { return [...stored.values()].map(({ header }) => ({ header })) },
  async open(id, mode) {
    assert.equal(mode, 'read')
    const { header, events, inheritedEventCount } = stored.get(id)
    const handle = { id, mode, closed: false }
    handles.push(handle)
    return { header, inheritedEventCount, async read() { return { events } }, async close() { handle.closed = true } }
  },
})
class ExactQuery extends load('dsh-session-query').SessionQueryEngine {}
ctx.plugin(ExactQuery, {})
ctx.plugin(plugin, { allow: [], receipts: 'off' })
for (let i = 0; i < 100 && !ctx.get('tools')?.get('read_session_reply'); i++) await delay(10)
const loop = ctx.get('agentLoop')
const tool = ctx.tools.get('read_session_reply')
assert.ok(loop && tool && ctx.get('sessionQuery'))
const llm = load('dsh-llm')
const caller = { id: 'session-fixture-caller', session: ctx.sessions.prepare('session-fixture-caller', {
  meta: { cwd: 'C:/caller' },
}) }
const read = (agent) => tool.execute({ agent }, { agent: caller })
const start = (session, turn) => session.append('turn/start', { turn })
const step = (session, turn, text) => {
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', { turn, step: 1, stream: [], message: llm.createAssistantMessage({
    source: { provider: 'fixture', model: 'fixture' },
    content: [{ type: 'reasoning', text: 'secret reasoning' }, { type: 'text', text }],
  }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
}
const presented = (session, turn, paths) => session.append('deliverables/presented', {
  turn, callId: 'fixture-present', files: paths.map((path) => ({ path, description: 'secret metadata' })),
})
const end = (session, turn, kind = 'completed') => session.append('turn/end', { turn, reason: { kind } })
const save = (session) => stored.set(session.id, {
  header: session.header, events: session.snapshotEvents(), inheritedEventCount: session.inheritedEventCount,
})
const parent = ctx.sessions.prepare('session-fixture-cold', { meta: { cwd: 'D:/target' } })
const detachParent = ctx.sessions.enter(parent)
ctx.sessions.announce(parent)
start(parent, 1)
step(parent, 1, 'Visible: [report](D:/private/reports/report.md); `/home/private/raw.csv`.')
presented(parent, 1, ['D:/private/old.txt'])
presented(parent, 1, ['D:/private/report.md', '\\\\server\\secret\\plot.png'])
end(parent, 1)
const fork = ctx.sessions.prepare('session-fixture-fork', {
  seed: parent.snapshotEvents(), inheritedEventCount: parent.seq, meta: { cwd: 'E:/fork', isSeeded: true },
})
save(fork)
start(parent, 2)
step(parent, 2, 'unfinished assistant text')
save(parent)
detachParent()
assert.equal(ctx.sessions.get(parent.id), undefined)
assert.equal(ctx.agents.get(parent.id), undefined)
const result = await read(parent.id)
assert.deepEqual(result, {
  reply: 'Visible: [report]([path omitted]); `[path omitted]`.',
  files: [{ name: 'report.md' }, { name: 'plot.png' }],
})
assert.equal(ctx.sessions.get(parent.id), undefined)
assert.equal(ctx.agents.get(parent.id), undefined)
assert.deepEqual(handles, [{ id: parent.id, mode: 'read', closed: true }])
assert.equal(caller.session.header.cwd, 'C:/caller')
console.log('CASE cold cross-cwd: read handle only, no agent/session attach; allow=[] does not filter')
console.log('CASE projection: completed visible reply and latest file names only; no reasoning, paths or partial turn')
assert.deepEqual(await read(fork.id), { files: [] })
console.log('CASE fork: inherited reply and presentation excluded')
archivedSessionIds.push(parent.id)
await assert.rejects(read(parent.id), /no addressable top-level session/)
assert.equal(handles.length, 2)
console.log('CASE archived: refused before opening a read handle')
