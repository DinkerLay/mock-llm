/**
 * Anthropic / Claude Messages API Protocol Codec (`POST /v1/messages`, `/messages`,
 * `POST /v1/messages/count_tokens`, `/messages/count_tokens`).
 *
 * Compatible with `@anthropic-ai/sdk`, Claude Code, Vercel AI SDK (`@ai-sdk/anthropic`),
 * LangChain Anthropic, and LiteLLM:
 *   - Parses `system` (string or text blocks), `messages` (`text`, `thinking`, `tool_use`, `tool_result`
 *     preserving original block order), and `tools` (`input_schema.properties`).
 *   - Streams official named SSE events (`thinking` block starts with `signature: ""`, followed by
 *     `thinking_delta` + `signature_delta`).
 */

import crypto from 'node:crypto'
import type { ServerResponse } from 'node:http'
import {
  createBackpressureTracker,
  estimateCompletionTokens,
  isResponseDisconnected,
  MonotonicTokenPacer,
  safeParseJsonObject,
  sleepOrClose,
  splitIntoChunks,
  UNPACED_CHUNK_CHARS,
  writeNamedSseAsync,
  writeSseHeaders,
} from './pacer.js'
import { MAX_REASONING_TOKENS_CEILING, validateReasoningEffort } from './reasoning.js'
import {
  ProtocolValidationError,
  type CanonicalCompletionPlan,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalToolCall,
  type CanonicalToolDefinition,
  type ProtocolCodec,
  type ProtocolErrorShape,
  type StreamDeliveryStats,
} from './types.js'

function extractAnthropicText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (block && typeof block === 'object') {
          const obj = block as Record<string, unknown>
          if (typeof obj.text === 'string') return obj.text
        }
        return ''
      })
      .filter((s) => s.length > 0)
      .join('\n')
  }
  return ''
}

interface AnthropicRequestBody {
  model?: unknown
  system?: unknown
  messages?: unknown
  tools?: unknown
  stream?: unknown
  max_tokens?: unknown
  thinking?: unknown
  output_config?: unknown
}

export function sendAnthropicError(res: ServerResponse, err: ProtocolErrorShape): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.destroy()
    return
  }
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
  if (err.retryAfterSec !== undefined) {
    headers['retry-after'] = String(err.retryAfterSec)
  }
  res.writeHead(err.status, headers)
  res.end(
    JSON.stringify({
      type: 'error',
      error: {
        type: err.type,
        message: err.message,
      },
    }),
  )
}

export function parseAnthropicRequest(
  rawBody: Record<string, unknown>,
  defaultModel: string,
): CanonicalRequest {
  const body = rawBody as AnthropicRequestBody
  const messages: CanonicalMessage[] = []

  // 1. Top-level `system` (string or array of text blocks)
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system !== 'string' && !Array.isArray(body.system)) {
      throw new ProtocolValidationError('Invalid "system": expected string or array of text blocks', {
        code: 'invalid_system',
      })
    }
    const sysText = extractAnthropicText(body.system)
    if (sysText.trim().length > 0) {
      messages.push({ role: 'system', content: sysText })
    }
  }

  // 2. `messages` array (`user` / `assistant`)
  if (body.messages !== undefined && !Array.isArray(body.messages)) {
    throw new ProtocolValidationError('Invalid "messages": expected an array of messages', {
      code: 'invalid_messages',
    })
  }
  const rawMessages = Array.isArray(body.messages) ? body.messages : []
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') {
      throw new ProtocolValidationError('Invalid message entry in "messages": expected object', {
        code: 'invalid_message_item',
      })
    }
    const msg = item as { role?: unknown; content?: unknown }
    const role = typeof msg.role === 'string' ? msg.role : 'user'

    if (
      msg.content !== undefined &&
      msg.content !== null &&
      typeof msg.content !== 'string' &&
      !Array.isArray(msg.content)
    ) {
      throw new ProtocolValidationError('Invalid message "content": expected string or array of content blocks', {
        code: 'invalid_content',
      })
    }

    if (role === 'assistant') {
      if (typeof msg.content === 'string') {
        messages.push({ role: 'assistant', content: msg.content })
        continue
      }
      const blocks = Array.isArray(msg.content) ? msg.content : []
      const textParts: string[] = []
      const toolCalls: CanonicalToolCall[] = []
      for (const blk of blocks) {
        if (!blk || typeof blk !== 'object') continue
        const b = blk as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') {
          textParts.push(b.text)
        } else if (b.type === 'tool_use') {
          const id = typeof b.id === 'string' && b.id.length > 0 ? b.id : `toolu_hist_${toolCalls.length}`
          const name = typeof b.name === 'string' ? b.name : ''
          const inputJson =
            typeof b.input === 'string'
              ? b.input
              : JSON.stringify(b.input && typeof b.input === 'object' ? b.input : {})
          toolCalls.push({ id, name, arguments: inputJson })
        }
      }
      messages.push({
        role: 'assistant',
        content: textParts.join('\n'),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      })
      continue
    }

    // User message (preserve exact block ordering when mixing `text` and `tool_result`, P2-2)
    if (typeof msg.content === 'string') {
      messages.push({ role: 'user', content: msg.content })
      continue
    }
    if (Array.isArray(msg.content)) {
      let pendingTexts: string[] = []
      const flushTexts = () => {
        if (pendingTexts.length > 0) {
          messages.push({ role: 'user', content: pendingTexts.join('\n') })
          pendingTexts = []
        }
      }
      for (const blk of msg.content) {
        if (typeof blk === 'string') {
          pendingTexts.push(blk)
          continue
        }
        if (!blk || typeof blk !== 'object') continue
        const b = blk as Record<string, unknown>
        if (b.type === 'tool_result') {
          flushTexts()
          const toolUseId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined
          const resultText = extractAnthropicText(b.content)
          messages.push({
            role: 'tool',
            content: resultText,
            ...(toolUseId ? { toolCallId: toolUseId } : {}),
          })
        } else if (b.type === 'text' && typeof b.text === 'string') {
          pendingTexts.push(b.text)
        }
      }
      flushTexts()
    }
  }

  // 3. `tools`: Anthropic `{ name, description?, input_schema?: { properties } }`
  const tools: CanonicalToolDefinition[] = []
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue
      const obj = rawTool as {
        name?: unknown
        input_schema?: { properties?: Record<string, unknown> }
      }
      if (typeof obj.name === 'string' && obj.name.length > 0) {
        const props = obj.input_schema?.properties
        tools.push({
          name: obj.name,
          ...(props && typeof props === 'object' ? { properties: props } : {}),
        })
      }
    }
  }

  let reasoningOverride: CanonicalRequest['reasoningOverride']
  if (body.thinking !== undefined && body.thinking !== null) {
    if (typeof body.thinking !== 'object' || Array.isArray(body.thinking)) {
      throw new ProtocolValidationError('Invalid "thinking": expected object', { code: 'invalid_thinking' })
    }
    const th = body.thinking as { type?: unknown; budget_tokens?: unknown }
    if (th.type === 'disabled') {
      reasoningOverride = { effort: 'none' }
    } else if (th.type === 'enabled' && th.budget_tokens !== undefined && th.budget_tokens !== null) {
      if (typeof th.budget_tokens !== 'number' || !Number.isFinite(th.budget_tokens) || th.budget_tokens < 0) {
        throw new ProtocolValidationError('Invalid "thinking.budget_tokens": expected non-negative number', {
          code: 'invalid_thinking_budget',
        })
      }
      const cap = Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(th.budget_tokens))
      if (cap === 0) {
        reasoningOverride = { effort: 'none' }
      } else {
        reasoningOverride = { minTokens: Math.min(cap, Math.max(16, Math.round(cap * 0.7))), maxTokens: cap }
      }
    }
  }
  if (!reasoningOverride && body.output_config !== undefined && body.output_config !== null) {
    if (typeof body.output_config !== 'object' || Array.isArray(body.output_config)) {
      throw new ProtocolValidationError('Invalid "output_config": expected object', { code: 'invalid_output_config' })
    }
    const effort = (body.output_config as { effort?: unknown }).effort
    if (effort !== undefined && effort !== null) {
      if (typeof effort !== 'string') {
        throw new ProtocolValidationError('Invalid "output_config.effort": expected string', {
          code: 'invalid_reasoning_effort',
        })
      }
      if (effort.trim().length > 0) {
        reasoningOverride = { effort: validateReasoningEffort(effort) }
      }
    }
  }

  const model = typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : defaultModel
  const stream = body.stream === true

  return {
    protocol: 'anthropic-messages',
    model,
    stream,
    messages,
    tools,
    rawBody,
    ...(reasoningOverride ? { reasoningOverride } : {}),
  }
}

export async function sendAnthropicCompletion(
  res: ServerResponse,
  plan: CanonicalCompletionPlan,
): Promise<StreamDeliveryStats> {
  const hasTools = Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0
  const hasReasoning = plan.reasoning.length > 0
  const hasContent = plan.content.length > 0 || (!hasReasoning && !hasTools)
  const stopReason = hasTools ? 'tool_use' : 'end_turn'
  const { completionTokens } = estimateCompletionTokens(plan)
  const thinkingSig = `mock_sig_${crypto.createHash('sha256').update(plan.id).digest('hex').slice(0, 24)}`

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
    const contentBlocks: unknown[] = []
    if (hasReasoning) {
      contentBlocks.push({
        type: 'thinking',
        thinking: plan.reasoning,
        signature: thinkingSig,
      })
    }
    if (hasContent) {
      contentBlocks.push({
        type: 'text',
        text: plan.content,
      })
    }
    if (hasTools) {
      for (const tc of plan.toolCalls!) {
        contentBlocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: safeParseJsonObject(tc.arguments),
        })
      }
    }

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        id: plan.id,
        type: 'message',
        role: 'assistant',
        model: plan.model,
        content: contentBlocks,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
          input_tokens: plan.promptTokens,
          output_tokens: completionTokens,
        },
      }),
    )
    return { completionTokens, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: false }
  }

  writeSseHeaders(res)

  const pacer = new MonotonicTokenPacer(plan.tokPerSec)
  const bp = createBackpressureTracker()
  let framesEmitted = 0
  let blockIdx = 0

  const emit = async (eventName: string, payload: Record<string, unknown>): Promise<boolean> => {
    const ok = await writeNamedSseAsync(res, eventName, payload, bp)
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

  // 1. `message_start` + `ping`
  if (
    !(await emit('message_start', {
      type: 'message_start',
      message: {
        id: plan.id,
        type: 'message',
        role: 'assistant',
        content: [],
        model: plan.model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: plan.promptTokens,
          output_tokens: 1,
        },
      },
    }))
  ) {
    return disconnectedStats(false)
  }
  if (!(await emit('ping', { type: 'ping' }))) {
    return disconnectedStats(false)
  }
  if (maybeAbort()) return disconnectedStats(true)

  // 2. Extended thinking block (`content_block_start` MUST include `signature: ""`, P0-4)
  if (hasReasoning) {
    const idx = blockIdx++
    if (
      !(await emit('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      }))
    ) {
      return disconnectedStats(false)
    }
    for (const chunk of splitIntoChunks(plan.reasoning)) {
      const ok = await emit('content_block_delta', {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'thinking_delta', thinking: chunk },
      })
      if (!ok) return disconnectedStats(false)
      if (maybeAbort()) return disconnectedStats(true)
      if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
    }
    if (
      !(await emit('content_block_delta', {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'signature_delta', signature: thinkingSig },
      })) ||
      !(await emit('content_block_stop', { type: 'content_block_stop', index: idx }))
    ) {
      return disconnectedStats(false)
    }
  }

  // 3. Text block (`text_delta`)
  if (hasContent) {
    const idx = blockIdx++
    if (
      !(await emit('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'text', text: '' },
      }))
    ) {
      return disconnectedStats(false)
    }
    for (const chunk of splitIntoChunks(plan.content)) {
      const ok = await emit('content_block_delta', {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'text_delta', text: chunk },
      })
      if (!ok) return disconnectedStats(false)
      if (maybeAbort()) return disconnectedStats(true)
      if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
    }
    if (!(await emit('content_block_stop', { type: 'content_block_stop', index: idx }))) {
      return disconnectedStats(false)
    }
  }

  // 4. Tool use blocks (`input_json_delta`)
  if (hasTools) {
    for (const tc of plan.toolCalls!) {
      const idx = blockIdx++
      if (
        !(await emit('content_block_start', {
          type: 'content_block_start',
          index: idx,
          content_block: {
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: {},
          },
        }))
      ) {
        return disconnectedStats(false)
      }
      if (plan.paceArgs && !(await pacer.pace(tc.name, res))) return disconnectedStats(false)

      const argChunks = plan.paceArgs
        ? splitIntoChunks(tc.arguments)
        : splitIntoChunks(tc.arguments, UNPACED_CHUNK_CHARS)
      for (const argChunk of argChunks) {
        const ok = await emit('content_block_delta', {
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'input_json_delta', partial_json: argChunk },
        })
        if (!ok) return disconnectedStats(false)
        if (maybeAbort()) return disconnectedStats(true)
        if (plan.paceArgs && !(await pacer.pace(argChunk, res))) return disconnectedStats(false)
      }
      if (!(await emit('content_block_stop', { type: 'content_block_stop', index: idx }))) {
        return disconnectedStats(false)
      }
    }
  }

  // Pre-terminal abort guard (P1-3)
  if (maybeAbort(true)) return disconnectedStats(true)

  // 5. `message_delta` + `message_stop`
  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = Math.max(completionTokens, pacedTokens)
  if (
    !(await emit('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: stopReason,
        stop_sequence: null,
      },
      usage: {
        output_tokens: finalCompletionTokens,
      },
    })) ||
    !(await emit('message_stop', { type: 'message_stop' }))
  ) {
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

export const anthropicMessagesCodec: ProtocolCodec = {
  id: 'anthropic-messages',
  sendCompletion: sendAnthropicCompletion,
  sendError: sendAnthropicError,
}
