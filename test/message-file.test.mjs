import test from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { register } from 'node:module'

// `send_session_message({ message_file })` reads the body off disk. These tests
// drive the REAL tool body through a fake ctx, so they cover the whole path a
// caller exercises: the argument gate, the file read, and delivery into the
// target's inbox.
//
// Same two pieces of scaffolding as compact-async.test.mjs, for the same reason
// (this repo ships no node_modules on purpose — see AGENTS.md):
//   1. `index.js` has one bare ESM import (`@deepseek-ai/schemastery`) —
//      test/fixtures/host-resolver.mjs maps just that one.
//   2. `apply()` resolves its host packages with
//      `createRequire(anchor)('@deepseek-ai/dsh-tools')` — so a throwaway anchor
//      with two-line stub packages is built in the OS temp dir below.
register(new URL('./fixtures/host-resolver.mjs', import.meta.url))

const anchorRoot = mkdtempSync(join(tmpdir(), 'mailbox-message-file-'))
// Point the peer/ticket stores at a throwaway directory BEFORE index.js is
// imported: `stateDir()` reads the environment at call time, and these tests
// must never touch the real mailbox state.
process.env.SESSION_MAILBOX_STATE = mkdtempSync(join(tmpdir(), 'mailbox-message-file-state-'))

const { apply } = await import('../index.js')

const writeStub = (name, source) => {
  const dir = join(anchorRoot, 'node_modules', '@deepseek-ai', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0', main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), source)
}
writeFileSync(join(anchorRoot, 'package.json'), JSON.stringify({ name: 'message-file-anchor', version: '0.0.0' }))
writeStub('dsh-tools', 'exports.defineTool = (definition) => definition\n')
writeStub('dsh-llm', 'exports.createUserMessage = (message) => message\n')

// The caller's working directory: relative `message_file` paths must resolve
// against THIS, not against whatever directory the test runner started in.
const workDir = mkdtempSync(join(tmpdir(), 'mailbox-message-file-cwd-'))

test.after(() => {
  rmSync(anchorRoot, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
})

const CALLER_ID = 'session-caller-0000-00000011'
const TARGET_ID = 'session-target-0000-00000012'

const makeAgent = (id, status) => ({
  id,
  status,
  session: { header: { origin: 'top-level', createdAt: 1, cwd: workDir } },
  inbox: [],
  steered: 0,
  followup(message) { this.inbox.push(message) },
  steer(message) { this.steered += 1; this.inbox.push(message) },
})

/** A ctx holding exactly the services `send_session_message` touches. */
const makeCtx = ({ agents }) => {
  const registered = new Map()
  const workspaceRegistry = { archivedSessionIds: [] }
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { installAnchor: join(anchorRoot, 'package.json') }
      if (name === 'sessions') return { flush() {} }
      if (name === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
    on: () => () => {},
    agents: {
      list: () => agents,
      get: (id) => agents.find((a) => String(a.id) === String(id)),
      withoutInitiator: (send) => send(),
    },
    tools: { register: (definition) => registered.set(definition.name, definition) },
    systemPrompt: { context: () => {}, getContextOrder: () => 0 },
    workspaceRegistry,
  }
  return { ctx, registered }
}

const boot = () => {
  const caller = makeAgent(CALLER_ID, 'idle')
  const target = makeAgent(TARGET_ID, 'idle')
  const { ctx, registered } = makeCtx({ agents: [caller, target] })
  apply(ctx, {})
  const tool = registered.get('send_session_message')
  assert.ok(tool !== undefined, 'send_session_message must be registered')
  return { caller, target, tool }
}

/** The delivered text, with the sender header taken off. */
const bodyOf = (message) => {
  const text = message?.content?.[0]?.text
  assert.strictEqual(typeof text, 'string', 'the delivered message carries one text part')
  return text.slice(text.indexOf('\n') + 1)
}

const fileIn = (name, body, encoding = 'utf8') => {
  const path = join(workDir, name)
  writeFileSync(path, body, encoding)
  return path
}

test('file-only-delivers-the-file-verbatim', async () => {
  console.log('CASE file-only-delivers-the-file-verbatim')
  // Written as a RELATIVE path on purpose: proof that resolution is against the
  // caller's cwd, and that `source.path` reports the absolute result.
  const content = '# 一次性报告\n\n正文第一行\n  缩进行保留\n\n最后一行没有换行'
  fileIn('report.md', content)

  const { caller, target, tool } = boot()
  const value = await tool.execute({ agent: TARGET_ID, message_file: 'report.md' }, { agent: caller })

  assert.strictEqual(value.queued, true)
  assert.strictEqual(value.to, TARGET_ID)
  const expectedPath = resolvePath(workDir, 'report.md')
  assert.deepStrictEqual(value.source, { kind: 'file', path: expectedPath, bytes: Buffer.byteLength(content, 'utf8') })
  assert.strictEqual(target.inbox.length, 1, 'the message reached the target inbox')

  // Nothing added: the delivered body is the file, byte for byte. No marker line,
  // no trailing newline, no re-wrap.
  assert.strictEqual(bodyOf(target.inbox[0]), content)
  console.log('  source = ' + JSON.stringify(value.source) + ' | body bytes = ' + Buffer.byteLength(bodyOf(target.inbox[0]), 'utf8'))
})

test('both-message-and-message_file-are-refused', async () => {
  console.log('CASE both-message-and-message_file-are-refused')
  fileIn('both.md', 'from a file')
  const { caller, target, tool } = boot()

  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message: 'inline', message_file: 'both.md' }, { agent: caller }),
    /exactly one of `message`[\s\S]*not both/,
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  refused, target inbox empty')
})

test('neither-message-nor-message_file-is-refused', async () => {
  console.log('CASE neither-message-nor-message_file-is-refused')
  const { caller, target, tool } = boot()

  await assert.rejects(
    tool.execute({ agent: TARGET_ID }, { agent: caller }),
    /exactly one of `message`[\s\S]*neither was given/,
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  refused, target inbox empty')
})

test('missing-path-is-refused-with-the-resolved-absolute-path', async () => {
  console.log('CASE missing-path-is-refused-with-the-resolved-absolute-path')
  const { caller, target, tool } = boot()
  const missing = resolvePath(workDir, 'nope/missing.md')

  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message_file: 'nope/missing.md' }, { agent: caller }),
    (error) => {
      assert.match(error.message, /message_file does not exist/)
      // The absolute path is in the sentence, not just the relative one that was
      // typed: an unresolved path is how a command lands in the wrong repo.
      assert.ok(error.message.includes(missing), 'the error names ' + missing + ', got: ' + error.message)
      return true
    },
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  error = ' + (await tool.execute({ agent: TARGET_ID, message_file: 'nope/missing.md' }, { agent: caller }).catch((e) => e.message)))
})

test('over-256kb-is-refused-with-both-numbers', async () => {
  console.log('CASE over-256kb-is-refused-with-both-numbers')
  const oversize = Buffer.alloc(256 * 1024 + 1, 0x61)
  fileIn('oversize.md', oversize)
  const { caller, target, tool } = boot()

  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message_file: 'oversize.md' }, { agent: caller }),
    (error) => {
      assert.match(error.message, /message_file is too large/)
      assert.ok(error.message.includes(String(oversize.length)), 'the actual size is reported')
      assert.ok(error.message.includes(String(256 * 1024)), 'the limit is reported')
      return true
    },
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  refused at ' + oversize.length + ' bytes (limit ' + 256 * 1024 + ')')
})

test('a-directory-is-refused-as-a-file', async () => {
  console.log('CASE a-directory-is-refused-as-a-file')
  mkdirSync(join(workDir, 'a-directory'), { recursive: true })
  const { caller, target, tool } = boot()

  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message_file: 'a-directory' }, { agent: caller }),
    /message_file is a directory, not a file: .*a-directory$/,
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  refused, target inbox empty')
})

test('empty-and-binary-files-are-refused', async () => {
  console.log('CASE empty-and-binary-files-are-refused')
  fileIn('empty.md', '')
  const binary = Buffer.from([0x23, 0x20, 0x00, 0x41])
  fileIn('binary.md', binary)
  const { caller, target, tool } = boot()

  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message_file: 'empty.md' }, { agent: caller }),
    /message_file is empty \(0 bytes\)/,
  )
  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message_file: 'binary.md' }, { agent: caller }),
    /message_file is not a text file \(it contains a NUL byte\)/,
  )
  assert.strictEqual(target.inbox.length, 0, 'a refused call delivers nothing')
  console.log('  empty file and NUL-byte file both refused')
})

test('inline-message-keeps-its-own-path', async () => {
  console.log('CASE inline-message-keeps-its-own-path')
  // The existing behaviour must not have moved: an inline `message` still
  // delivers, still has no `source` key, and is still validated by maxBytes.
  const { caller, target, tool } = boot()
  const value = await tool.execute({ agent: TARGET_ID, message: 'ping' }, { agent: caller })

  assert.strictEqual(value.queued, true)
  assert.ok(!('source' in value), 'no `source` key for an inline message')
  assert.strictEqual(bodyOf(target.inbox[0]), 'ping')
  await assert.rejects(
    tool.execute({ agent: TARGET_ID, message: '   ' }, { agent: caller }),
    /message must not be empty/,
  )
  console.log('  inline path unchanged; keys = ' + Object.keys(value).join(','))
})
