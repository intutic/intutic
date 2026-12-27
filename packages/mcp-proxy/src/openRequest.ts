/**
 * openRequest.ts — which open request a server line answers.
 *
 * One rule, read by the response gate (`processServerLine`, proxy.ts) and by
 * the chaos injector (chaos.ts), so the two never disagree about which line
 * is a call's answer.
 *
 * @module
 */

/**
 * The envelope is never redacted (a client routes on it, and does not show it
 * to the model), so it must be what JSON-RPC says it is: `jsonrpc` "2.0", a
 * string `method` if any, and an `id`, if any, that is a string, a number or
 * null. A line whose envelope is anything else is not a message.
 */
export function isEnvelope(msg: object): boolean {
  const { jsonrpc, id, method } = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown }
  return (
    jsonrpc === '2.0' &&
    (method === undefined || typeof method === 'string') &&
    (id === undefined || id === null || typeof id === 'string' || typeof id === 'number')
  )
}

/** A line carrying a result or an error: the answer to a request, or to nothing. */
export function isAnswer(msg: unknown): msg is { id?: unknown; result?: unknown; error?: unknown } {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return false
  const m = msg as { result?: unknown; error?: unknown }
  return m.result !== undefined || m.error !== undefined
}

/**
 * The open request in `pending` that `msg` answers, with its key: the request
 * with the line's id, or with its number/string twin, because the MCP SDK
 * client reads a response id through `Number()`, so `"7"` answers request 7.
 * Undefined when `msg` is not an answer, is not a JSON-RPC message, or
 * answers no open request.
 */
export function answeredRequest<V>(
  pending: ReadonlyMap<string | number, V>,
  msg: unknown,
): { key: string | number; req: V } | undefined {
  if (!isAnswer(msg) || !isEnvelope(msg)) return undefined
  const id = msg.id
  if (typeof id !== 'string' && typeof id !== 'number') return undefined
  const key = pending.has(id) ? id : typeof id === 'string' ? Number(id) : String(id)
  const req = pending.get(key)
  return req === undefined ? undefined : { key, req }
}
