import test from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

// `create_session({ path, cwd })`: the workspace (sidebar group) follows `path`,
// the effective working directory follows `cwd`. That split lives in the tool
// body — the workspace comes from the registry, the directory from the
// workingDirectory service — so these tests drive the real tool through a fake
// ctx instead of the pure helpers in create.test.mjs.
//
// Same scaffolding as compact-async.test.mjs (this repo ships no node_modules
// on purpose — see AGENTS.md): one ESM mapping for the single bare import, and
// a throwaway anchor carrying two stub host packages.
register(new URL('./fixtures/host-resolver.mjs', import.meta.url))

const anchorRoot = mkdtempSync(join(tmpdir(), 'mailbox-create-cwd-'))
process.env.SESSION_MAILBOX_STATE = mkdtempSync(join(tmpdir(), 'mailbox-create-cwd-state-'))

const { apply } = await import('../index.js')

const writeStub = (name, source) => {
  const dir = join(anchorRoot, 'node_modules', '@deepseek-ai', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), source)
}
writeFileSync(join(anchorRoot, 'package.json'), JSON.stringify({ name: 'create-cwd-anchor', version: '0.0.0' }))
writeStub('dsh-tools', 'exports.defineTool = (definition) => definition\n')
writeStub('dsh-llm', 'exports.createUserMessage = (message) => message\n')

const repoDir = mkdtempSync(join(tmpdir(), 'mailbox-create-cwd-repo-'))
const worktreeDir = mkdtempSync(join(tmpdir(), 'mailbox-create-cwd-worktree-'))

test.after(() => {
  rmSync(anchorRoot, { recursive: true, force: true })
  rmSync(repoDir, { recursive: true, force: true })
  rmSync(worktreeDir, { recursive: true, force: true })
})

const CALLER_ID = 'session-caller-0000-00000021'
const NEW_ID = 'session-new-0000-0000000022'

const makeAgent = (id, cwd) => ({
  id,
  status: 'idle',
  session: { header: { origin: 'top-level', createdAt: 1, cwd } },
  inbox: [],
  followup(message) { this.inbox.push(message) },
  steer(message) { this.inbox.push(message) },
})

/**
 * A ctx with exactly the services `create_session` touches.
 * `calls` records the order of the three observable steps (create / set / prompt)
 * — "the first message goes out after the cd" is a property of that order.
 */
const makeCtx = ({ withWorkingDirectory = true, sessionIds }) => {
  const registered = new Map()
  const calls = []
  const entities = new Map()
  const agents = new Map()

  const registry = {
    archivedSessionIds: [],
    list: () => [...entities.values()],
    get: (id) => entities.get(String(id)),
    create: async (path) => {
      calls.push('workspace-create')
      const existing = [...entities.values()].find((w) => w.path === path)
      if (existing !== undefined) return existing
      const entity = { id: 'ws-' + entities.size, title: path, path, sessionIds: [] }
      entities.set(entity.id, entity)
      return entity
    },
  }

  const workingDirectory = {
    set: async (agent, path, _signal) => {
      calls.push('working-directory-set')
      agent.session.header.workingDirectory = path
      return path
    },
    get: (session) => session.header.workingDirectory ?? session.header.cwd,
  }

  const controller = {
    create: async ({ workspaceId }) => {
      calls.push('session-create')
      const entity = entities.get(String(workspaceId))
      entity.sessionIds.push(NEW_ID)
      agents.set(NEW_ID, makeAgent(NEW_ID, entity.path))
      return { sessionId: NEW_ID }
    },
    prompt: async (request) => {
      calls.push('prompt')
      promptRequests.push(request)
    },
    resolveAgent: async (id) => {
      const agent = agents.get(String(id))
      return agent === undefined ? { error: { code: 'session/not-found' } } : { agent }
    },
  }
  const promptRequests = []

  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: join(anchorRoot, 'package.json') }
      if (name === 'subagents') return { rootOf: () => ctx.get('agents-service').get(CALLER_ID) }
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionController') return controller
      if (name === 'agents-service') return ctx.agents
      if (name === 'workingDirectory') return withWorkingDirectory ? workingDirectory : undefined
      if (name === 'sessions') return { flush() {} }
      return undefined
    },
    on: () => () => {},
    agents: {
      list: () => [...agents.values()],
      get: (id) => agents.get(String(id)),
      withoutInitiator: (send) => send(),
    },
    tools: { register: (definition) => registered.set(definition.name, definition) },
    systemPrompt: { context: () => {}, getContextOrder: () => 0 },
    workspaceRegistry: registry,
  }
  agents.set(CALLER_ID, makeAgent(CALLER_ID, repoDir))
  return { ctx, registered, calls, entities, controller, promptRequests }
}

const boot = (options = {}) => {
  const { ctx, registered, calls, entities, promptRequests } = makeCtx(options)
  apply(ctx, {})
  const tool = registered.get('create_session')
  assert.ok(tool !== undefined, 'create_session must be registered')
  return { caller: ctx.agents.get(CALLER_ID), tool, calls, entities, promptRequests }
}

test('cwd-shifts-the-directory-but-not-the-workspace', async () => {
  console.log('CASE cwd-shifts-the-directory-but-not-the-workspace')
  const { caller, tool, calls, entities, promptRequests } = boot()

  const value = await tool.execute({ path: repoDir, cwd: worktreeDir, prompt: 'run the tests' }, { agent: caller })

  // Session belongs to the repo's workspace; its directory is the worktree.
  assert.strictEqual(value.workspacePath, repoDir, 'the workspace still follows path')
  assert.strictEqual(entities.get(value.workspaceId).path, repoDir, 'the registry record is the repo, not the worktree')
  assert.strictEqual(value.workingDirectory, worktreeDir)
  assert.strictEqual(value.cwdShifted, true)
  assert.strictEqual(value.prompt, 'queued')

  // Order matters: the first prompt is delivered AFTER the cd.
  assert.deepStrictEqual(calls, ['workspace-create', 'session-create', 'working-directory-set', 'prompt'])
  assert.deepStrictEqual(promptRequests[0].content, [{ type: 'text', text: 'run the tests' }])
  console.log('  workspace = ' + value.workspacePath + ' | dir = ' + value.workingDirectory + ' | calls = ' + calls.join(' -> '))
})

test('without-cwd-nothing-changes', async () => {
  console.log('CASE without-cwd-nothing-changes')
  const { caller, tool, calls } = boot()

  const value = await tool.execute({ path: repoDir, prompt: 'hi' }, { agent: caller })

  assert.strictEqual(value.workspacePath, repoDir)
  assert.strictEqual(value.workingDirectory, repoDir, 'no cwd: the session works in its workspace')
  assert.ok(!('cwdShifted' in value), 'no switch, so no claim of one')
  assert.strictEqual(value.prompt, 'queued')
  // No workingDirectory call at all — a deployment without the service still
  // creates sessions exactly as before.
  assert.deepStrictEqual(calls, ['workspace-create', 'session-create', 'prompt'])
  console.log('  calls = ' + calls.join(' -> ') + ' | keys = ' + Object.keys(value).join(','))
})

test('a-missing-or-file-cwd-creates-nothing', async () => {
  console.log('CASE a-missing-or-file-cwd-creates-nothing')
  const filePath = join(repoDir, 'not-a-directory.txt')
  writeFileSync(filePath, 'x')

  {
    const { caller, tool, calls } = boot()
    await assert.rejects(
      tool.execute({ path: repoDir, cwd: join(worktreeDir, 'gone'), prompt: 'x' }, { agent: caller }),
      (error) => {
        assert.match(error.message, /bad cwd \(no such directory\)/)
        assert.ok(error.message.includes(join(worktreeDir, 'gone')), 'the resolved absolute path is in the sentence')
        return true
      },
    )
    assert.deepStrictEqual(calls, [], 'nothing was created: no workspace lookup, no session')
  }
  {
    const { caller, tool, calls } = boot()
    await assert.rejects(
      tool.execute({ path: repoDir, cwd: filePath }, { agent: caller }),
      /cwd is not a directory: .*not-a-directory\.txt$/,
    )
    assert.deepStrictEqual(calls, [], 'a file as cwd also creates nothing')
  }
  console.log('  both refused before any registry or controller call')
})

test('cwd-equal-to-path-switches-nothing', async () => {
  console.log('CASE cwd-equal-to-path-switches-nothing')
  const { caller, tool, calls } = boot()

  const value = await tool.execute({ path: repoDir, cwd: repoDir, prompt: 'hi' }, { agent: caller })

  assert.ok(!calls.includes('working-directory-set'), 'no redundant change event: ' + calls.join(' -> '))
  assert.ok(!('cwdShifted' in value))
  assert.strictEqual(value.workingDirectory, repoDir)
  console.log('  calls = ' + calls.join(' -> '))
})

test('a-missing-workingDirectory-service-refuses-before-creating', async () => {
  console.log('CASE a-missing-workingDirectory-service-refuses-before-creating')
  const { caller, tool, calls } = boot({ withWorkingDirectory: false })

  await assert.rejects(
    tool.execute({ path: repoDir, cwd: worktreeDir }, { agent: caller }),
    /no workingDirectory service[\s\S]*no session was created/,
  )
  assert.ok(!calls.includes('session-create'), 'refused before the session existed: ' + calls.join(' -> '))
  console.log('  calls = ' + (calls.length === 0 ? '(none)' : calls.join(' -> ')))
})

test('a-failed-shift-says-the-session-exists-and-was-not-moved', async () => {
  console.log('CASE a-failed-shift-says-the-session-exists-and-was-not-moved')
  const { ctx, registered } = makeCtx({})
  const wd = ctx.get('workingDirectory')
  const originalSet = wd.set
  const failing = { ...wd, set: async () => { throw new Error('directory vanished') } }
  const patched = { ...ctx, get: (name) => (name === 'workingDirectory' ? failing : ctx.get(name)) }
  apply(patched, {})
  const tool = registered.get('create_session')

  await assert.rejects(
    tool.execute({ path: repoDir, cwd: worktreeDir }, { agent: ctx.agents.get(CALLER_ID) }),
    (error) => {
      assert.match(error.message, /was created in workspace/)
      assert.match(error.message, /working directory was NOT switched to/)
      assert.match(error.message, /directory vanished/)
      return true
    },
  )
  assert.strictEqual(typeof originalSet, 'function', 'the real set is untouched')
  console.log('  refusal reports "created, not moved" instead of pretending success')
})
