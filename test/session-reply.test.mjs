import test from 'node:test'
import assert from 'node:assert/strict'
import { projectSessionReply } from '../lib/session-reply.js'

const project = (text) => projectSessionReply({ inheritedEventCount: 0, events: [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
] }).reply

for (const [open, close, path] of [
  ['<', '>', String.raw`C:\Private Folder\report 1.md`],
  ['"', '"', '/home/private folder/report 1.md'],
  ["'", "'", 'file:///home/private folder/report 1.md'],
  ['“', '”', String.raw`\\server\private share\report 1.md`],
  ['‘', '’', '/home/private folder/report 1.md'],
  ['「', '」', 'D:/Private Folder/report 1.md'],
  ['『', '』', '//server/private share/report 1.md'],
  ['`', '`', String.raw`\\server\private share\report 1.md`],
]) {
  test(`redacts delimited absolute paths ${open}${close}`, () => {
    console.log(`CASE redact ${open}${close}`)
    assert.equal(project(`before ${open}${path}${close} after`), `before ${open}[path omitted]${close} after`)
  })
}

for (const path of ['/home/private/report.md', String.raw`C:\private\report.md`]) {
  test(`redacts absolute path immediately after colon: ${path}`, () => {
    console.log('CASE redact colon-adjacent absolute path')
    assert.equal(project(`path:${path}`), 'path:[path omitted]')
  })
}

test('ordinary URL and relative link stay visible', () => {
  console.log('CASE keep non-file URL and relative link')
  const text = 'https://example.com/book and [local](notes/readme.md)'
  assert.equal(project(text), text)
})
