/**
 * Google Gemini Generative Language API Protocol Codec:
 *   - `POST /v1beta/models/:model:generateContent` (+ `/v1/models/:model:generateContent`)
 *   - `POST /v1beta/models/:model:streamGenerateContent` (+ `/v1/models/:model:streamGenerateContent`)
 *       * `?alt=sse`: standard SSE `data: <GenerateContentResponse>\n\n`
 *       * default / `?alt=json`: chunked JSON array stream `[\n{...},\n{...}\n]`
 *   - `POST /v1beta/models/:model:countTokens` (+ `/v1/models/:model:countTokens`)
 *   - `GET  /v1beta/models` & `GET /v1beta/models/:model`
 */

import type { ServerResponse } from 'node:http'
import {
  createBackpressureTracker,
  estimateCompletionTokens,
  isResponseDisconnected,
  MonotonicTokenPacer,
  safeParseJsonObject,
  sleepOrClose,
  splitIntoChunks,
  writeSseDataAsync,
  writeSseHeaders,
  writeWithBackpressure,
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

export type GeminiRouteMatch =
  | { readonly kind: 'list-models' }
  | { readonly kind: 'get-model'; readonly model: string }
  | {
      readonly kind: 'generateContent' | 'streamGenerateContent' | 'countTokens'
      readonly model: string
    }

const GEMINI_ACTION_RE =
  /^\/(?:v1beta|v1)\/models\/([^/:]*):(generateContent|streamGenerateContent|countTokens)$/
const GEMINI_LIST_MODELS_RE = /^\/v1beta\/models\/?$/
const GEMINI_GET_MODEL_RE = /^\/v1beta\/models\/([^/:]+)$/

function decodeModelSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim()
    if (!decoded) {
      throw new ProtocolValidationError('Empty Gemini model segment in URL path', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      })
    }
    return decoded
  } catch (err) {
    if (err instanceof ProtocolValidationError) throw err
    throw new ProtocolValidationError(`Malformed percent-encoding in Gemini model path "${raw}"`, {
      status: 400,
      code: 'INVALID_ARGUMENT',
    })
  }
}

export function matchGeminiRoute(pathname: string, method: string): GeminiRouteMatch | null {
  if (method === 'GET') {
    if (GEMINI_LIST_MODELS_RE.test(pathname)) {
      return { kind: 'list-models' }
    }
    const mGet = GEMINI_GET_MODEL_RE.exec(pathname)
    if (mGet) {
      return { kind: 'get-model', model: decodeModelSegment(mGet[1]!) }
    }
    return null
  }
  if (method === 'POST') {
    const mAct = GEMINI_ACTION_RE.exec(pathname)
    if (mAct) {
      return {
        kind: mAct[2] as 'generateContent' | 'streamGenerateContent' | 'countTokens',
        model: decodeModelSegment(mAct[1]!),
      }
    }
  }
  return null
}

function extractGeminiSystemText(sys: unknown): string {
  if (typeof sys === 'string') return sys
  if (!sys || typeof sys !== 'object' || Array.isArray(sys)) {
    throw new ProtocolValidationError(
      'Invalid "systemInstruction": expected string or object with "parts" / "text"',
      { status: 400, code: 'INVALID_ARGUMENT' },
    )
  }
  const obj = sys as { text?: unknown; parts?: unknown }
  if (typeof obj.text === 'string') return obj.text
  if (obj.parts !== undefined) {
    if (!Array.isArray(obj.parts)) {
      throw new ProtocolValidationError('Invalid "systemInstruction.parts": expected array', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      })
    }
    return obj.parts
      .map((p) =>
        p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
          ? (p as { text: string }).text
          : '',
      )
      .filter((s) => s.length > 0)
      .join('\n')
  }
  return ''
}

/**
 * Extracts informative tool response text from Gemini `functionResponse.response` without
 * short-circuiting on empty strings (`stdout: ""`) or silently dropping `stderr`/`error` (P1-2).
 */
function extractGeminiFunctionResponseText(response: unknown): string {
  if (typeof response === 'string') return response
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const obj = response as Record<string, unknown>
    const pieces: string[] = []
    for (const key of ['output', 'result', 'content', 'stdout', 'stderr', 'text', 'error']) {
      const val = obj[key]
      if (typeof val === 'string' && val.length > 0) {
        pieces.push(val)
      }
    }
    if (pieces.length > 0) return pieces.join('\n')
    return JSON.stringify(obj)
  }
  if (response !== undefined && response !== null) {
    return JSON.stringify(response)
  }
  return ''
}

interface GeminiRequestBody {
  contents?: unknown
  systemInstruction?: unknown
  system_instruction?: unknown
  tools?: unknown
}

export function sendGeminiError(res: ServerResponse, err: ProtocolErrorShape): void {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.destroy()
    return
  }
  const grpcStatus =
    err.status === 429 || err.type === 'rate_limit_error'
      ? 'RESOURCE_EXHAUSTED'
      : err.status === 503 || err.type === 'overloaded_error'
        ? 'UNAVAILABLE'
        : err.status === 404 || err.type === 'not_found_error'
          ? 'NOT_FOUND'
          : err.status === 400 || err.status === 413 || err.type === 'invalid_request_error'
            ? 'INVALID_ARGUMENT'
            : 'INTERNAL'
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
  if (err.retryAfterSec !== undefined) {
    headers['retry-after'] = String(err.retryAfterSec)
  }
  res.writeHead(err.status, headers)
  res.end(
    JSON.stringify({
      error: {
        code: err.status,
        message: err.message,
        status: grpcStatus,
      },
    }),
  )
}

export function parseGeminiRequest(params: {
  rawBody: Record<string, unknown>
  model: string
  stream: boolean
  altParam: string | null
  defaultModel: string
}): CanonicalRequest {
  const { rawBody, stream, altParam, defaultModel } = params
  const body = rawBody as GeminiRequestBody

  // Strictly validate `?alt=` on BOTH streamGenerateContent and generateContent (P1-4)
  let geminiSse = false
  if (altParam !== null) {
    const lower = altParam.trim().toLowerCase()
    if (lower === 'sse' && stream) {
      geminiSse = true
    } else if (lower === 'json') {
      geminiSse = false
    } else {
      throw new ProtocolValidationError(
        `Invalid query parameter "alt=${altParam}": expected ${stream ? '"sse" or "json"' : '"json"'}`,
        { status: 400, code: 'INVALID_ARGUMENT' },
      )
    }
  }

  const messages: CanonicalMessage[] = []

  // 1. `systemInstruction` / `system_instruction` (strictly validated, P1-6)
  const rawSystem = body.systemInstruction ?? body.system_instruction
  if (rawSystem !== undefined && rawSystem !== null) {
    const sysText = extractGeminiSystemText(rawSystem)
    if (sysText.trim().length > 0) {
      messages.push({ role: 'system', content: sysText })
    }
  }

  // 2. `contents` array
  if (body.contents !== undefined && !Array.isArray(body.contents)) {
    throw new ProtocolValidationError('Invalid "contents": expected an array of Gemini content objects', {
      status: 400,
      code: 'INVALID_ARGUMENT',
    })
  }
  const rawContents = Array.isArray(body.contents) ? body.contents : []
  for (const item of rawContents) {
    if (!item || typeof item !== 'object') {
      throw new ProtocolValidationError('Invalid entry in "contents": expected object', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      })
    }
    const contentObj = item as { role?: unknown; parts?: unknown }
    if (contentObj.parts !== undefined && !Array.isArray(contentObj.parts)) {
      throw new ProtocolValidationError('Invalid "parts" in Gemini content entry: expected array', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      })
    }
    const parts = Array.isArray(contentObj.parts) ? contentObj.parts : []
    const role = typeof contentObj.role === 'string' ? contentObj.role : 'user'

    if (role === 'model' || role === 'assistant') {
      const texts: string[] = []
      const toolCalls: CanonicalToolCall[] = []
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string' && p.thought !== true) {
          texts.push(p.text)
        }
        const fc = (p.functionCall ?? p.function_call) as Record<string, unknown> | undefined
        if (fc && typeof fc === 'object') {
          const id =
            typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : `call_gemini_${toolCalls.length}`
          const name = typeof fc.name === 'string' ? fc.name : ''
          const argsStr =
            typeof fc.args === 'string'
              ? fc.args
              : JSON.stringify(fc.args && typeof fc.args === 'object' ? fc.args : {})
          toolCalls.push({ id, name, arguments: argsStr })
        }
      }
      messages.push({
        role: 'assistant',
        content: texts.join('\n'),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      })
      continue
    }

    // `user`, `function`, `tool`, or omitted role — preserve exact part ordering (P2-2)
    let pendingTexts: string[] = []
    const flushTexts = () => {
      if (pendingTexts.length > 0) {
        messages.push({ role: 'user', content: pendingTexts.join('\n') })
        pendingTexts = []
      }
    }
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      const fr = (p.functionResponse ?? p.function_response) as Record<string, unknown> | undefined
      if (fr && typeof fr === 'object') {
        flushTexts()
        const callId = typeof fr.id === 'string' && fr.id.length > 0 ? fr.id : undefined
        const toolName = typeof fr.name === 'string' && fr.name.length > 0 ? fr.name : undefined
        messages.push({
          role: 'tool',
          content: extractGeminiFunctionResponseText(fr.response),
          ...(callId ? { toolCallId: callId } : {}),
          ...(toolName ? { toolName } : {}),
        })
      } else if (typeof p.text === 'string') {
        pendingTexts.push(p.text)
      }
    }
    flushTexts()
  }

  // 3. `tools`: supports camelCase & snake_case `parameters_json_schema` (P2-3)
  const tools: CanonicalToolDefinition[] = []
  if (Array.isArray(body.tools)) {
    for (const toolGroup of body.tools) {
      if (!toolGroup || typeof toolGroup !== 'object') continue
      const tg = toolGroup as Record<string, unknown>
      const decls = (tg.functionDeclarations ?? tg.function_declarations) as unknown
      if (!Array.isArray(decls)) continue
      for (const decl of decls) {
        if (!decl || typeof decl !== 'object') continue
        const d = decl as {
          name?: unknown
          parameters?: { properties?: Record<string, unknown> }
          parametersJsonSchema?: { properties?: Record<string, unknown> }
          parameters_json_schema?: { properties?: Record<string, unknown> }
        }
        if (typeof d.name === 'string' && d.name.length > 0) {
          const props =
            d.parameters?.properties ??
            d.parametersJsonSchema?.properties ??
            d.parameters_json_schema?.properties
          tools.push({
            name: d.name,
            ...(props && typeof props === 'object' ? { properties: props } : {}),
          })
        }
      }
    }
  }

  let reasoningOverride: CanonicalRequest['reasoningOverride']
  const genCfg = (rawBody.generationConfig ?? rawBody.generation_config) as Record<string, unknown> | undefined
  const thCfg =
    genCfg && typeof genCfg === 'object'
      ? ((genCfg.thinkingConfig ?? genCfg.thinking_config) as Record<string, unknown> | undefined)
      : undefined
  if (thCfg && typeof thCfg === 'object') {
    const rawBudget = thCfg.thinkingBudget ?? thCfg.thinking_budget
    const rawLevel = thCfg.thinkingLevel ?? thCfg.thinking_level
    if (rawBudget !== undefined && rawBudget !== null) {
      if (typeof rawBudget !== 'number' || !Number.isFinite(rawBudget) || rawBudget < -1) {
        throw new ProtocolValidationError(
          'Invalid "thinkingConfig.thinkingBudget": expected integer >= -1',
          { status: 400, code: 'INVALID_ARGUMENT' },
        )
      }
      if (rawBudget === 0) {
        reasoningOverride = { effort: 'none' }
      } else if (rawBudget > 0) {
        const cap = Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(rawBudget))
        reasoningOverride = { minTokens: Math.min(cap, Math.max(16, Math.round(cap * 0.7))), maxTokens: cap }
      }
    } else if (rawLevel !== undefined && rawLevel !== null) {
      if (typeof rawLevel !== 'string') {
        throw new ProtocolValidationError('Invalid "thinkingConfig.thinkingLevel": expected string', {
          status: 400,
          code: 'INVALID_ARGUMENT',
        })
      }
      reasoningOverride = { effort: validateReasoningEffort(rawLevel) }
    }
  }

  const resolvedModel = params.model.trim() || defaultModel

  return {
    protocol: 'gemini',
    model: resolvedModel,
    stream,
    messages,
    tools,
    rawBody,
    ...(reasoningOverride ? { reasoningOverride } : {}),
    meta: { geminiSse },
  }
}

export function buildGeminiModelDescriptor(modelId: string) {
  return {
    name: `models/${modelId}`,
    baseModelId: modelId,
    version: '001',
    displayName: `Mock LLM (${modelId})`,
    description: 'High-concurrency deterministic multi-turn benchmark Mock LLM model',
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
  }
}

export async function sendGeminiCompletion(
  res: ServerResponse,
  plan: CanonicalCompletionPlan,
): Promise<StreamDeliveryStats> {
  const hasTools = Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0
  const hasReasoning = plan.reasoning.length > 0
  const hasContent = plan.content.length > 0 || (!hasReasoning && !hasTools)
  const { completionTokens, reasoningTokens } = estimateCompletionTokens(plan)
  const useSse = plan.meta?.geminiSse === true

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
    const parts: unknown[] = []
    if (hasReasoning) {
      parts.push({ text: plan.reasoning, thought: true })
    }
    if (hasContent) {
      parts.push({ text: plan.content })
    }
    if (hasTools) {
      for (const tc of plan.toolCalls!) {
        parts.push({
          functionCall: {
            id: tc.id,
            name: tc.name,
            args: safeParseJsonObject(tc.arguments),
          },
        })
      }
    }

    // Per Gemini spec: totalTokenCount = promptTokenCount + candidatesTokenCount + thoughtsTokenCount (P0-3)
    const nonThoughtCandidates = Math.max(0, completionTokens - reasoningTokens)

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        responseId: plan.id,
        modelVersion: plan.model,
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: plan.promptTokens,
          candidatesTokenCount: nonThoughtCandidates,
          ...(reasoningTokens > 0 ? { thoughtsTokenCount: reasoningTokens } : {}),
          totalTokenCount: plan.promptTokens + nonThoughtCandidates + reasoningTokens,
        },
      }),
    )
    return { completionTokens, pacedTokens: 0, streamSec: 0, aborted: false, clientDisconnected: false }
  }

  const pacer = new MonotonicTokenPacer(plan.tokPerSec)
  const bp = createBackpressureTracker()
  let framesEmitted = 0
  let emittedContentOrTool = false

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

  if (useSse) {
    writeSseHeaders(res)
  } else {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    })
    if (!(await writeWithBackpressure(res, '[\n', bp))) {
      return disconnectedStats(false)
    }
  }

  const emitChunk = async (chunkObj: Record<string, unknown>): Promise<boolean> => {
    if (isResponseDisconnected(res)) return false
    if (useSse) {
      const ok = await writeSseDataAsync(res, chunkObj, bp)
      if (ok) framesEmitted++
      return ok
    }
    const ok = await writeWithBackpressure(res, `${framesEmitted > 0 ? ',\n' : ''}${JSON.stringify(chunkObj)}`, bp)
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

  // 1. Thought chunks (`thought: true`)
  for (const chunk of splitIntoChunks(plan.reasoning)) {
    const ok = await emitChunk({
      responseId: plan.id,
      modelVersion: plan.model,
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text: chunk, thought: true }] },
        },
      ],
    })
    if (!ok) return disconnectedStats(false)
    emittedContentOrTool = true
    if (maybeAbort()) return disconnectedStats(true)
    if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
  }

  // 2. Text content chunks
  for (const chunk of splitIntoChunks(plan.content)) {
    const ok = await emitChunk({
      responseId: plan.id,
      modelVersion: plan.model,
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text: chunk }] },
        },
      ],
    })
    if (!ok) return disconnectedStats(false)
    emittedContentOrTool = true
    if (maybeAbort()) return disconnectedStats(true)
    if (!(await pacer.pace(chunk, res))) return disconnectedStats(false)
  }

  // 3. Function call chunks (Gemini delivers each functionCall as a complete object; pace slices cleanly)
  if (hasTools) {
    for (const tc of plan.toolCalls!) {
      if (plan.paceArgs) {
        const paceSlices = splitIntoChunks(tc.name + tc.arguments)
        for (const slice of paceSlices) {
          if (isResponseDisconnected(res)) return disconnectedStats(false)
          if (!(await pacer.pace(slice, res))) return disconnectedStats(false)
        }
      }
      const ok = await emitChunk({
        responseId: plan.id,
        modelVersion: plan.model,
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: tc.id,
                    name: tc.name,
                    args: safeParseJsonObject(tc.arguments),
                  },
                },
              ],
            },
          },
        ],
      })
      if (!ok) return disconnectedStats(false)
      emittedContentOrTool = true
      if (maybeAbort()) return disconnectedStats(true)
    }
  }

  // Ensure completely empty replies emit an initial content chunk before terminal abort/finish (P1-R2-2, P2-4b)
  if (!emittedContentOrTool) {
    const okEmpty = await emitChunk({
      responseId: plan.id,
      modelVersion: plan.model,
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text: '' }] },
        },
      ],
    })
    if (!okEmpty) return disconnectedStats(false)
    emittedContentOrTool = true
    if (maybeAbort()) return disconnectedStats(true)
  }

  // Pre-terminal midstream abort guard for 1-chunk, empty, or single-tool-call streams (P1-3, P1-R2-2)
  if (maybeAbort(true)) return disconnectedStats(true)

  // 4. Final chunk with `finishReason: 'STOP'` and non-double-counted `usageMetadata` (P0-3)
  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = Math.max(completionTokens, pacedTokens)
  const finalThoughtsTokens = Math.min(reasoningTokens, finalCompletionTokens)
  const finalCandidatesTokens = Math.max(0, finalCompletionTokens - finalThoughtsTokens)

  const okFinal = await emitChunk({
    responseId: plan.id,
    modelVersion: plan.model,
    candidates: [
      {
        index: 0,
        content: { role: 'model', parts: [] },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: plan.promptTokens,
      candidatesTokenCount: finalCandidatesTokens,
      ...(finalThoughtsTokens > 0 ? { thoughtsTokenCount: finalThoughtsTokens } : {}),
      totalTokenCount: plan.promptTokens + finalCandidatesTokens + finalThoughtsTokens,
    },
  })
  if (!okFinal || isResponseDisconnected(res)) {
    return disconnectedStats(false)
  }

  if (!useSse) {
    if (!(await writeWithBackpressure(res, '\n]', bp))) {
      return disconnectedStats(false)
    }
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

export const geminiCodec: ProtocolCodec = {
  id: 'gemini',
  sendCompletion: sendGeminiCompletion,
  sendError: sendGeminiError,
}
