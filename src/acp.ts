import type { ChildProcess } from "node:child_process"
import { createInterface } from "node:readline"
import { Schema } from "effect"

// agy's Agent Client Protocol server (`agy acp`): newline-delimited JSON-RPC 2.0 over stdio. Undocumented; the
// shapes here are what agy 1.5.31 sends. https://agentclientprotocol.com

const optional = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const text = optional(Schema.String)
const count = optional(Schema.Number)

const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Unknown),
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
})

export const ToolCall = Schema.Struct({
  toolCallId: Schema.String,
  name: text,
  kind: text,
  title: text,
  status: text,
  locations: optional(Schema.Array(Schema.Struct({ path: Schema.String }))),
  rawInput: optional(Schema.Record(Schema.String, Schema.Unknown)),
  rawOutput: Schema.optionalKey(Schema.Unknown),
})
export type ToolCall = typeof ToolCall.Type

const Usage = Schema.Struct({ inputTokens: count, outputTokens: count, cachedReadTokens: count, thoughtTokens: count })
export type Usage = typeof Usage.Type

const SessionUpdate = Schema.Union([
  Schema.Struct({ sessionUpdate: Schema.Literals(["tool_call", "tool_call_update"]), ...ToolCall.fields }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("agent_message_chunk"),
    messageId: text,
    content: Schema.Struct({ type: Schema.String, text }),
  }),
  Schema.Struct({ sessionUpdate: Schema.Literal("current_mode_update"), currentModeId: Schema.String }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("usage_update"),
    _meta: optional(Schema.Struct({ antigravity: optional(Schema.Struct({ turnUsage: optional(Usage) })) })),
  }),
])
export type SessionUpdate = typeof SessionUpdate.Type

const Notification = Schema.Struct({ sessionId: Schema.String, update: SessionUpdate })
const Kind = Schema.Struct({ update: Schema.Struct({ sessionUpdate: Schema.String }) })
// Updates the permission checks depend on: one that can't be read must stop the run, not slip past.
const CHECKED = new Set(["tool_call", "tool_call_update", "current_mode_update"])

export const PermissionRequest = Schema.Struct({
  sessionId: Schema.String,
  toolCall: ToolCall,
  options: Schema.Array(Schema.Struct({ optionId: Schema.String, kind: Schema.String })),
})
export type PermissionRequest = typeof PermissionRequest.Type

export const Initialized = Schema.Struct({
  protocolVersion: Schema.Number,
  agentInfo: optional(Schema.Struct({ version: text })),
})

export const Session = Schema.Struct({
  sessionId: text,
  modes: optional(Schema.Struct({ currentModeId: Schema.String })),
})

export const Prompted = Schema.Struct({ stopReason: Schema.String, usage: optional(Usage) })

export function decoder<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const decode = Schema.decodeUnknownOption(schema)
  return (value: unknown): S["Type"] | undefined => {
    const decoded = decode(value)
    return decoded._tag === "Some" ? decoded.value : undefined
  }
}

/** An error agy answered a request with, or the connection closing under one. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

export const CLOSED = -32099

export interface Connection {
  request(method: string, params: unknown): Promise<unknown>
  notify(method: string, params: unknown): void
  /** Answers agy's requests: return the result, or undefined for a method this client doesn't support. */
  onRequest(handler: (method: string, params: unknown) => Promise<unknown> | undefined): void
  onUpdate(handler: (update: SessionUpdate) => void): void
}

const decodeMessage = decoder(Schema.fromJsonString(Message))
const decodeNotification = decoder(Notification)
const decodeKind = decoder(Kind)

export function connect(child: ChildProcess): Connection {
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: RpcError) => void }>()
  let next = 0
  let closed = false
  let requests: (method: string, params: unknown) => Promise<unknown> | undefined = () => undefined
  let updates: (update: SessionUpdate) => void = () => {}
  child.stdin?.on("error", () => {})
  const send = (message: Record<string, unknown>) => {
    if (!closed && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  }
  const open = new Set<string>()
  // agy numbers its own requests with strings ("1"), so a reply echoes the id exactly as it came. A second request
  // under an id still open is refused unseen, so one answer can't be read as the answer to both.
  const answer = (id: string | number, method: string, params: unknown) => {
    const key = `${typeof id}:${id}`
    if (open.has(key)) return send({ id, error: { code: -32600, message: `Request ${id} is already open.` } })
    const handled = requests(method, params)
    if (!handled) return send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
    open.add(key)
    handled
      .then(
        (result) => send({ id, result }),
        (error: unknown) => send({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }),
      )
      .finally(() => open.delete(key))
  }
  const close = (error: RpcError) => {
    closed = true
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  }
  const receive = (line: string) => {
    const message = decodeMessage(line)
    if (!message) return
    if (message.method !== undefined && message.id !== undefined) return answer(message.id, message.method, message.params)
    if (message.method === "session/update") {
      const notification = decodeNotification(message.params)
      if (notification) return updates(notification.update)
      const kind = decodeKind(message.params)?.update.sessionUpdate
      if (kind === undefined || CHECKED.has(kind)) throw new Error(`agy sent a ${kind ?? "session"} update in a shape this plugin can't check`)
      return
    }
    const waiter = typeof message.id === "number" ? pending.get(message.id) : undefined
    if (!waiter || typeof message.id !== "number") return
    pending.delete(message.id)
    if (message.error) waiter.reject(new RpcError(message.error.code, message.error.message))
    else waiter.resolve(message.result)
  }
  if (child.stdout)
    createInterface({ input: child.stdout })
      .on("line", (line) => {
        // A handler that throws ends the conversation instead of leaving it waiting on agy forever.
        try {
          receive(line)
        } catch (error) {
          close(new RpcError(-32603, `The plugin failed handling agy's message: ${error instanceof Error ? error.message : String(error)}`))
        }
      })
      .on("close", () => close(new RpcError(CLOSED, "agy closed the connection.")))
  return {
    request: (method, params) =>
      new Promise((resolve, reject) => {
        if (closed) return reject(new RpcError(CLOSED, "agy closed the connection."))
        const id = ++next
        pending.set(id, { resolve, reject })
        send({ id, method, params })
      }),
    notify: (method, params) => send({ method, params }),
    onRequest: (handler) => void (requests = handler),
    onUpdate: (handler) => void (updates = handler),
  }
}
