/**
 * OpenAI / DeepSeek Chat Completions Protocol Codec (`POST /v1/chat/completions`, `/chat/completions`).
 *
 * Preserves 100% wire compatibility with OpenAI JS/Python SDKs, DeepSeek `reasoning_content`,
 * chunked `tool_calls`, `usage`, and `data: [DONE]` SSE framing.
 */

import type { ServerResponse } from 'node:http'
import { extractMessageText } from '../cassette.js'
import {
  createBackpressureTracker,
  estimateCompletionTokens,
  isResponseDisconnected,
  MonotonicTokenPacer,
  sleepOrClose,
  splitIntoChunks,
  UNPACED_CHUNK_CHARS,
  writeSseDataAsync,
  writeSseHeaders,
  writeWithBackpressure,
} from './pacer.js'
import { validateReasoningEffort } from './reasoning.js'
import {
  ProtocolValidationError,
  type CanonicalCompletionPlan,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalToolCall,
  type CanonicalToolDefinition,
  type OpenAiToolDefinition,
  type ProtocolCodec,
  type ProtocolErrorShape,
  type StreamDeliveryStats,
} from './types.js'

interface OpenAiChatMessage {
  role?: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }>
  tool_call_id?: string
}

interface OpenAiChatRequestBody {
  model?: unknown
  messages?: unknown
  tools?: unknown
  stream?: unknown
  reasoning_effort?: unknown
  stream_options?: { include_usage?: unknown }
}

export function sendOpenAiError(res: ServerResponse, err: ProtocolErrorShape): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.destroy()
    return
  }
  const openAiType =
    err.type === 'overloaded_error'
      ? 'server_error'
      : err.type === 'not_found_error'
        ? 'invalid_request_error'
        : err.type
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
  if (err.retryAfterSec !== undefined) {
    headers['retry-after'] = String(err.retryAfterSec)
  }
  res.writeHead(err.status, headers)
  res.end(
    JSON.stringify({
      error: {
        message: err.message,
        type: openAiType,
        code: err.code,
      },
    }),
  )
}

export function parseOpenAiChatRequest(
  rawBody: Record<string, unknown>,
  defaultModel: string,
): CanonicalRequest {
  const body = rawBody as OpenAiChatRequestBody
  if (body.messages !== undefined && !Array.isArray(body.messages)) {
    throw new ProtocolValidationError('Invalid "messages": expected an array of chat messages', {
      code: 'invalid_messages',
    })
  }
  const rawMessages = Array.isArray(body.messages) ? (body.messages as OpenAiChatMessage[]) : []
  const messages: CanonicalMessage[] = []
  for (const m of rawMessages) {
    if (!m || typeof m !== 'object') {
      throw new ProtocolValidationError('Invalid message entry in "messages": expected object', {
        code: 'invalid_message_item',
      })
    }
    const rawRole = typeof m.role === 'string' ? m.role : 'user'
    const role: CanonicalMessage['role'] =
      rawRole === 'system' || rawRole === 'developer'
        ? 'system'
        : rawRole === 'assistant'
          ? 'assistant'
          : rawRole === 'tool' || rawRole === 'function'
            ? 'tool'
            : 'user'
    const toolCalls: CanonicalToolCall[] | undefined =
      Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        ? m.tool_calls.map((tc, idx) => ({
            id: typeof tc?.id === 'string' && tc.id.length > 0 ? tc.id : `call_hist_${idx}`,
            name: typeof tc?.function?.name === 'string' ? tc.function.name : '',
            arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : '{}',
          }))
        : undefined
    messages.push({
      role,
      content: extractMessageText(m.content),
      ...(typeof m.tool_call_id === 'string' && m.tool_call_id.length > 0 ? { toolCallId: m.tool_call_id } : {}),
      ...(toolCalls ? { toolCalls } : {}),
    })
  }

  const tools: CanonicalToolDefinition[] = []
  if (Array.isArray(body.tools)) {
    for (const rawTool of body.tools as OpenAiToolDefinition[]) {
      const fn = rawTool?.function
      if (fn && typeof fn.name === 'string' && fn.name.length > 0) {
        const props = fn.parameters?.properties
        tools.push({
          name: fn.name,
          ...(props && typeof props === 'object' ? { properties: props } : {}),
        })
      }
    }
  }

  let reasoningOverride: CanonicalRequest['reasoningOverride']
  if (body.reasoning_effort !== undefined && body.reasoning_effort !== null) {
    if (typeof body.reasoning_effort !== 'string') {
      throw new ProtocolValidationError('Invalid "reasoning_effort": expected string', {
        code: 'invalid_reasoning_effort',
      })
    }
    reasoningOverride = { effort: validateReasoningEffort(body.reasoning_effort) }
  }

  const model = typeof body.model === 'string' && body.model.trim().length > 0 ? body.model.trim() : defaultModel
  const stream = body.stream === true
  const includeUsage = body.stream_options?.include_usage !== false

  return {
    protocol: 'openai-chat',
    model,
    stream,
    messages,
    tools,
    rawBody,
    ...(reasoningOverride ? { reasoningOverride } : {}),
    meta: { includeUsage },
  }
}

export async function sendOpenAiChatCompletion(
  res: ServerResponse,
  plan: CanonicalCompletionPlan,
): Promise<StreamDeliveryStats> {
  const hasTools = Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0
  const finishReason = hasTools ? 'tool_calls' : 'stop'
  const { completionTokens, reasoningTokens } = estimateCompletionTokens(plan)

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
    const wireToolCalls = hasTools
      ? plan.toolCalls!.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: tc.arguments },
        }))
      : undefined
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        id: plan.id,
        object: 'chat.completion',
        created: plan.created,
        model: plan.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              ...(plan.reasoning ? { reasoning_content: plan.reasoning } : {}),
              content: plan.content || (hasTools ? null : ''),
              ...(wireToolCalls ? { tool_calls: wireToolCalls } : {}),
            },
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: plan.promptTokens,
          completion_tokens: completionTokens,
          total_tokens: plan.promptTokens + completionTokens,
          completion_tokens_details: { reasoning_tokens: reasoningTokens },
        },
      }),
    )
    return { completionTokens, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: false }
  }

  writeSseHeaders(res)

  const pacer = new MonotonicTokenPacer(plan.tokPerSec)
  const bp = createBackpressureTracker()
  let sentRole = false
  let framesEmitted = 0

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

  // 1. Stream reasoning_content (DeepSeek / thinking models)
  for (const chunk of splitIntoChunks(plan.reasoning)) {
    const ok = await writeSseDataAsync(
      res,
      {
        id: plan.id,
        object: 'chat.completion.chunk',
        created: plan.created,
        model: plan.model,
        choices: [
          {
            index: 0,
            delta: sentRole ? { reasoning_content: chunk } : { role: 'assistant', reasoning_content: chunk },
            finish_reason: null,
          },
        ],
      },
      bp,
    )
    if (!ok) return disconnectedStats(false)
    sentRole = true
    framesEmitted++
    if (maybeAbort()) return disconnectedStats(true)
    if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
  }

  // 2. Stream assistant text content
  for (const chunk of splitIntoChunks(plan.content)) {
    const ok = await writeSseDataAsync(
      res,
      {
        id: plan.id,
        object: 'chat.completion.chunk',
        created: plan.created,
        model: plan.model,
        choices: [
          {
            index: 0,
            delta: sentRole ? { content: chunk } : { role: 'assistant', content: chunk },
            finish_reason: null,
          },
        ],
      },
      bp,
    )
    if (!ok) return disconnectedStats(false)
    sentRole = true
    framesEmitted++
    if (maybeAbort()) return disconnectedStats(true)
    if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
  }

  // 3. Stream chunked tool_calls
  if (hasTools) {
    for (let tcIdx = 0; tcIdx < plan.toolCalls!.length; tcIdx++) {
      const tc = plan.toolCalls![tcIdx]!
      const argChunks = plan.paceArgs
        ? splitIntoChunks(tc.arguments)
        : splitIntoChunks(tc.arguments, UNPACED_CHUNK_CHARS)
      const firstArg = argChunks[0] ?? ''
      const okFirst = await writeSseDataAsync(
        res,
        {
          id: plan.id,
          object: 'chat.completion.chunk',
          created: plan.created,
          model: plan.model,
          choices: [
            {
              index: 0,
              delta: {
                ...(sentRole ? {} : { role: 'assistant' }),
                tool_calls: [
                  {
                    index: tcIdx,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: firstArg },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        bp,
      )
      if (!okFirst) return disconnectedStats(false)
      sentRole = true
      framesEmitted++
      if (maybeAbort()) return disconnectedStats(true)
      if (plan.paceArgs && !(await pacer.pace(tc.name + firstArg, res))) return disconnectedStats(false)

      for (let i = 1; i < argChunks.length; i++) {
        const argChunk = argChunks[i]!
        const okArg = await writeSseDataAsync(
          res,
          {
            id: plan.id,
            object: 'chat.completion.chunk',
            created: plan.created,
            model: plan.model,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: tcIdx,
                      function: { arguments: argChunk },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          bp,
        )
        if (!okArg) return disconnectedStats(false)
        framesEmitted++
        if (maybeAbort()) return disconnectedStats(true)
        if (plan.paceArgs && !(await pacer.pace(argChunk, res))) return disconnectedStats(false)
      }
    }
  }

  // Ensure completely empty replies still emit an assistant role frame (P2-4a)
  if (!sentRole) {
    const okEmpty = await writeSseDataAsync(
      res,
      {
        id: plan.id,
        object: 'chat.completion.chunk',
        created: plan.created,
        model: plan.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      },
      bp,
    )
    if (!okEmpty) return disconnectedStats(false)
    sentRole = true
    framesEmitted++
    if (maybeAbort()) return disconnectedStats(true)
  }

  // Pre-terminal midstream abort guard for 1-chunk or single-tool-call streams (P1-3)
  if (maybeAbort(true)) return disconnectedStats(true)

  // 4. Finish reason chunk
  const okFinish = await writeSseDataAsync(
    res,
    {
      id: plan.id,
      object: 'chat.completion.chunk',
      created: plan.created,
      model: plan.model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    },
    bp,
  )
  if (!okFinish) return disconnectedStats(false)

  // 5. Final usage chunk (gated by `stream_options.include_usage !== false`, P2-1)
  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = Math.max(completionTokens, pacedTokens)
  if (plan.meta?.includeUsage !== false) {
    const okUsage = await writeSseDataAsync(
      res,
      {
        id: plan.id,
        object: 'chat.completion.chunk',
        created: plan.created,
        model: plan.model,
        choices: [],
        usage: {
          prompt_tokens: plan.promptTokens,
          completion_tokens: finalCompletionTokens,
          total_tokens: plan.promptTokens + finalCompletionTokens,
          completion_tokens_details: { reasoning_tokens: reasoningTokens },
        },
      },
      bp,
    )
    if (!okUsage) return disconnectedStats(false)
  }

  const okDone = await writeWithBackpressure(res, 'data: [DONE]\n\n', bp)
  if (!okDone) {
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

export const openAiChatCodec: ProtocolCodec = {
  id: 'openai-chat',
  sendCompletion: sendOpenAiChatCompletion,
  sendError: sendOpenAiError,
}
