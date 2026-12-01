// Pure logic for dispatch receipts. No ctx, no files, no clock.
//
// What these pin down: the one line the dispatcher reads, the ticket lifecycle
// behind "exactly one receipt per dispatch", and the message source that keeps a
// receipt apart from a human's input and from a peer's message.

import test from 'node:test'
import assert from 'node:assert/strict'
import * as receipts from '../lib/receipts.js'

test('first-line', () => {
  console.log('CASE first-line')
  // The first line WITH CONTENT: a leading blank line is not the first line.
  assert.equal(receipts.firstLine('\n\n  完成：a3f9  '), '完成：a3f9')
  // Multi-line answers collapse to their first line only.
  assert.equal(receipts.firstLine('第一行\n第二行'), '第一行')
  // Interior whitespace collapses so a table row cannot break the notice.
  assert.equal(receipts.firstLine('a\t\tb   c'), 'a b c')
  assert.equal(receipts.firstLine(''), '')
  assert.equal(receipts.firstLine(undefined), '')
  assert.equal(receipts.firstLine('   \n\t\n'), '')
  const long = 'x'.repeat(200)
  const bounded = receipts.firstLine(long)
  assert.equal(bounded.length, receipts.LINE_LIMIT, 'a bounded line is exactly LINE_LIMIT characters')
  assert.ok(bounded.endsWith('…'), 'a truncated line ends with an ellipsis')
  // A line of exactly the limit is not truncated: no ellipsis is spent on it.
  assert.equal(receipts.firstLine('y'.repeat(receipts.LINE_LIMIT)), 'y'.repeat(receipts.LINE_LIMIT))
  console.log('  limit=' + receipts.LINE_LIMIT + ' truncated length=' + bounded.length)
})

test('elapsed-text', () => {
  console.log('CASE elapsed-text')
  assert.equal(receipts.elapsedText(0), '不到 1 秒')
  assert.equal(receipts.elapsedText(-5), '不到 1 秒')
  assert.equal(receipts.elapsedText(undefined), '不到 1 秒')
  assert.equal(receipts.elapsedText(999), '不到 1 秒')
  assert.equal(receipts.elapsedText(1000), '1 秒')
  assert.equal(receipts.elapsedText(59_000), '59 秒')
  assert.equal(receipts.elapsedText(60_000), '1 分')
  assert.equal(receipts.elapsedText(200_000), '3 分 20 秒')
  assert.equal(receipts.elapsedText(3_600_000), '1 小时')
  assert.equal(receipts.elapsedText(3_900_000), '1 小时 5 分')
  console.log('  200000ms = ' + receipts.elapsedText(200_000))
})

test('receipt-text-unreplied', () => {
  console.log('CASE receipt-text-unreplied')
  const text = receipts.receiptText({
    name: 'worker',
    id: 'session-abc',
    elapsedMs: 200_000,
    line: '完成：a3f9',
    replied: false,
  })
  console.log('  ' + text)
  assert.match(text, /^回执：/)
  assert.match(text, /worker \(session-abc\)/)
  assert.match(text, /用时 3 分 20 秒/)
  assert.match(text, /期间未回信/)
  assert.match(text, /本轮最后一行「完成：a3f9」/)
  // A notice, never an instruction: it says so, and it never asks for anything.
  assert.match(text, /单向通知，不必回应/)
  assert.ok(!text.includes('？') && !text.includes('?'), 'a receipt carries no question')
  // One line: the whole point is that it cannot push anything off the screen.
  assert.ok(!text.includes('\n'), 'a receipt is one line')
})

test('receipt-text-replied', () => {
  console.log('CASE receipt-text-replied')
  const replied = receipts.receiptText({
    name: 'worker',
    id: 'session-abc',
    elapsedMs: 5000,
    line: '好',
    replied: true,
  })
  console.log('  ' + replied)
  assert.match(replied, /期间已回信/)
  assert.ok(!replied.includes('未回信'), 'the two wordings are mutually exclusive')
  // No name on the ticket: the id alone still identifies the session.
  const unnamed = receipts.receiptText({ id: 'session-abc', elapsedMs: 5000, line: '', replied: false })
  assert.match(unnamed, /^回执：session-abc 已结束这一轮/)
  assert.match(unnamed, /本轮没有文本产出/)
})

test('ticket-lifecycle', () => {
  console.log('CASE ticket-lifecycle')
  const at = 1_700_000_000_000
  let tickets = receipts.openTicket({}, { callerId: 'c1', targetId: 't1', at, name: 'worker' })
  const open = receipts.ticketOf(tickets, 'c1', 't1')
  assert.deepEqual(
    { callerId: open.callerId, targetId: open.targetId, at: open.at, name: open.name, status: open.status },
    { callerId: 'c1', targetId: 't1', at, name: 'worker', status: 'open' },
  )
  assert.equal(receipts.isDone(tickets, 'c1', 't1'), false)
  // The lookup the listener needs: by TARGET, because the event names the target.
  assert.equal(receipts.openTicketsFor(tickets, 't1').length, 1)
  assert.equal(receipts.openTicketsFor(tickets, 'c1').length, 0, 'a ticket is not open by its caller')

  tickets = receipts.closeTicket(tickets, 'c1', 't1', at + 1000)
  assert.equal(receipts.isDone(tickets, 'c1', 't1'), true)
  assert.equal(receipts.openTicketsFor(tickets, 't1').length, 0, 'a closed ticket is never picked up again')
  assert.equal(receipts.ticketOf(tickets, 'c1', 't1').doneAt, at + 1000)

  // Closing twice changes nothing: the second attempt cannot make it look new.
  const again = receipts.closeTicket(tickets, 'c1', 't1', at + 2000)
  assert.equal(receipts.ticketOf(again, 'c1', 't1').status, 'done')
  assert.equal(receipts.ticketOf(again, 'c1', 't1').doneAt, at + 1000, 'the first receipt owns the timestamp')

  // A second dispatch to the same target re-opens it, timestamp and all.
  const reopened = receipts.openTicket(tickets, { callerId: 'c1', targetId: 't1', at: at + 5000, name: 'worker' })
  assert.equal(receipts.isDone(reopened, 'c1', 't1'), false)
  assert.equal(receipts.ticketOf(reopened, 'c1', 't1').at, at + 5000)

  // Refusals: self dispatch, empty ids, junk instants.
  const base = {}
  assert.deepEqual(receipts.openTicket(base, { callerId: 'c1', targetId: 'c1', at }), {}, 'no self ticket')
  assert.deepEqual(receipts.openTicket(base, { callerId: '', targetId: 't1', at }), {})
  assert.deepEqual(receipts.openTicket(base, { callerId: 'c1', targetId: 't1', at: 'now' }), {}, 'a string is not an instant')
  assert.equal(receipts.ticketOf(base, 'c1', 't1'), undefined)
  console.log('  open -> close -> reopen keeps exactly one row per pair')
})

test('ticket-owed-list', () => {
  console.log('CASE ticket-owed-list')
  const at = 1_700_000_000_000
  let tickets = receipts.openTicket({}, { callerId: 'c1', targetId: 't1', at, name: 'worker' })
  assert.deepEqual(receipts.ticketOf(tickets, 'c1', 't1').owed, [at], 'one dispatch, one owed receipt')

  // A second dispatch BEFORE the first receipt was produced must not erase it:
  // that overwrite is what lost a receipt on 2026-12-01.
  tickets = receipts.openTicket(tickets, { callerId: 'c1', targetId: 't1', at: at + 60_000, name: 'worker' })
  const both = receipts.ticketOf(tickets, 'c1', 't1')
  assert.deepEqual(both.owed, [at, at + 60_000], 'both dispatches stay owed')
  assert.equal(both.at, at + 60_000, 'the row still remembers the newest dispatch')

  // A receipt born from dispatch #1 cannot settle dispatch #2.
  tickets = receipts.closeTicket(tickets, 'c1', 't1', at + 70_000, [at])
  assert.equal(receipts.isDone(tickets, 'c1', 't1'), false, 'one answered dispatch does not close the row')
  assert.deepEqual(receipts.ticketOf(tickets, 'c1', 't1').owed, [at + 60_000])

  // Staged (handed over, unread) and refused are recorded states, never `done`.
  tickets = receipts.markDeferred(tickets, 'c1', 't1', at + 71_000)
  const staged = receipts.ticketOf(tickets, 'c1', 't1')
  assert.equal(staged.deferredAt, at + 71_000)
  assert.equal(staged.status, 'open')
  tickets = receipts.markUndelivered(tickets, 'c1', 't1', 'archived')
  const refused = receipts.ticketOf(tickets, 'c1', 't1')
  assert.equal(refused.undelivered, 'archived')
  assert.equal(refused.deferredAt, undefined, 'a refusal supersedes the staged mark')
  assert.equal(refused.status, 'open', 'a refused receipt leaves the ticket open')

  // The last outstanding dispatch closes the row for good.
  tickets = receipts.closeTicket(tickets, 'c1', 't1', at + 80_000, [at + 60_000])
  const closed = receipts.ticketOf(tickets, 'c1', 't1')
  assert.equal(closed.status, 'done')
  assert.deepEqual(closed.owed, [])
  assert.equal(closed.undelivered, undefined, 'a closed row carries no refusal')
  assert.equal(closed.deferredAt, undefined)

  // A dispatch after a closed receipt starts from an empty slate.
  tickets = receipts.openTicket(tickets, { callerId: 'c1', targetId: 't1', at: at + 90_000 })
  assert.deepEqual(receipts.ticketOf(tickets, 'c1', 't1').owed, [at + 90_000])

  // Rows written by an older version have no list: open reads as one dispatch,
  // done as none, and a junk list is filtered rather than trusted.
  assert.deepEqual(receipts.owedOf({ at, status: 'open' }), [at])
  assert.deepEqual(receipts.owedOf({ at, status: 'done' }), [])
  assert.deepEqual(receipts.owedOf({ at, status: 'open', owed: [at + 5, 'x', at + 5, at] }), [at, at + 5])
  console.log('  owed=[dispatch, dispatch]; one receipt settles one dispatch')
})

test('source-shape', () => {
  console.log('CASE source-shape')
  const summary = 'x'.repeat(receipts.SUMMARY_LIMIT + 40)
  const source = receipts.receiptSource({ targetId: 'session-abc', dispatchedAt: 1_700_000_000_000, summary })
  assert.equal(source.kind, 'session-receipt')
  assert.notEqual(source.kind, 'user')
  assert.notEqual(source.kind, 'agent-message', 'a receipt is not a peer message')
  assert.notEqual(source.kind, 'plugin', 'the host rejects the catch-all kind')
  assert.equal(source.form, 'notice', "the host's own form for a one-off account")
  assert.equal(source.senderSessionId, 'session-abc')
  assert.equal(source.dispatchedAt, 1_700_000_000_000)
  assert.equal(source.summary.length, receipts.SUMMARY_LIMIT, 'a notice summary is bounded')
  assert.ok(source.summary.endsWith('…'))
  const short = receipts.receiptSource({ targetId: 'x', dispatchedAt: 1, summary: '短' })
  assert.equal(short.summary, '短', 'a short summary is left alone')
  console.log('  kind=' + source.kind + ' form=' + source.form + ' summary len=' + source.summary.length)
})

test('sanitize-and-prune', () => {
  console.log('CASE sanitize-and-prune')
  const dirty = {
    'c1|t1': { at: 1_700_000_000_000, name: 'worker', status: 'done', doneAt: 1_700_000_001_000 },
    'c1|t2': { at: 'later', status: 'open' },      // junk instant
    'nokey': { at: 1 },                            // junk key
    'c1|t3': null,                                 // junk row
    'c1|t4': { at: 1_700_000_000_500, status: 'weird' },  // unknown status reads as open
  }
  const clean = receipts.sanitizeTickets(dirty)
  assert.deepEqual(Object.keys(clean).sort(), ['c1|t1', 'c1|t4'])
  assert.equal(clean['c1|t1'].status, 'done')
  assert.equal(clean['c1|t1'].doneAt, 1_700_000_001_000)
  assert.equal(clean['c1|t4'].status, 'open')

  const many = {}
  for (let i = 0; i < 10; i += 1) {
    many['c1|t' + i] = { at: 1_700_000_000_000 + i * 1000, status: 'open' }
  }
  const { kept, dropped } = receipts.pruneTickets(many, 3)
  assert.equal(dropped, 7)
  assert.deepEqual(Object.keys(kept).sort(), ['c1|t7', 'c1|t8', 'c1|t9'], 'the most recent are kept')
  console.log('  dropped=' + dropped + ' kept=' + Object.keys(kept).length)
})

test('batch-text', () => {
  console.log('CASE batch-text')
  const item = (id, name, line) => ({ id, name, elapsedMs: 58_000, line, replied: false })
  const one = receipts.receiptBatchText([item('session-a', 'alpha', '收到，收工。')])
  // One receipt is not a batch: the single-line format is unchanged.
  assert.equal(one, receipts.receiptText({ id: 'session-a', name: 'alpha', elapsedMs: 58_000, line: '收到，收工。', replied: false }))
  assert.ok(one.startsWith('回执：alpha (session-a)'))

  const many = receipts.receiptBatchText([
    item('session-a', 'alpha', '收到，收工。'),
    { id: 'session-b', elapsedMs: 2_000, line: '', replied: true },
  ])
  const lines = many.split('\n')
  assert.equal(lines[0], '回执汇总（2 条）')
  assert.equal(lines[1], '')
  assert.match(lines[2], /^- alpha \(session-a\) · 已结束这一轮 · 用时 58 秒 · 末行「收到，收工。」 · 期间未回信$/)
  // No label: the bare id, and a turn with no text says so.
  assert.match(lines[3], /^- session-b · 已结束这一轮 · 用时 2 秒 · 本轮没有文本产出 · 期间已回信$/)
  assert.equal(lines[4], '')
  assert.equal(lines[5], '单向通知，不必回应。')
  assert.equal(lines.length, 6)

  assert.equal(receipts.receiptBatchText([]), '')
  console.log('  single = one line; two = header + 2 bullets + closing notice')
})
