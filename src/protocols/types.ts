/**
 * Canonical Protocol Intermediate Representation (IR) for `@dinkerlay/mock-llm`.
 *
 * All wire protocols (`openai-chat`, `anthropic-messages`, `openai-responses`, `gemini`)
 * parse into `CanonicalRequest`, run through ONE single-source-of-truth scenario/fault/cassette
 * engine in `server.ts`, and serialize via their protocol codec.
 */

import type { ServerResponse } from 'node:http'

export type ProtocolId = 'openai-chat' | 'anthropic-messages' | 'openai-responses' | 'gemini'

export const ALL_PROTOCOLS: readonly ProtocolId[] = [
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
  'gemini',
] as const

export interface CanonicalToolDefinition {
  readonly name: string
  readonly properties?: Record<string, unknown>
}

export interface OpenAiToolDefinition {
  type?: string
  function?: {
    name?: string
    parameters?: {
      properties?: Record<string, unknown>
    }
  }
}

export interface CanonicalToolCall {
  readonly id: string
  readonly name: string
  /** Valid serialized JSON object string. */
  readonly arguments: string
}

export interface CanonicalMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolCalls?: readonly CanonicalToolCall[]
}

export interface CanonicalRequest {
  readonly protocol: ProtocolId
  readonly model: string
  readonly stream: boolean
  readonly messages: readonly CanonicalMessage[]
  readonly tools: readonly CanonicalToolDefinition[]
  readonly rawBody: Record<string, unknown>
  /**
   * Optional conversation history without request-scoped top-level `instructions` (used by
   * OpenAI Responses `previous_response_id` so per-request `instructions` are never duplicated
   * or persisted across hops).
   */
  readonly chainHistoryBase?: readonly CanonicalMessage[]
  /** Optional per-request reasoning length override parsed from native SDK fields or HTTP headers. */
  readonly reasoningOverride?: {
    readonly effort?: 'none' | 'short' | 'recorded' | 'low' | 'medium' | 'high' | 'max'
    readonly minTokens?: number
    readonly maxTokens?: number
  }
  /** Optional protocol-specific hints preserved for serialization / state chaining. */
  readonly meta?: {
    readonly geminiSse?: boolean
    readonly previousResponseId?: string
    readonly includeUsage?: boolean
  }
}

export interface CanonicalCompletionPlan {
  readonly id: string
  readonly created: number
  readonly model: string
  readonly stream: boolean
  readonly reasoning: string
  readonly content: string
  readonly toolCalls?: readonly CanonicalToolCall[]
  readonly paceArgs: boolean
  readonly promptTokens: number
  readonly ttftMs: number
  readonly tokPerSec: number
  readonly abortMidstream: boolean
  readonly meta?: CanonicalRequest['meta']
}

export interface StreamDeliveryStats {
  readonly completionTokens: number
  readonly pacedTokens: number
  readonly streamSec: number
  /** True ONLY when fault-injection (`rateMidstreamAbort`) intentionally aborted the stream. */
  readonly aborted: boolean
  /** True when the remote client closed/destroyed the socket before full response delivery. */
  readonly clientDisconnected: boolean
  /** Number of times `res.write()` returned `false` and awaited socket `drain`. */
  readonly backpressureEvents?: number
  /** Total wall-clock milliseconds spent waiting on TCP `drain` backpressure. */
  readonly backpressureWaitMs?: number
}

export interface ProtocolErrorShape {
  readonly status: number
  /** Canonical semantic type: rate_limit_error | overloaded_error | invalid_request_error | not_found_error | api_error */
  readonly type:
    | 'rate_limit_error'
    | 'overloaded_error'
    | 'invalid_request_error'
    | 'not_found_error'
    | 'api_error'
  readonly code: string
  readonly message: string
  readonly retryAfterSec?: number
}

export class ProtocolValidationError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, opts?: { status?: number; code?: string }) {
    super(message)
    this.name = 'ProtocolValidationError'
    this.status = opts?.status ?? 400
    this.code = opts?.code ?? 'invalid_request'
  }
}

export interface ProtocolCodec {
  readonly id: ProtocolId
  sendCompletion: (res: ServerResponse, plan: CanonicalCompletionPlan) => Promise<StreamDeliveryStats>
  sendError: (res: ServerResponse, err: ProtocolErrorShape) => void
}
