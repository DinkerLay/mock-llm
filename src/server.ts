/**
 * High-Concurrency Stateful Native-DSH Trace SSE Replayer (`@dinkerlay/mock-llm` v2).
 *
 * Supported LLM Wire Protocols (all sharing ONE canonical `TraceCatalog` + `SessionCursorStore` engine):
 *   1. OpenAI / DeepSeek Chat Completions: `POST /v1/chat/completions`, `/chat/completions`, `GET /v1/models`
 *   2. Anthropic / Claude Messages API:    `POST /v1/messages`, `/messages`, `POST /v1/messages/count_tokens`
 *   3. OpenAI Responses API:               `POST /v1/responses`, `/responses` (stateless + `previous_response_id`)
 *   4. Google Gemini Generative Language:  `POST /v1beta/models/:model:generateContent`,
 *                                          `POST /v1beta/models/:model:streamGenerateContent`,
 *                                          `POST /v1beta/models/:model:countTokens`, `GET /v1beta/models`
 */

import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import {
  ALL_DEPTH_TIERS,
  ALL_PROFILES,
  ALL_SCENARIO_CATEGORIES,
  type DepthTier,
  type MockLlmServerConfig,
} from './types.js'
import {
  parseCategoryList,
  parseDatasetList,
} from './traces/registry.js'
import { createMulberry32, MAX_CHAIN_TURNS, TraceCatalog } from './traces/catalog.js'
import {
  detectAuxiliaryRequest,
  extractExplicitTag,
  SessionCursorStore,
} from './session-store.js'
import { STATEFUL_PROJECT_TRACE_PREFIX } from './traces/executable-engine.js'
import {
  CassetteStore,
  computeRequestFingerprint,
  fetchUpstreamForRecord,
} from './cassette.js'
import {
  adaptToolCallArgs,
  ALL_PROTOCOLS,
  anthropicMessagesCodec,
  buildGeminiModelDescriptor,
  CHARS_PER_TOKEN,
  extractHeaderReasoningOverride,
  geminiCodec,
  isResponseDisconnected,
  matchGeminiRoute,
  MAX_REASONING_TOKENS_CEILING,
  openAiChatCodec,
  openAiResponsesCodec,
  parseAnthropicRequest,
  parseGeminiRequest,
  parseOpenAiChatRequest,
  parseOpenAiResponsesRequest,
  ProtocolValidationError,
  resolveReasoningPolicy,
  resolveToolCallName,
  ResponseHistoryStore,
  synthesizeReasoning,
  validateReasoningEffort,
  type CanonicalCompletionPlan,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalToolCall,
  type ProtocolCodec,
  type ProtocolErrorShape,
  type ProtocolId,
  type StreamDeliveryStats,
} from './protocols/index.js'

export { adaptToolCallArgs, resolveToolCallName }

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024 // 64 MiB ceiling (supports 500K-1M token DSH long-context payloads)
const MIN_REQUEST_BYTES = 1024
const MAX_REQUEST_BYTES_CEILING = 512 * 1024 * 1024
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const MAX_HTTP_TIMEOUT_MS = 2_147_483_647
const MAX_KEEP_ALIVE_TIMEOUT_MS = MAX_HTTP_TIMEOUT_MS - 1_000

class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeded ${limitBytes} bytes limit`)
  }
}

function readJsonBody<T>(req: IncomingMessage, maxBytes = DEFAULT_MAX_REQUEST_BYTES): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let exceeded = false
    req.on('data', (chunk: Buffer) => {
      if (exceeded) return
      total += chunk.length
      if (total > maxBytes) {
        exceeded = true
        req.pause()
        reject(new PayloadTooLargeError(maxBytes))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (exceeded) return
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(
            new ProtocolValidationError('Request JSON body must be a JSON object', {
              code: 'invalid_json_object',
            }),
          )
          return
        }
        resolve(parsed as T)
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', (err) => {
      if (!exceeded) reject(err)
    })
  })
}

function generateCompletionId(protocol: ProtocolId): string {
  const hex = crypto.randomBytes(8).toString('hex')
  switch (protocol) {
    case 'openai-chat':
      return `chatcmpl-mock-${hex}`
    case 'anthropic-messages':
      return `msg_mock_${hex}`
    case 'openai-responses':
      return `resp_mock_${hex}`
    case 'gemini':
      return `resp_gemini_mock_${hex}`
  }
}

function estimateCanonicalPromptTokens(canonical: CanonicalRequest): number {
  let chars = 0
  for (const m of canonical.messages) {
    chars += m.content.length
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + tc.arguments.length
      }
    }
  }
  if (canonical.tools.length > 0) {
    chars += canonical.tools.length * 48
  }
  return Math.max(32, Math.round(chars / CHARS_PER_TOKEN))
}

function computeCanonicalFingerprint(canonical: CanonicalRequest): string {
  return computeRequestFingerprint(
    canonical.model,
    canonical.messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      ...(m.toolCalls && m.toolCalls.length > 0
        ? {
            tool_calls: m.toolCalls.map((tc) => ({
              function: { name: tc.name, arguments: tc.arguments },
            })),
          }
        : {}),
    })),
  )
}

function getCodec(protocol: ProtocolId): ProtocolCodec {
  switch (protocol) {
    case 'openai-chat':
      return openAiChatCodec
    case 'anthropic-messages':
      return anthropicMessagesCodec
    case 'openai-responses':
      return openAiResponsesCodec
    case 'gemini':
      return geminiCodec
  }
}

export interface RunningMockLlmServer {
  readonly server: http.Server
  readonly catalog: TraceCatalog
  readonly sessions: SessionCursorStore
  readonly port: number
  readonly host: string
  readonly getStats: () => Record<string, unknown>
  readonly close: () => Promise<void>
}

export async function startMockLlmServer(config: MockLlmServerConfig): Promise<RunningMockLlmServer> {
  if (config.reasoning) {
    if (config.reasoning.effort !== undefined) {
      validateReasoningEffort(config.reasoning.effort)
    }
    const { minTokens, maxTokens } = config.reasoning
    if (
      minTokens !== undefined &&
      (!Number.isInteger(minTokens) || minTokens < 0 || minTokens > MAX_REASONING_TOKENS_CEILING)
    ) {
      throw new RangeError(
        `Invalid reasoning.minTokens (${minTokens}): expected integer in [0, ${MAX_REASONING_TOKENS_CEILING}]`,
      )
    }
    if (
      maxTokens !== undefined &&
      (!Number.isInteger(maxTokens) || maxTokens < 0 || maxTokens > MAX_REASONING_TOKENS_CEILING)
    ) {
      throw new RangeError(
        `Invalid reasoning.maxTokens (${maxTokens}): expected integer in [0, ${MAX_REASONING_TOKENS_CEILING}]`,
      )
    }
    if (minTokens !== undefined && maxTokens !== undefined && minTokens > maxTokens) {
      throw new RangeError(
        `Invalid reasoning bounds: minTokens (${minTokens}) cannot exceed maxTokens (${maxTokens})`,
      )
    }
  }

  const defaultReasoningPolicy = resolveReasoningPolicy(config.reasoning)
  const catalog = new TraceCatalog(config.selection)
  const sessionStore = new SessionCursorStore(catalog, config.sessions)
  const cassetteStore = config.cassette ? new CassetteStore(config.cassette.cassettePath) : null
  const responseHistory = new ResponseHistoryStore()
  const faultRng = createMulberry32(config.faults?.seed ?? 1337)
  const rate429 = Math.max(0, Math.min(1, config.faults?.rate429 ?? 0))
  const rate503 = Math.max(0, Math.min(1, config.faults?.rate503 ?? 0))
  const rateMidstreamAbort = Math.max(0, Math.min(1, config.faults?.rateMidstreamAbort ?? 0))

  if (
    config.maxRequestBytes !== undefined &&
    (typeof config.maxRequestBytes !== 'number' ||
      !Number.isInteger(config.maxRequestBytes) ||
      config.maxRequestBytes < MIN_REQUEST_BYTES ||
      config.maxRequestBytes > MAX_REQUEST_BYTES_CEILING)
  ) {
    throw new RangeError(
      `Invalid maxRequestBytes (${String(config.maxRequestBytes)}): expected integer in [${MIN_REQUEST_BYTES}, ${MAX_REQUEST_BYTES_CEILING}]`,
    )
  }
  if (
    config.keepAliveTimeoutMs !== undefined &&
    (typeof config.keepAliveTimeoutMs !== 'number' ||
      !Number.isInteger(config.keepAliveTimeoutMs) ||
      config.keepAliveTimeoutMs < 1_000 ||
      config.keepAliveTimeoutMs > MAX_KEEP_ALIVE_TIMEOUT_MS)
  ) {
    throw new RangeError(
      `Invalid keepAliveTimeoutMs (${String(config.keepAliveTimeoutMs)}): expected integer in [1000, ${MAX_KEEP_ALIVE_TIMEOUT_MS}]`,
    )
  }
  if (
    config.requestTimeoutMs !== undefined &&
    (typeof config.requestTimeoutMs !== 'number' ||
      !Number.isInteger(config.requestTimeoutMs) ||
      config.requestTimeoutMs < 0 ||
      config.requestTimeoutMs > MAX_HTTP_TIMEOUT_MS)
  ) {
    throw new RangeError(
      `Invalid requestTimeoutMs (${String(config.requestTimeoutMs)}): expected integer in [0, ${MAX_HTTP_TIMEOUT_MS}]`,
    )
  }

  const maxRequestBytes = config.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES
  const keepAliveTimeoutMs = config.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  let requestsTotal = 0
  let auxiliaryRequestsBypassed = 0
  let compactionBypassedTotal = 0
  const requestsByProtocol: Record<ProtocolId, number> = {
    'openai-chat': 0,
    'anthropic-messages': 0,
    'openai-responses': 0,
    gemini: 0,
  }
  let activeStreams = 0
  let peakActiveStreams = 0
  let toolCallsEmitted = 0
  let injected429Count = 0
  let injected503Count = 0
  let injectedMidstreamAbortCount = 0
  let sseBackpressureEvents = 0
  let sseBackpressureWaitMs = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalPacedTokens = 0
  let totalStreamSec = 0
  let pacedStreamsCompleted = 0
  const uniqueTracesSeen = new Set<string>()
  const uniqueDatasetsSeen = new Set<string>()
  const uniqueCategoriesSeen = new Set<string>()

  const recordStreamCompletion = (
    promptTokens: number,
    stats: StreamDeliveryStats,
    paced: boolean,
  ) => {
    totalPromptTokens += promptTokens
    totalCompletionTokens += stats.completionTokens
    sseBackpressureEvents += stats.backpressureEvents ?? 0
    sseBackpressureWaitMs += stats.backpressureWaitMs ?? 0
    if (paced && stats.pacedTokens >= 10) {
      totalPacedTokens += stats.pacedTokens
      totalStreamSec += stats.streamSec
      pacedStreamsCompleted++
    }
  }

  const commitResponseChainIfApplicable = (
    canonical: CanonicalRequest,
    completionId: string,
    plan: CanonicalCompletionPlan,
    stats: { aborted: boolean; clientDisconnected: boolean },
  ) => {
    if (canonical.protocol !== 'openai-responses' || stats.aborted || stats.clientDisconnected) return
    const assistantMsg: CanonicalMessage = {
      role: 'assistant',
      content: plan.content,
      ...(plan.toolCalls && plan.toolCalls.length > 0 ? { toolCalls: plan.toolCalls } : {}),
    }
    const baseHistory = canonical.chainHistoryBase ?? canonical.messages
    responseHistory.set(completionId, [...baseHistory, assistantMsg])
  }

  /**
   * Single Source of Truth Inference Handler shared across ALL 4 wire protocols.
   */
  const handleCanonicalInference = async (
    req: IncomingMessage,
    res: ServerResponse,
    canonical: CanonicalRequest,
    codec: ProtocolCodec,
  ): Promise<void> => {
    const headerReasoningOverride = extractHeaderReasoningOverride(req.headers)
    const reasoningPolicy = resolveReasoningPolicy(
      config.reasoning,
      headerReasoningOverride ?? canonical.reasoningOverride,
    )

    requestsTotal++
    requestsByProtocol[canonical.protocol]++

    const completionId = generateCompletionId(canonical.protocol)
    const created = Math.floor(Date.now() / 1000)
    const promptTokens = estimateCanonicalPromptTokens(canonical)

    // 1. INV-2: Fast-path Auxiliary / Title / Compaction Bypass (ZERO session cursor mutation!)
    const auxKind = detectAuxiliaryRequest(req.headers, canonical)
    if (auxKind) {
      auxiliaryRequestsBypassed++
      if (auxKind === 'compaction') compactionBypassedTotal++
      const auxContent =
        auxKind === 'title'
          ? 'DSH Trace Replay Session'
          : auxKind === 'compaction'
            ? 'Compacted summary: prior workspace exploration, tool executions, and intermediate edits completed cleanly. Continue with the remaining verification steps.'
            : 'Auxiliary task acknowledged.'
      const plan: CanonicalCompletionPlan = {
        id: completionId,
        created,
        model: canonical.model,
        stream: canonical.stream,
        reasoning: '',
        content: auxContent,
        paceArgs: true,
        promptTokens,
        ttftMs: 15,
        tokPerSec: 1000,
        abortMidstream: false,
        meta: canonical.meta,
      }
      const stats = await codec.sendCompletion(res, plan)
      commitResponseChainIfApplicable(canonical, completionId, plan, stats)
      recordStreamCompletion(plan.promptTokens, stats, false)
      return
    }

    // 2. Deterministic Fault Injection (429 / 503) in native protocol error envelope
    if (rate429 > 0 || rate503 > 0) {
      const r = faultRng()
      if (r < rate429) {
        injected429Count++
        codec.sendError(res, {
          status: 429,
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
          message: 'Injected rate limit fault by mock-llm',
          retryAfterSec: 1,
        })
        return
      }
      if (r < rate429 + rate503) {
        injected503Count++
        codec.sendError(res, {
          status: 503,
          type: 'overloaded_error',
          code: 'server_overloaded',
          message: 'Injected transient upstream 503 fault by mock-llm',
          retryAfterSec: 1,
        })
        return
      }
    }

    const shouldAbortMidstream = canonical.stream && rateMidstreamAbort > 0 && faultRng() < rateMidstreamAbort

    // 3. Cross-Protocol Record & Replay Cassette Lookup
    const fingerprint = cassetteStore ? computeCanonicalFingerprint(canonical) : ''
    if (cassetteStore) {
      const cached = cassetteStore.lookup(fingerprint)
      if (cached) {
        activeStreams++
        peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
        try {
          const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
          const cachedToolCalls: CanonicalToolCall[] | undefined = cached.response.tool_calls?.map((tc) => ({
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          }))
          const plan: CanonicalCompletionPlan = {
            id: completionId,
            created,
            model: canonical.model,
            stream: canonical.stream,
            reasoning: cached.response.reasoning_content ?? '',
            content: cached.response.content ?? '',
            toolCalls: cachedToolCalls,
            paceArgs: true,
            promptTokens: cached.response.usage?.prompt_tokens ?? promptTokens,
            ttftMs: ttft,
            tokPerSec: config.tokPerSec,
            abortMidstream: shouldAbortMidstream,
            meta: canonical.meta,
          }
          const stats = await codec.sendCompletion(res, plan)
          if (stats.aborted) injectedMidstreamAbortCount++
          if (cachedToolCalls?.length) toolCallsEmitted += cachedToolCalls.length
          commitResponseChainIfApplicable(canonical, completionId, plan, stats)
          recordStreamCompletion(
            plan.promptTokens,
            stats,
            canonical.stream && !stats.aborted && !stats.clientDisconnected,
          )
        } finally {
          activeStreams = Math.max(0, activeStreams - 1)
        }
        return
      }
    }

    const explicitTag = extractExplicitTag(canonical.messages)

    // 4. Record mode upstream proxy (OpenAI Chat Completions capture -> replays across all 4 protocols)
    if (cassetteStore && config.cassette?.recordUpstreamUrl && !explicitTag) {
      if (canonical.protocol !== 'openai-chat') {
        codec.sendError(res, {
          status: 400,
          type: 'invalid_request_error',
          code: 'record_upstream_openai_only',
          message:
            'Upstream cassette recording (--record-upstream) currently supports OpenAI Chat Completions (/v1/chat/completions). Recorded cassettes replay across all 4 protocols.',
        })
        return
      }
      activeStreams++
      peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
      try {
        const upstream = await fetchUpstreamForRecord({
          upstreamBaseUrl: config.cassette.recordUpstreamUrl,
          apiKey: config.cassette.recordApiKey,
          requestBody: canonical.rawBody,
        })
        const lastUser = [...canonical.messages].reverse().find((m) => m.role === 'user')
        await cassetteStore.append({
          schemaVersion: 1,
          recordedAt: new Date().toISOString(),
          fingerprint,
          model: canonical.model,
          messageCount: canonical.messages.length,
          lastUserPreview: (lastUser?.content ?? '').slice(0, 140),
          response: upstream,
        })
        const upstreamToolCalls: CanonicalToolCall[] | undefined = upstream.tool_calls?.map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        }))
        const plan: CanonicalCompletionPlan = {
          id: completionId,
          created,
          model: canonical.model,
          stream: canonical.stream,
          reasoning: upstream.reasoning_content ?? '',
          content: upstream.content ?? '',
          toolCalls: upstreamToolCalls,
          paceArgs: true,
          promptTokens: upstream.usage?.prompt_tokens ?? promptTokens,
          ttftMs: 0,
          tokPerSec: config.tokPerSec,
          abortMidstream: false,
          meta: canonical.meta,
        }
        const stats = await codec.sendCompletion(res, plan)
        if (upstreamToolCalls?.length) toolCallsEmitted += upstreamToolCalls.length
        recordStreamCompletion(
          plan.promptTokens,
          stats,
          canonical.stream && !stats.aborted && !stats.clientDisconnected,
        )
      } finally {
        activeStreams = Math.max(0, activeStreams - 1)
      }
      return
    }

    // 5. O(1) Stateful Native-DSH Trace Turn-Cursor Resolution
    const resolved = sessionStore.resolveTurn(req.headers, canonical)
    if (resolved.kind === 'error') {
      codec.sendError(res, {
        status: resolved.status,
        type: resolved.status === 404 ? 'not_found_error' : 'invalid_request_error',
        code: resolved.code,
        message: resolved.message,
      })
      return
    }

    const canonicalTraceId = resolved.trace.id.startsWith(STATEFUL_PROJECT_TRACE_PREFIX)
      ? `${STATEFUL_PROJECT_TRACE_PREFIX}project`
      : resolved.trace.id
    uniqueTracesSeen.add(canonicalTraceId)
    uniqueDatasetsSeen.add(resolved.trace.datasetId)
    uniqueCategoriesSeen.add(resolved.trace.category)

    const finalReasoning = synthesizeReasoning({
      baseReasoning: resolved.reasoning,
      policy: reasoningPolicy,
      contextHint: `${resolved.trace.id} step ${resolved.stepIndex + 1}/${resolved.trace.steps.length}`,
      seedKey: `${resolved.sessionKey}|${resolved.trace.id}|t${resolved.turnNumber}|s${resolved.stepIndex}|j${resolved.isJobWaitPoll ? 1 : 0}`,
    })

    let deliveredCleanly = false
    let rolledBack = false
    const rollbackOnce = () => {
      if (deliveredCleanly || rolledBack) return
      rolledBack = true
      // INV-S4: Roll back cursor synchronously so immediate client retry replays this exact step cleanly.
      sessionStore.rollbackStep(resolved.sessionKey, resolved.rollbackToken)
    }
    if (isResponseDisconnected(res)) {
      rollbackOnce()
      return
    }
    const onPrematureClose = () => {
      if (!deliveredCleanly && !res.writableEnded && !res.writableFinished) {
        rollbackOnce()
      }
    }
    res.once('close', onPrematureClose)

    activeStreams++
    peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
    try {
      const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
      const plan: CanonicalCompletionPlan = {
        id: completionId,
        created,
        model: canonical.model,
        stream: canonical.stream,
        reasoning: finalReasoning,
        content: resolved.content,
        ...(resolved.toolCalls.length > 0 ? { toolCalls: resolved.toolCalls } : {}),
        paceArgs: true,
        promptTokens: resolved.promptTokensHint ?? promptTokens,
        ttftMs: ttft,
        tokPerSec: config.tokPerSec,
        abortMidstream: shouldAbortMidstream,
        meta: canonical.meta,
      }
      const stats = await codec.sendCompletion(res, plan)
      if (stats.aborted) injectedMidstreamAbortCount++
      if (stats.aborted || stats.clientDisconnected) {
        rollbackOnce()
      } else {
        deliveredCleanly = true
        if (resolved.toolCalls.length > 0) {
          toolCallsEmitted += resolved.toolCalls.length
        }
      }
      commitResponseChainIfApplicable(canonical, completionId, plan, stats)
      recordStreamCompletion(
        plan.promptTokens,
        stats,
        canonical.stream && !stats.aborted && !stats.clientDisconnected,
      )
    } catch (err) {
      rollbackOnce()
      throw err
    } finally {
      res.off('close', onPrematureClose)
      activeStreams = Math.max(0, activeStreams - 1)
    }
  }

  const buildHealthPayload = () => {
    const avgTokPerSec =
      totalStreamSec > 0 ? Math.round((totalPacedTokens / totalStreamSec) * 10) / 10 : config.tokPerSec
    const tracesByCategory: Record<string, number> = {}
    for (const c of ALL_SCENARIO_CATEGORIES) {
      tracesByCategory[c] = catalog.byCategory.get(c)?.length ?? 0
    }
    const tracesByDepth: Record<string, number> = {}
    for (const d of ALL_DEPTH_TIERS) {
      tracesByDepth[d] = catalog.byDepth.get(d)?.length ?? 0
    }
    const tracesByDataset: Record<string, number> = {}
    for (const st of catalog.datasetStatuses) {
      if (st.loadedTraces > 0) tracesByDataset[st.metadata.id] = st.loadedTraces
    }
    const sessionStats = sessionStore.getStats()
    return {
      ok: true,
      service: 'mock-llm',
      version: '2.0.0',
      architecture: 'native-dsh-trace-replayer-v2',
      model: config.modelId,
      supportedProtocols: [...ALL_PROTOCOLS],
      profile: catalog.profile,
      sseIntegrityMarker: sessionStats.sseIntegrityMarker,
      loadedTracesTotal: catalog.traces.length,
      tracesByCategory,
      tracesByDepth,
      tracesByDataset,
      effectiveCategoryWeights: catalog.effectiveWeights,
      configuredTtftMs: config.ttftMs,
      configuredTokPerSec: config.tokPerSec,
      configuredReasoning: {
        mode: defaultReasoningPolicy.mode,
        effort: defaultReasoningPolicy.effortLabel,
        minTokens: defaultReasoningPolicy.minTokens,
        maxTokens: defaultReasoningPolicy.maxTokens,
      },
      maxRequestBytes,
      keepAliveTimeoutMs,
      requestTimeoutMs,
      actualAvgTokPerSec: avgTokPerSec,
      pacedStreamsCompleted,
      requestsTotal,
      auxiliaryRequestsBypassed,
      compactionBypassedTotal,
      requestsByProtocol: { ...requestsByProtocol },
      activeStreams,
      peakActiveStreams,
      activeSessions: sessionStats.activeSessions,
      maxSessions: sessionStats.maxSessions,
      sessionsCreated: sessionStats.sessionsCreated,
      sessionsEvicted: sessionStats.sessionsEvicted,
      sessionChainsTotal: sessionStats.sessionChainsTotal,
      jobWaitPollsEmitted: sessionStats.jobWaitPollsEmitted,
      toolErrorPolicy: sessionStats.toolErrorPolicy,
      maxToolInfraRetries: sessionStats.maxToolInfraRetries,
      toolInfraRetriesEmitted: sessionStats.toolInfraRetriesEmitted,
      toolInfraAbortsEmitted: sessionStats.toolInfraAbortsEmitted,
      undeclaredToolsFiltered: sessionStats.undeclaredToolsFiltered,
      stepRollbacksTotal: sessionStats.stepRollbacksTotal,
      maxTurnDepthObserved: sessionStats.maxTurnDepthObserved,
      rollingGcStepsEmitted: sessionStats.rollingGcStepsEmitted,
      sseBackpressureEvents,
      sseBackpressureWaitMs: Math.round(sseBackpressureWaitMs),
      responsesChainCacheSize: responseHistory.size,
      totalPromptTokens,
      totalCompletionTokens,
      totalPacedTokens,
      toolCallsEmitted,
      injectedFaults: {
        http429: injected429Count,
        http503: injected503Count,
        midstreamAbort: injectedMidstreamAbortCount,
      },
      uniqueTracesExecuted: uniqueTracesSeen.size,
      uniqueDatasetsExecuted: [...uniqueDatasetsSeen].sort(),
      uniqueCategoriesExecuted: [...uniqueCategoriesSeen].sort(),
      cassette: cassetteStore
        ? {
            ...cassetteStore.getStats(),
            mode: config.cassette?.recordUpstreamUrl ? 'record+replay' : 'replay-only',
          }
        : null,
    }
  }

  const serverTiming = {
    tokPerSec: config.tokPerSec,
    ttftMs: config.ttftMs,
    ...(config.reasoning ? { reasoning: config.reasoning } : {}),
  }

  const handleTracesList = (url: URL, res: ServerResponse) => {
    const dsParam = url.searchParams.get('dataset')
    const catParam = url.searchParams.get('category')
    const depthParam = url.searchParams.get('depth')
    const minIdleRaw = url.searchParams.get('minIdleSec')
    const maxIdleRaw = url.searchParams.get('maxIdleSec')
    const offsetRaw = url.searchParams.get('offset')
    const limitRaw = url.searchParams.get('limit')

    let offset = 0
    if (offsetRaw !== null) {
      const parsed = offsetRaw.trim().length > 0 ? Number(offsetRaw) : Number.NaN
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid query parameter "offset": "${offsetRaw}" (expected non-negative integer)`)
      }
      offset = parsed
    }
    let limit = 200
    if (limitRaw !== null) {
      const parsed = limitRaw.trim().length > 0 ? Number(limitRaw) : Number.NaN
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 2000) {
        throw new Error(`Invalid query parameter "limit": "${limitRaw}" (expected integer in 1..2000)`)
      }
      limit = parsed
    }
    let depthTier: DepthTier | undefined
    if (depthParam !== null && depthParam.trim().length > 0) {
      if (!(ALL_DEPTH_TIERS as readonly string[]).includes(depthParam)) {
        throw new Error(`Invalid query parameter "depth": "${depthParam}" (expected short|medium|long)`)
      }
      depthTier = depthParam as DepthTier
    }
    let minEstimatedIdleSec: number | undefined
    if (minIdleRaw !== null && minIdleRaw.trim().length > 0) {
      const parsed = Number(minIdleRaw)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid query parameter "minIdleSec": "${minIdleRaw}" (expected non-negative finite number)`)
      }
      minEstimatedIdleSec = parsed
    }
    let maxEstimatedIdleSec: number | undefined
    if (maxIdleRaw !== null && maxIdleRaw.trim().length > 0) {
      const parsed = Number(maxIdleRaw)
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid query parameter "maxIdleSec": "${maxIdleRaw}" (expected non-negative finite number)`)
      }
      maxEstimatedIdleSec = parsed
    }
    if (minEstimatedIdleSec !== undefined && maxEstimatedIdleSec !== undefined && minEstimatedIdleSec > maxEstimatedIdleSec) {
      throw new Error(`Invalid duration range: minIdleSec (${minEstimatedIdleSec}) > maxIdleSec (${maxEstimatedIdleSec})`)
    }

    const datasetIds = dsParam ? parseDatasetList(dsParam) : undefined
    const categories = catParam ? parseCategoryList(catParam) : undefined

    const result = catalog.listDescriptors({
      datasetIds,
      categories,
      depthTier,
      minEstimatedIdleSec,
      maxEstimatedIdleSec,
      timing: serverTiming,
      offset,
      limit,
    })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(result))
  }

  const handleTracesSample = async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readJsonBody<{
      count?: unknown
      seed?: unknown
      mode?: unknown
      categories?: string[] | string
      datasets?: string[] | string
      depthTier?: unknown
      minEstimatedIdleSec?: unknown
      maxEstimatedIdleSec?: unknown
      chainTurns?: unknown
      multiTurnRatio?: unknown
      userTag?: string
    }>(req, maxRequestBytes)

    let count = 10
    if (body.count !== undefined) {
      if (typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 1 || body.count > 10_000) {
        throw new Error(`Invalid "count": ${JSON.stringify(body.count)} (expected integer in 1..10000)`)
      }
      count = body.count
    }
    let seed = 20261231
    if (body.seed !== undefined) {
      if (typeof body.seed !== 'number' || !Number.isFinite(body.seed)) {
        throw new Error(`Invalid "seed": ${JSON.stringify(body.seed)} (expected finite number)`)
      }
      seed = body.seed
    }
    let mode: 'weighted' | 'drain-all' = 'weighted'
    if (body.mode !== undefined) {
      if (body.mode !== 'weighted' && body.mode !== 'drain-all') {
        throw new Error(`Invalid "mode": ${JSON.stringify(body.mode)} (expected "weighted" or "drain-all")`)
      }
      mode = body.mode
    }
    let chainTurns = 1
    if (body.chainTurns !== undefined) {
      if (
        typeof body.chainTurns !== 'number' ||
        !Number.isInteger(body.chainTurns) ||
        body.chainTurns < 1 ||
        body.chainTurns > MAX_CHAIN_TURNS
      ) {
        throw new Error(`Invalid "chainTurns": ${JSON.stringify(body.chainTurns)} (expected integer in 1..${MAX_CHAIN_TURNS})`)
      }
      chainTurns = body.chainTurns
    }
    let multiTurnRatio: number | undefined
    if (body.multiTurnRatio !== undefined) {
      if (typeof body.multiTurnRatio !== 'number' || !Number.isFinite(body.multiTurnRatio) || body.multiTurnRatio < 0 || body.multiTurnRatio > 1) {
        throw new Error(`Invalid "multiTurnRatio": ${JSON.stringify(body.multiTurnRatio)} (expected number in [0, 1])`)
      }
      multiTurnRatio = body.multiTurnRatio
    }
    let depthTier: DepthTier | undefined
    if (body.depthTier !== undefined) {
      if (typeof body.depthTier !== 'string' || !(ALL_DEPTH_TIERS as readonly string[]).includes(body.depthTier)) {
        throw new Error(`Invalid "depthTier": ${JSON.stringify(body.depthTier)} (expected short|medium|long)`)
      }
      depthTier = body.depthTier as DepthTier
    }
    let minEstimatedIdleSec: number | undefined
    if (body.minEstimatedIdleSec !== undefined) {
      if (typeof body.minEstimatedIdleSec !== 'number' || !Number.isFinite(body.minEstimatedIdleSec) || body.minEstimatedIdleSec < 0) {
        throw new Error(`Invalid "minEstimatedIdleSec": ${JSON.stringify(body.minEstimatedIdleSec)} (expected non-negative finite number)`)
      }
      minEstimatedIdleSec = body.minEstimatedIdleSec
    }
    let maxEstimatedIdleSec: number | undefined
    if (body.maxEstimatedIdleSec !== undefined) {
      if (typeof body.maxEstimatedIdleSec !== 'number' || !Number.isFinite(body.maxEstimatedIdleSec) || body.maxEstimatedIdleSec < 0) {
        throw new Error(`Invalid "maxEstimatedIdleSec": ${JSON.stringify(body.maxEstimatedIdleSec)} (expected non-negative finite number)`)
      }
      maxEstimatedIdleSec = body.maxEstimatedIdleSec
    }
    if (minEstimatedIdleSec !== undefined && maxEstimatedIdleSec !== undefined && minEstimatedIdleSec > maxEstimatedIdleSec) {
      throw new Error(`Invalid duration range: minEstimatedIdleSec (${minEstimatedIdleSec}) > maxEstimatedIdleSec (${maxEstimatedIdleSec})`)
    }

    const categories = Array.isArray(body.categories)
      ? parseCategoryList(body.categories.join(','))
      : typeof body.categories === 'string'
        ? parseCategoryList(body.categories)
        : undefined
    const datasets = Array.isArray(body.datasets)
      ? parseDatasetList(body.datasets.join(','))
      : typeof body.datasets === 'string'
        ? parseDatasetList(body.datasets)
        : undefined

    const plans = catalog.samplePlans({
      count,
      seed,
      mode,
      categories,
      datasets,
      depthTier,
      minEstimatedIdleSec,
      maxEstimatedIdleSec,
      timing: serverTiming,
      chainTurns,
      multiTurnRatio,
      userTag: typeof body.userTag === 'string' && body.userTag.length > 0 ? body.userTag : 'bench',
    })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        count: plans.length,
        timing: serverTiming,
        items: plans,
      }),
    )
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let activeCodec: ProtocolCodec | null = null
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const pathname = url.pathname
        const method = req.method ?? 'GET'

        // 1. Health & Telemetry
        if (pathname === '/health' && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(buildHealthPayload()))
          return
        }

        // 2. Prometheus Metrics
        if (pathname === '/metrics' && method === 'GET') {
          const h = buildHealthPayload()
          const lines = [
            '# HELP mock_llm_requests_total Total inference requests handled across all protocols',
            '# TYPE mock_llm_requests_total counter',
            `mock_llm_requests_total ${h.requestsTotal}`,
            '# HELP mock_llm_protocol_requests_total Total inference requests handled per wire protocol',
            '# TYPE mock_llm_protocol_requests_total counter',
            ...ALL_PROTOCOLS.map(
              (proto) => `mock_llm_protocol_requests_total{protocol="${proto}"} ${h.requestsByProtocol[proto]}`,
            ),
            '# HELP mock_llm_active_streams Currently active streaming responses',
            '# TYPE mock_llm_active_streams gauge',
            `mock_llm_active_streams ${h.activeStreams}`,
            '# HELP mock_llm_active_sessions Currently active stateful replay sessions',
            '# TYPE mock_llm_active_sessions gauge',
            `mock_llm_active_sessions ${h.activeSessions}`,
            '# HELP mock_llm_session_chains_total Total multi-turn session chains executed',
            '# TYPE mock_llm_session_chains_total counter',
            `mock_llm_session_chains_total ${h.sessionChainsTotal}`,
            '# HELP mock_llm_job_wait_polls_total Total native DSH background job_output wait polls emitted',
            '# TYPE mock_llm_job_wait_polls_total counter',
            `mock_llm_job_wait_polls_total ${h.jobWaitPollsEmitted}`,
            '# HELP mock_llm_step_rollbacks_total Total midstream-abort cursor rollbacks performed',
            '# TYPE mock_llm_step_rollbacks_total counter',
            `mock_llm_step_rollbacks_total ${h.stepRollbacksTotal}`,
            '# HELP mock_llm_compaction_bypassed_total Total DSH compaction requests bypassed without cursor mutation',
            '# TYPE mock_llm_compaction_bypassed_total counter',
            `mock_llm_compaction_bypassed_total ${h.compactionBypassedTotal}`,
            '# HELP mock_llm_rolling_gc_steps_total Total rolling workspace GC steps emitted',
            '# TYPE mock_llm_rolling_gc_steps_total counter',
            `mock_llm_rolling_gc_steps_total ${h.rollingGcStepsEmitted}`,
            '# HELP mock_llm_max_turn_depth Maximum consecutive turn depth observed for any session',
            '# TYPE mock_llm_max_turn_depth gauge',
            `mock_llm_max_turn_depth ${h.maxTurnDepthObserved}`,
            '# HELP mock_llm_sse_backpressure_events_total Total SSE socket drain backpressure pauses',
            '# TYPE mock_llm_sse_backpressure_events_total counter',
            `mock_llm_sse_backpressure_events_total ${h.sseBackpressureEvents}`,
            '# HELP mock_llm_sse_backpressure_wait_ms_total Cumulative milliseconds spent waiting on SSE drain',
            '# TYPE mock_llm_sse_backpressure_wait_ms_total counter',
            `mock_llm_sse_backpressure_wait_ms_total ${h.sseBackpressureWaitMs}`,
            '# HELP mock_llm_tool_infra_retries_total Total same-step retries emitted after sandbox infrastructure tool failures',
            '# TYPE mock_llm_tool_infra_retries_total counter',
            `mock_llm_tool_infra_retries_total ${h.toolInfraRetriesEmitted}`,
            '# HELP mock_llm_tool_infra_aborts_total Total traces aborted honestly after persistent sandbox infrastructure tool failures',
            '# TYPE mock_llm_tool_infra_aborts_total counter',
            `mock_llm_tool_infra_aborts_total ${h.toolInfraAbortsEmitted}`,
            '# HELP mock_llm_actual_tok_per_sec Observed per-stream completion speed',
            '# TYPE mock_llm_actual_tok_per_sec gauge',
            `mock_llm_actual_tok_per_sec ${h.actualAvgTokPerSec}`,
            '# HELP mock_llm_traces_loaded Total enabled native DSH traces loaded',
            '# TYPE mock_llm_traces_loaded gauge',
            `mock_llm_traces_loaded ${h.loadedTracesTotal}`,
          ]
          res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
          res.end(`${lines.join('\n')}\n`)
          return
        }

        // 3. OpenAI & Anthropic Compatible Models Discovery
        if ((pathname === '/v1/models' || pathname === '/models') && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: config.modelId,
                  object: 'model',
                  type: 'model',
                  display_name: config.modelId,
                  created: 1767000000,
                  created_at: '2026-01-01T00:00:00Z',
                  owned_by: 'dinkerlay-mock-llm',
                },
              ],
              first_id: config.modelId,
              last_id: config.modelId,
              has_more: false,
            }),
          )
          return
        }
        const singleModelMatch = /^\/(?:v1\/)?models\/([^/:]+)$/.exec(pathname)
        if (singleModelMatch && method === 'GET') {
          activeCodec = openAiChatCodec
          let decodedModel: string
          try {
            decodedModel = decodeURIComponent(singleModelMatch[1]!).trim()
          } catch {
            throw new ProtocolValidationError(`Malformed model identifier "${singleModelMatch[1]}"`, {
              status: 400,
              code: 'invalid_model',
            })
          }
          if (!decodedModel) {
            throw new ProtocolValidationError('Empty model identifier', { status: 400, code: 'invalid_model' })
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              id: decodedModel,
              object: 'model',
              type: 'model',
              display_name: decodedModel,
              created: 1767000000,
              created_at: '2026-01-01T00:00:00Z',
              owned_by: 'dinkerlay-mock-llm',
            }),
          )
          return
        }

        // 4. Selectable Native DSH Datasets Discovery
        if (pathname === '/v1/datasets' && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              profile: catalog.profile,
              availableProfiles: ALL_PROFILES,
              availableCategories: ALL_SCENARIO_CATEGORIES,
              availableDepthTiers: ALL_DEPTH_TIERS,
              supportedProtocols: [...ALL_PROTOCOLS],
              effectiveCategoryWeights: catalog.effectiveWeights,
              totalLoadedTraces: catalog.traces.length,
              durationSummary: catalog.getDurationSummary(serverTiming),
              datasets: catalog.datasetStatuses.map((s) => ({
                ...s.metadata,
                available: s.available,
                enabled: s.enabled,
                loadedTraces: s.loadedTraces,
                uniqueTasks: s.uniqueTasks,
                totalUpstream: s.totalUpstream,
                skippedCount: s.skippedCount,
                depthCounts: s.depthCounts,
                ...(s.syncError ? { syncError: s.syncError } : {}),
              })),
            }),
          )
          return
        }

        // 5. Traces Listing (`/v1/traces` + compatible alias `/v1/scenarios`) & Baseline Duration Stats
        if ((pathname === '/v1/traces/stats' || pathname === '/v1/scenarios/stats') && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(catalog.getDurationSummary(serverTiming)))
          return
        }
        if ((pathname === '/v1/traces' || pathname === '/v1/scenarios') && method === 'GET') {
          handleTracesList(url, res)
          return
        }

        // 6. Deterministic Traffic-Mix Sampler (`/v1/traces/sample` + compatible alias `/v1/scenarios/sample`)
        if ((pathname === '/v1/traces/sample' || pathname === '/v1/scenarios/sample') && method === 'POST') {
          await handleTracesSample(req, res)
          return
        }

        // 7A. Protocol 1: OpenAI / DeepSeek Chat Completions
        if ((pathname === '/v1/chat/completions' || pathname === '/chat/completions') && method === 'POST') {
          activeCodec = openAiChatCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
          const canonical = parseOpenAiChatRequest(rawBody, config.modelId)
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        // 7B. Protocol 2: Anthropic / Claude Messages API (+ count_tokens)
        if ((pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens') && method === 'POST') {
          activeCodec = anthropicMessagesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
          const canonical = parseAnthropicRequest(rawBody, config.modelId)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ input_tokens: estimateCanonicalPromptTokens(canonical) }))
          return
        }
        if ((pathname === '/v1/messages' || pathname === '/messages') && method === 'POST') {
          activeCodec = anthropicMessagesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
          const canonical = parseAnthropicRequest(rawBody, config.modelId)
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        // 7C. Protocol 3: OpenAI Responses API
        if ((pathname === '/v1/responses' || pathname === '/responses') && method === 'POST') {
          activeCodec = openAiResponsesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
          const canonical = parseOpenAiResponsesRequest(rawBody, config.modelId, responseHistory)
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        // 7D. Protocol 4: Google Gemini Generative Language API
        if (pathname.startsWith('/v1beta/models') || (method === 'POST' && pathname.startsWith('/v1/models/'))) {
          activeCodec = geminiCodec
        }
        const geminiMatch = matchGeminiRoute(pathname, method)
        if (geminiMatch) {
          activeCodec = geminiCodec
          if (geminiMatch.kind === 'list-models') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ models: [buildGeminiModelDescriptor(config.modelId)] }))
            return
          }
          if (geminiMatch.kind === 'get-model') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(buildGeminiModelDescriptor(geminiMatch.model)))
            return
          }
          if (geminiMatch.kind === 'countTokens') {
            const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
            const canonical = parseGeminiRequest({
              rawBody,
              model: geminiMatch.model,
              stream: false,
              altParam: url.searchParams.get('alt'),
              defaultModel: config.modelId,
            })
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ totalTokens: estimateCanonicalPromptTokens(canonical) }))
            return
          }
          const rawBody = await readJsonBody<Record<string, unknown>>(req, maxRequestBytes)
          const canonical = parseGeminiRequest({
            rawBody,
            model: geminiMatch.model,
            stream: geminiMatch.kind === 'streamGenerateContent',
            altParam: url.searchParams.get('alt'),
            defaultModel: config.modelId,
          })
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        if (activeCodec) {
          activeCodec.sendError(res, {
            status: 404,
            type: 'not_found_error',
            code: 'not_found',
            message: `Not found: ${method} ${pathname}`,
          })
          return
        }
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: `Not found: ${method} ${pathname}` }))
      } catch (err) {
        const errorShape: ProtocolErrorShape =
          err instanceof PayloadTooLargeError
            ? {
                status: 413,
                type: 'invalid_request_error',
                code: 'payload_too_large',
                message: err.message,
              }
            : err instanceof ProtocolValidationError
              ? {
                  status: err.status,
                  type: err.status === 404 ? 'not_found_error' : 'invalid_request_error',
                  code: err.code,
                  message: err.message,
                }
              : err instanceof SyntaxError ||
                  (err instanceof Error && /Unknown|Invalid|No enabled/.test(err.message))
                ? {
                    status: 400,
                    type: 'invalid_request_error',
                    code: 'invalid_request',
                    message: err instanceof Error ? err.message : String(err),
                  }
                : {
                    status: 500,
                    type: 'api_error',
                    code: 'internal_error',
                    message: err instanceof Error ? err.message : String(err),
                  }

        if (err instanceof PayloadTooLargeError && !res.headersSent) {
          // `readJsonBody` paused the socket with unread bytes; force Connection: close & tear down
          // after flushing 413 so keep-alive pools never reuse a stalled socket (R6-P1-4).
          res.setHeader('connection', 'close')
          res.once('finish', () => {
            req.socket?.end()
            const sock = req.socket
            if (sock && !sock.destroyed) {
              setTimeout(() => {
                if (!sock.destroyed) sock.destroy()
              }, 50).unref()
            }
          })
        }

        if (activeCodec) {
          activeCodec.sendError(res, errorShape)
        } else if (!res.headersSent) {
          res.writeHead(errorShape.status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: errorShape.message }))
        } else if (!res.writableEnded && !res.destroyed) {
          res.destroy()
        }
      }
    })()
  })

  // INV-S4: Hardened HTTP server timeouts for long-horizon 100-200 turn SSE sessions.
  // `server.timeout = 0` guarantees SSE response streams never hit socket inactivity timeouts,
  // while `server.headersTimeout <= server.requestTimeout` (60s default) enforces Slowloris protection on Node 22.
  server.timeout = 0
  server.keepAliveTimeout = keepAliveTimeoutMs
  server.headersTimeout = requestTimeoutMs > 0 ? Math.min(60_000, requestTimeoutMs) : 60_000
  server.requestTimeout = requestTimeoutMs

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => resolve())
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port

  return {
    server,
    catalog,
    sessions: sessionStore,
    host: config.host,
    port: actualPort,
    getStats: buildHealthPayload,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
