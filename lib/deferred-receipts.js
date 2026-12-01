// Conservative checks against the installed loop artifact, not its version.
export function supportsDeferredReceipts(code) {
  return /["']agent\/pre-step["'],\s*\{\s*messages:\s*claimed,/.test(code)
    && /const step = phase\.step \+ 1;/.test(code)
    && /this\.session\.append\(["']user\/message["'], message, \{ surfaceOp: ["']append["'] \}\);[\s\S]{0,500}const request = this\.buildRequest\(/.test(code)
}

export function installDeferredReceipts(ctx) {
  // Key by session identity so reopening within the same plugin lifetime
  // does not strand a batch on an old Session object.
  const queues = new Map()
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const pending = step === 1 && messages.some((m) => m.source.kind === 'user')
      ? queues.get(String(agent.session.id)) : undefined
    const decision = await next()
    if (!pending?.length || signal.aborted || decision.kind !== 'enter'
      || !decision.messages.some((m) => m.source.kind === 'user')) return decision
    const present = new Set(decision.messages.map((m) => m.id))
    return { ...decision, messages: [...pending.filter((m) => !present.has(m.id)), ...decision.messages] }
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'session-receipt') return
    const id = String(session.id)
    const pending = queues.get(id)
    if (!pending) return
    const remaining = pending.filter((m) => m.id !== event.data.id)
    if (remaining.length) queues.set(id, remaining)
    else queues.delete(id)
  })
  return (session, message) => {
    const id = String(session.id)
    queues.set(id, [...(queues.get(id) ?? []), message])
  }
}
