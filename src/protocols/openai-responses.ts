/**
 * OpenAI Responses API Protocol Codec (`POST /v1/responses`, `/responses`).
 *
 * Compatible with OpenAI JS/Python SDK `client.responses.create()`, Codex CLI,
 * OpenAI Agents SDK, and Vercel AI SDK (`@ai-sdk/openai` responses mode):
 *   - Supports both stateless full `input` arrays AND stateful `previous_response_id` chains
 *     backed by a strictly bounded LRU + TTL `ResponseHistoryStore`.
 *   - Per OpenAI Responses API spec, top-level `instructions` is request-scoped and is NEVER
 *     persisted into `ResponseHistoryStore` across `previous_response_id` hops (P0-1).
 *   - Emits official named SSE events with monotonically increasing `sequence_number`.
 */

import crypto from 'node:crypto'
import type { ServerResponse } from 'node:http'
import {
  createBackpressureTracker,
  estimateCompletionTokens,
  isResponseDisconnected,
  MonotonicTokenPacer,
  sleepOrClose,
  splitIntoChunks,
  UNPACED_CHUNK_CHARS,
  writeNamedSseAsync,
  writeSseHeaders,
} from './pacer.js'
import { sendOpenAiError } from './openai-chat.js'
import { validateReasoningEffort } from './reasoning.js'
import {
  ProtocolValidationError,
  type CanonicalCompletionPlan,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalToolDefinition,
  type ProtocolCodec,
  type StreamDeliveryStats,
} from './types.js'

const DEFAULT_MAX_HISTORY_ENTRIES = 5_000
const DEFAULT_HISTORY_TTL_MS = 30 * 60_000

interface StoredResponseChain {
  readonly messages: readonly CanonicalMessage[]
  readonly expiresAt: number
}

export class ResponseHistoryStore {
  private readonly entries = new Map<string, StoredResponseChain>()

  constructor(
    private readonly maxEntries = DEFAULT_MAX_HISTORY_ENTRIES,
    private readonly ttlMs = DEFAULT_HISTORY_TTL_MS,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(`ResponseHistoryStore maxEntries must be an integer >= 1, got ${maxEntries}`)
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ResponseHistoryStore ttlMs must be a positive finite number, got ${ttlMs}`)
    }
  }

  get size(): number {
    return this.entries.size
  }

  get(responseId: string, nowMs = Date.now()): readonly CanonicalMessage[] | undefined {
    const found = this.entries.get(responseId)
    if (!found) return undefined
    if (found.expiresAt <= nowMs) {
      this.entries.delete(responseId)
      return undefined
    }
    // Refresh LRU order
    this.entries.delete(responseId)
    this.entries.set(responseId, found)
    return found.messages
  }

  set(responseId: string, messages: readonly CanonicalMessage[], nowMs = Date.now()): void {
    this.entries.delete(responseId)
    // Sweep ALL expired entries (no early break — LRU touches reorder entries relative to expiresAt, P1-1)
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= nowMs) {
        this.entries.delete(k)
      }
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    this.entries.set(responseId, {
      messages,
      expiresAt: nowMs + this.ttlMs,
    })
  }
}

function extractResponsesContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          const obj = part as Record<string, unknown>
          if (typeof obj.text === 'string') return obj.text
          if (typeof obj.output_text === 'string') return obj.output_text
          if (typeof obj.input_text === 'string') return obj.input_text
        }
        return ''
      })
      .filter((s) => s.length > 0)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text
  }
  return ''
}

function validateResponsesMessageContent(content: unknown): string {
  if (content === undefined || content === null) return ''
  if (typeof content === 'string' || Array.isArray(content)) {
    return extractResponsesContentText(content)
  }
  if (typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text
  }
  throw new ProtocolValidationError('Invalid message "content": expected string or array of content parts', {
    code: 'invalid_content',
  })
}

interface ResponsesRequestBody {
  model?: unknown
  instructions?: unknown
  input?: unknown
  previous_response_id?: unknown
  tools?: unknown
  stream?: unknown
}

export function parseOpenAiResponsesRequest(
  rawBody: Record<string, unknown>,
  defaultModel: string,
  historyStore?: ResponseHistoryStore,
): CanonicalRequest {
  const body = rawBody as ResponsesRequestBody
  const chainMessages: CanonicalMessage[] = []

  // 1. Optional stateful chain lookup via `previous_response_id`
  let previousResponseId: string | undefined
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    if (typeof body.previous_response_id !== 'string' || body.previous_response_id.trim().length === 0) {
      throw new ProtocolValidationError('Invalid "previous_response_id": expected non-empty string', {
        code: 'invalid_previous_response_id',
      })
    }
    previousResponseId = body.previous_response_id.trim()
    const prior = historyStore?.get(previousResponseId)
    if (!prior) {
      throw new ProtocolValidationError(
        `Unknown or expired previous_response_id "${previousResponseId}"`,
        { status: 400, code: 'previous_response_not_found' },
      )
    }
    chainMessages.push(...prior)
  }

  // 2. Request-scoped top-level `instructions` (NOT persisted into `chainHistoryBase`, P0-1)
  let requestInstructionMsg: CanonicalMessage | null = null
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== 'string') {
      throw new ProtocolValidationError('Invalid "instructions": expected string', {
        code: 'invalid_instructions',
      })
    }
    if (body.instructions.trim().length > 0) {
      requestInstructionMsg = { role: 'system', content: body.instructions }
    }
  }

  // 3. `input`: plain string OR array of ResponseInputItem
  if (body.input !== undefined && body.input !== null) {
    if (typeof body.input === 'string') {
      chainMessages.push({ role: 'user', content: body.input })
    } else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (typeof item === 'string') {
          chainMessages.push({ role: 'user', content: item })
          continue
        }
        if (!item || typeof item !== 'object') {
          throw new ProtocolValidationError('Invalid entry in "input": expected object or string', {
            code: 'invalid_input_item',
          })
        }
        const obj = item as Record<string, unknown>
        const itemType = typeof obj.type === 'string' ? obj.type : undefined

        if (itemType === 'function_call_output') {
          const callId = typeof obj.call_id === 'string' ? obj.call_id : ''
          let outputText = ''
          if (typeof obj.output === 'string') {
            outputText = obj.output
          } else if (Array.isArray(obj.output)) {
            const extracted = extractResponsesContentText(obj.output)
            // Preserve non-text array objects via JSON serialization instead of dropping them (P1-6)
            outputText = extracted.length > 0 || obj.output.length === 0 ? extracted : JSON.stringify(obj.output)
          } else if (obj.output !== undefined && obj.output !== null) {
            outputText = JSON.stringify(obj.output)
          }
          chainMessages.push({
            role: 'tool',
            content: outputText,
            ...(callId ? { toolCallId: callId } : {}),
          })
          continue
        }

        if (itemType === 'function_call') {
          const callId =
            typeof obj.call_id === 'string' && obj.call_id.length > 0
              ? obj.call_id
              : typeof obj.id === 'string' && obj.id.length > 0
                ? obj.id
                : `call_hist_${chainMessages.length}`
          const name = typeof obj.name === 'string' ? obj.name : ''
          const argsStr =
            typeof obj.arguments === 'string'
              ? obj.arguments
              : obj.arguments !== undefined
                ? JSON.stringify(obj.arguments)
                : '{}'
          chainMessages.push({
            role: 'assistant',
            content: '',
            toolCalls: [{ id: callId, name, arguments: argsStr }],
          })
          continue
        }

        if (itemType === 'reasoning') {
          continue
        }

        if (itemType === undefined || itemType === 'message') {
          const rawRole = typeof obj.role === 'string' ? obj.role : 'user'
          const role: CanonicalMessage['role'] =
            rawRole === 'system' || rawRole === 'developer'
              ? 'system'
              : rawRole === 'assistant'
                ? 'assistant'
                : rawRole === 'tool'
                  ? 'tool'
                  : 'user'
          chainMessages.push({
            role,
            content: validateResponsesMessageContent(obj.content),
          })
          continue
        }

        const fallbackText = extractResponsesContentText(obj.content ?? obj.text)
        if (fallbackText) {
          chainMessages.push({ role: 'user', content: fallbackText })
        }
      }
    } else {
      throw new ProtocolValidationError('Invalid "input": expected string or array of input items', {
        code: 'invalid_input',
      })
    }
  }

  // 4. Parse tools (supports both flat Responses format & nested Chat format)
  const tools: CanonicalToolDefinition[] = []
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue
      const obj = rawTool as Record<string, unknown>
      if (typeof obj.name === 'string' && obj.name.length > 0) {
        const params = obj.parameters as { properties?: Record<string, unknown> } | undefined
        tools.push({
          name: obj.name,
          ...(params?.properties && typeof params.properties === 'object'
            ? { properties: params.properties }
            : {}),
        })
      } else if (obj.function && typeof obj.function === 'object') {
        const fn = obj.function as { name?: unknown; parameters?: { properties?: Record<string, unknown> } }
        if (typeof fn.name === 'string' && fn.name.length > 0) {
          tools.push({
            name: fn.name,
            ...(fn.parameters?.properties && typeof fn.parameters.properties === 'object'
              ? { properties: fn.parameters.properties }
              : {}),
          })
        }
      }
    }
  }

  let reasoningOverride: CanonicalRequest['reasoningOverride']
  if (rawBody.reasoning !== undefined && rawBody.reasoning !== null) {
    if (typeof rawBody.reasoning !== 'object' || Array.isArray(rawBody.reasoning)) {
      throw new ProtocolValidationError('Invalid "reasoning": expected object', {
        code: 'invalid_reasoning',
      })
    }
  }
  const rawReasoningObj = rawBody.reasoning as { effort?: unknown } | undefined
  const rawEffort =
    rawReasoningObj && typeof rawReasoningObj === 'object' && rawReasoningObj.effort !== undefined
      ? rawReasoningObj.effort
      : rawBody.reasoning_effort
  if (rawEffort !== undefined && rawEffort !== null) {
    if (typeof rawEffort !== 'string') {
      throw new ProtocolValidationError('Invalid "reasoning.effort": expected string', {
        code: 'invalid_reasoning_effort',
      })
    }
    reasoningOverride = { effort: validateReasoningEffort(rawEffort) }
  }

  const model = typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : defaultModel
  const stream = body.stream === true
  const messages = requestInstructionMsg ? [requestInstructionMsg, ...chainMessages] : chainMessages

  return {
    protocol: 'openai-responses',
    model,
    stream,
    messages,
    chainHistoryBase: chainMessages,
    tools,
    rawBody,
    ...(reasoningOverride ? { reasoningOverride } : {}),
    meta: { ...(previousResponseId ? { previousResponseId } : {}) },
  }
}

function buildResponseEnvelope(params: {
  id: string
  created: number
  model: string
  status: 'in_progress' | 'completed'
  output: unknown[]
  outputText: string
  usage?: {
    input_tokens: number
    input_tokens_details: { cached_tokens: number }
    output_tokens: number
    output_tokens_details: { reasoning_tokens: number }
    total_tokens: number
  } | null
}) {
  return {
    id: params.id,
    object: 'response',
    created_at: params.created,
    status: params.status,
    error: null,
    incomplete_details: null,
    model: params.model,
    output: params.output,
    output_text: params.outputText,
    usage: params.usage ?? null,
  }
}

export async function sendOpenAiResponsesCompletion(
  res: ServerResponse,
  plan: CanonicalCompletionPlan,
): Promise<StreamDeliveryStats> {
  const hasTools = Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0
  const hasReasoning = plan.reasoning.length > 0
  const hasContent = plan.content.length > 0 || (!hasReasoning && !hasTools)
  const { completionTokens, reasoningTokens } = estimateCompletionTokens(plan)

  const idSuffix = crypto.randomBytes(6).toString('hex')
  const reasoningItemId = `rs_mock_${idSuffix}`
  const messageItemId = `msg_mock_${idSuffix}`

  if (plan.ttftMs > 0) {
    const alive = await sleepOrClose(plan.ttftMs, res)
    if (!alive) {
      return { completionTokens: 0, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: true }
    }
  }
  if (isResponseDisconnected(res)) {
    return { completionTokens: 0, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: true }
  }

  if (!plan.stream) {
    const output: unknown[] = []
    if (hasReasoning) {
      output.push({
        id: reasoningItemId,
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: plan.reasoning }],
      })
    }
    if (hasContent) {
      output.push({
        id: messageItemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: plan.content, annotations: [] }],
      })
    }
    if (hasTools) {
      for (let i = 0; i < plan.toolCalls!.length; i++) {
        const tc = plan.toolCalls![i]!
        output.push({
          id: `fc_mock_${idSuffix}_${i}`,
          type: 'function_call',
          status: 'completed',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        })
      }
    }

    const payload = buildResponseEnvelope({
      id: plan.id,
      created: plan.created,
      model: plan.model,
      status: 'completed',
      output,
      outputText: plan.content,
      usage: {
        input_tokens: plan.promptTokens,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: completionTokens,
        output_tokens_details: { reasoning_tokens: reasoningTokens },
        total_tokens: plan.promptTokens + completionTokens,
      },
    })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(payload))
    return { completionTokens, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: false }
  }

  writeSseHeaders(res)

  const pacer = new MonotonicTokenPacer(plan.tokPerSec)
  const bp = createBackpressureTracker()
  let seq = 0
  let framesEmitted = 0
  let outputIndex = 0
  const completedOutput: unknown[] = []

  const emit = async (eventName: string, body: Record<string, unknown>): Promise<boolean> => {
    const ok = await writeNamedSseAsync(
      res,
      eventName,
      {
        type: eventName,
        sequence_number: seq++,
        ...body,
      },
      bp,
    )
    if (ok) framesEmitted++
    return ok
  }

  const maybeAbort = (preTerminal = false): boolean => {
    if (plan.abortMidstream && (framesEmitted >= 2 || (preTerminal && framesEmitted >= 1))) {
      res.destroy(new Error('Injected mid-stream abort by mock-llm'))
      return true
    }
    return false
  }

  const disconnectedStats = (aborted: boolean): StreamDeliveryStats => {
    const em = Math.max(1, Math.round(pacer.tokensEmitted))
    return {
      completionTokens: em,
      pacedTokens: em,
      streamSec: pacer.elapsedSec,
      aborted,
      clientDisconnected: !aborted,
      backpressureEvents: bp.events,
      backpressureWaitMs: Math.round(bp.waitMs * 10) / 10,
    }
  }

  const initialResp = buildResponseEnvelope({
    id: plan.id,
    created: plan.created,
    model: plan.model,
    status: 'in_progress',
    output: [],
    outputText: '',
    usage: null,
  })
  if (!(await emit('response.created', { response: initialResp }))) return disconnectedStats(false)
  if (!(await emit('response.in_progress', { response: initialResp }))) return disconnectedStats(false)
  if (maybeAbort()) return disconnectedStats(true)

  // 1. Reasoning output item
  if (hasReasoning) {
    const rIdx = outputIndex++
    const addedItem = { id: reasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] }
    if (!(await emit('response.output_item.added', { output_index: rIdx, item: addedItem }))) {
      return disconnectedStats(false)
    }
    if (
      !(await emit('response.reasoning_summary_part.added', {
        item_id: reasoningItemId,
        output_index: rIdx,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
      }))
    ) {
      return disconnectedStats(false)
    }
    for (const chunk of splitIntoChunks(plan.reasoning)) {
      const ok = await emit('response.reasoning_summary_text.delta', {
        item_id: reasoningItemId,
        output_index: rIdx,
        summary_index: 0,
        delta: chunk,
      })
      if (!ok) return disconnectedStats(false)
      if (maybeAbort()) return disconnectedStats(true)
      if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
    }
    const doneReasoningItem = {
      id: reasoningItemId,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: plan.reasoning }],
    }
    if (
      !(await emit('response.reasoning_summary_text.done', {
        item_id: reasoningItemId,
        output_index: rIdx,
        summary_index: 0,
        text: plan.reasoning,
      })) ||
      !(await emit('response.reasoning_summary_part.done', {
        item_id: reasoningItemId,
        output_index: rIdx,
        summary_index: 0,
        part: { type: 'summary_text', text: plan.reasoning },
      })) ||
      !(await emit('response.output_item.done', { output_index: rIdx, item: doneReasoningItem }))
    ) {
      return disconnectedStats(false)
    }
    completedOutput.push(doneReasoningItem)
  }

  // 2. Assistant message output item
  if (hasContent) {
    const mIdx = outputIndex++
    const addedMsg = {
      id: messageItemId,
      type: 'message',
      status: 'in_progress',
      role: 'assistant',
      content: [],
    }
    if (!(await emit('response.output_item.added', { output_index: mIdx, item: addedMsg }))) {
      return disconnectedStats(false)
    }
    if (
      !(await emit('response.content_part.added', {
        item_id: messageItemId,
        output_index: mIdx,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }))
    ) {
      return disconnectedStats(false)
    }
    for (const chunk of splitIntoChunks(plan.content)) {
      const ok = await emit('response.output_text.delta', {
        item_id: messageItemId,
        output_index: mIdx,
        content_index: 0,
        delta: chunk,
      })
      if (!ok) return disconnectedStats(false)
      if (maybeAbort()) return disconnectedStats(true)
      if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
    }
    const doneMsg = {
      id: messageItemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: plan.content, annotations: [] }],
    }
    if (
      !(await emit('response.output_text.done', {
        item_id: messageItemId,
        output_index: mIdx,
        content_index: 0,
        text: plan.content,
      })) ||
      !(await emit('response.content_part.done', {
        item_id: messageItemId,
        output_index: mIdx,
        content_index: 0,
        part: { type: 'output_text', text: plan.content, annotations: [] },
      })) ||
      !(await emit('response.output_item.done', { output_index: mIdx, item: doneMsg }))
    ) {
      return disconnectedStats(false)
    }
    completedOutput.push(doneMsg)
  }

  // 3. Function call output items
  if (hasTools) {
    for (let i = 0; i < plan.toolCalls!.length; i++) {
      const tc = plan.toolCalls![i]!
      const fcIdx = outputIndex++
      const fcId = `fc_mock_${idSuffix}_${i}`
      const addedFc = {
        id: fcId,
        type: 'function_call',
        status: 'in_progress',
        call_id: tc.id,
        name: tc.name,
        arguments: '',
      }
      if (!(await emit('response.output_item.added', { output_index: fcIdx, item: addedFc }))) {
        return disconnectedStats(false)
      }
      if (plan.paceArgs && !(await pacer.pace(tc.name, res))) return disconnectedStats(false)

      const argChunks = plan.paceArgs
        ? splitIntoChunks(tc.arguments)
        : splitIntoChunks(tc.arguments, UNPACED_CHUNK_CHARS)
      for (const argChunk of argChunks) {
        const ok = await emit('response.function_call_arguments.delta', {
          item_id: fcId,
          output_index: fcIdx,
          delta: argChunk,
        })
        if (!ok) return disconnectedStats(false)
        if (maybeAbort()) return disconnectedStats(true)
        if (plan.paceArgs && !(await pacer.pace(argChunk, res))) return disconnectedStats(false)
      }

      const doneFc = {
        id: fcId,
        type: 'function_call',
        status: 'completed',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      }
      if (
        !(await emit('response.function_call_arguments.done', {
          item_id: fcId,
          output_index: fcIdx,
          name: tc.name,
          arguments: tc.arguments,
        })) ||
        !(await emit('response.output_item.done', { output_index: fcIdx, item: doneFc }))
      ) {
        return disconnectedStats(false)
      }
      completedOutput.push(doneFc)
    }
  }

  // Pre-terminal abort guard (P1-3)
  if (maybeAbort(true)) return disconnectedStats(true)

  // 4. Final `response.completed` event
  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = Math.max(completionTokens, pacedTokens)
  const completedResp = buildResponseEnvelope({
    id: plan.id,
    created: plan.created,
    model: plan.model,
    status: 'completed',
    output: completedOutput,
    outputText: plan.content,
    usage: {
      input_tokens: plan.promptTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: finalCompletionTokens,
      output_tokens_details: { reasoning_tokens: reasoningTokens },
      total_tokens: plan.promptTokens + finalCompletionTokens,
    },
  })
  if (!(await emit('response.completed', { response: completedResp }))) {
    return disconnectedStats(false)
  }

  if (isResponseDisconnected(res)) {
    return disconnectedStats(false)
  }
  res.end()

  return {
    completionTokens: finalCompletionTokens,
    pacedTokens,
    streamSec: pacer.elapsedSec,
    aborted: false,
    clientDisconnected: false,
    backpressureEvents: bp.events,
    backpressureWaitMs: Math.round(bp.waitMs * 10) / 10,
  }
}

export const openAiResponsesCodec: ProtocolCodec = {
  id: 'openai-responses',
  sendCompletion: sendOpenAiResponsesCompletion,
  sendError: sendOpenAiError,
}
