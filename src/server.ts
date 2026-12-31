/**
 * High-Concurrency Multi-Protocol Mock LLM Server (`@dinkerlay/mock-llm`).
 *
 * Supported LLM Wire Protocols (all sharing ONE canonical scenario/pacing/fault/cassette engine):
 *   1. OpenAI / DeepSeek Chat Completions: `POST /v1/chat/completions`, `/chat/completions`, `GET /v1/models`
 *   2. Anthropic / Claude Messages API:    `POST /v1/messages`, `/messages`, `POST /v1/messages/count_tokens`
 *   3. OpenAI Responses API:               `POST /v1/responses`, `/responses` (stateless + `previous_response_id`)
 *   4. Google Gemini Generative Language:  `POST /v1beta/models/:model:generateContent`,
 *                                          `POST /v1beta/models/:model:streamGenerateContent` (`?alt=sse` & JSON array),
 *                                          `POST /v1beta/models/:model:countTokens`, `GET /v1beta/models`
 *
 * Features:
 *   - Monotonic-clock token pacing (`tokPerSec`, default 200 tok/s) + TTFT jitter across all 4 protocols
 *   - Native thinking/reasoning + text + tool-calling streaming & non-streaming + exact usage
 *   - Single unified multi-turn scenario engine across 8 selectable coding & non-coding categories
 *   - Record & Replay `.jsonl` cassette store (cross-protocol replay; OpenAI upstream record)
 *   - Seeded deterministic fault injection (429 / 503 / mid-stream drop) in each protocol's native error schema
 *   - Discovery & telemetry endpoints (`/health`, `/metrics`, `/v1/models`, `/v1beta/models`, `/v1/datasets`, `/v1/scenarios`, `/v1/scenarios/sample`)
 */

import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import {
  ALL_CATEGORIES,
  ALL_PROFILES,
  type MockLlmServerConfig,
} from './types.js'
import {
  parseCategoryList,
  parseDatasetList,
  ScenarioCatalog,
} from './datasets/registry.js'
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
} from './protocols/index.js'

export { adaptToolCallArgs, resolveToolCallName }

const MAX_REQUEST_BYTES = 8 * 1024 * 1024 // 8 MiB ceiling (supports 100k+ token long-context prompts safely)

const MOCK_TAG_RE = /\[MOCK\|([^|\]]+)\|([a-zA-Z0-9_-]+)\|([^|\]]+)\|(\d+)\]/
const WORK_TAG_RE = /\[WORK\|([^|\]]+)\|([a-zA-Z0-9_-]+)\|([^|\]]+)\|(\d+)\]/
const BENCH_TAG_RE = /\[BENCH\|([^|\]]+)\|([a-zA-Z0-9_-]+)\|([^|\]]+)\]/

type ParsedTag = {
  readonly scenarioId: string
  readonly runId: string
  readonly userTag: string
  readonly turnIdx: number
}

function matchPromptTag(text: string): ParsedTag | null {
  const mMock = MOCK_TAG_RE.exec(text) ?? WORK_TAG_RE.exec(text)
  if (mMock) {
    return {
      scenarioId: mMock[1]!,
      runId: mMock[2]!,
      userTag: mMock[3]!,
      turnIdx: Math.max(0, Number(mMock[4]) || 0),
    }
  }
  const mBench = BENCH_TAG_RE.exec(text)
  if (mBench) {
    return {
      scenarioId: mBench[1]!,
      runId: mBench[2]!,
      userTag: mBench[3]!,
      turnIdx: 0,
    }
  }
  return null
}

function findLatestUserTag(
  messages: readonly CanonicalMessage[],
): { tag: ParsedTag; userMsgIndex: number; promptText: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const parsed = matchPromptTag(m.content)
    if (parsed) return { tag: parsed, userMsgIndex: i, promptText: m.content }
  }
  return null
}

function isAuxiliaryTitlePrompt(messages: readonly CanonicalMessage[]): boolean {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n')
  if (
    /create a concise title for an ai (coding-)?assistant session|generate a (concise |short )?session title/i.test(
      systemText,
    )
  ) {
    return true
  }
  const userText = messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .join('\n')
  return /^generate the session title from this json array/im.test(userText)
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeded ${limitBytes} bytes limit`)
  }
}

function readJsonBody<T>(req: IncomingMessage, maxBytes = MAX_REQUEST_BYTES): Promise<T> {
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
          reject(new ProtocolValidationError('Request JSON body must be a JSON object', { code: 'invalid_json_object' }))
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
  readonly catalog: ScenarioCatalog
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

  const catalog = new ScenarioCatalog(config.selection)
  const cassetteStore = config.cassette ? new CassetteStore(config.cassette.cassettePath) : null
  const responseHistory = new ResponseHistoryStore()
  const faultRng = createMulberry32(config.faults?.seed ?? 1337)
  const rate429 = Math.max(0, Math.min(1, config.faults?.rate429 ?? 0))
  const rate503 = Math.max(0, Math.min(1, config.faults?.rate503 ?? 0))
  const rateMidstreamAbort = Math.max(0, Math.min(1, config.faults?.rateMidstreamAbort ?? 0))

  let requestsTotal = 0
  const requestsByProtocol: Record<ProtocolId, number> = {
    'openai-chat': 0,
    'anthropic-messages': 0,
    'openai-responses': 0,
    gemini: 0,
  }
  let activeStreams = 0
  let peakActiveStreams = 0
  let toolCallsEmitted = 0
  let verifiedPassCount = 0
  let verifiedFailCount = 0
  let injected429Count = 0
  let injected503Count = 0
  let injectedMidstreamAbortCount = 0
  let totalPromptTokens = 0
  let totalCompletionTokens = 0
  let totalPacedTokens = 0
  let totalStreamSec = 0
  let pacedStreamsCompleted = 0
  const uniqueScenariosSeen = new Set<string>()
  const uniqueDatasetsSeen = new Set<string>()
  const uniqueCategoriesSeen = new Set<string>()

  const recordStreamCompletion = (
    promptTokens: number,
    completionTokens: number,
    pacedTokens: number,
    streamSec: number,
    paced: boolean,
  ) => {
    totalPromptTokens += promptTokens
    totalCompletionTokens += completionTokens
    if (paced && pacedTokens >= 10) {
      totalPacedTokens += pacedTokens
      totalStreamSec += streamSec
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

    // 1. Fast-path auxiliary session auto-titling
    if (isAuxiliaryTitlePrompt(canonical.messages)) {
      const plan: CanonicalCompletionPlan = {
        id: completionId,
        created,
        model: canonical.model,
        stream: canonical.stream,
        reasoning: '',
        content: 'Mock LLM Benchmark Session',
        paceArgs: true,
        promptTokens,
        ttftMs: 15,
        tokPerSec: 1000,
        abortMidstream: false,
        meta: canonical.meta,
      }
      const stats = await codec.sendCompletion(res, plan)
      commitResponseChainIfApplicable(canonical, completionId, plan, stats)
      recordStreamCompletion(plan.promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, false)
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
            stats.completionTokens,
            stats.pacedTokens,
            stats.streamSec,
            canonical.stream && !stats.aborted && !stats.clientDisconnected,
          )
        } finally {
          activeStreams = Math.max(0, activeStreams - 1)
        }
        return
      }
    }

    const foundTag = findLatestUserTag(canonical.messages)

    // 4. Record mode upstream proxy (OpenAI Chat Completions upstream capture -> replays on all 4 protocols)
    if (cassetteStore && config.cassette?.recordUpstreamUrl && !foundTag) {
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
          stats.completionTokens,
          stats.pacedTokens,
          stats.streamSec,
          canonical.stream && !stats.aborted && !stats.clientDisconnected,
        )
      } finally {
        activeStreams = Math.max(0, activeStreams - 1)
      }
      return
    }

    // 5. Freeform human interactive prompt (without benchmark scenario tag)
    if (!foundTag) {
      const lastUser = [...canonical.messages].reverse().find((m) => m.role === 'user')
      const userPrompt = (lastUser?.content ?? '').trim().slice(0, 240)
      const baseFreeformReasoning = `Analyzing interactive prompt ("${userPrompt || 'hello'}") over ${canonical.protocol} and streaming a concise summary at ${config.tokPerSec} tok/s.`
      const finalFreeformReasoning = synthesizeReasoning({
        baseReasoning: baseFreeformReasoning,
        policy: reasoningPolicy,
        contextHint: userPrompt || 'interactive prompt',
        seedKey: `${canonical.protocol}|freeform|${userPrompt}`,
      })
      activeStreams++
      peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
      try {
        const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
        const plan: CanonicalCompletionPlan = {
          id: completionId,
          created,
          model: canonical.model,
          stream: canonical.stream,
          reasoning: finalFreeformReasoning,
          content:
            `Hello from **@dinkerlay/mock-llm** (model \`${config.modelId}\`, protocol \`${canonical.protocol}\`, streaming at **${config.tokPerSec} tok/s**, reasoning \`${reasoningPolicy.effortLabel}\`).\n\n` +
            `- **Profile**: \`${catalog.profile}\` (**${catalog.scenarios.length}** enabled multi-turn scenarios across **${ALL_CATEGORIES.filter((c) => (catalog.byCategory.get(c)?.length ?? 0) > 0).length}** categories)\n` +
            `- **Prompt Received**: ${userPrompt || '(empty)'}\n` +
            `- **Inspect Datasets**: \`GET /v1/datasets\` | **Sample Plans**: \`POST /v1/scenarios/sample\``,
          paceArgs: true,
          promptTokens,
          ttftMs: ttft,
          tokPerSec: config.tokPerSec,
          abortMidstream: shouldAbortMidstream,
          meta: canonical.meta,
        }
        const stats = await codec.sendCompletion(res, plan)
        if (stats.aborted) injectedMidstreamAbortCount++
        commitResponseChainIfApplicable(canonical, completionId, plan, stats)
        recordStreamCompletion(
          plan.promptTokens,
          stats.completionTokens,
          stats.pacedTokens,
          stats.streamSec,
          canonical.stream && !stats.aborted && !stats.clientDisconnected,
        )
      } finally {
        activeStreams = Math.max(0, activeStreams - 1)
      }
      return
    }

    // 6. Unified Multi-Turn Benchmark Scenario Replay
    const { tag, userMsgIndex, promptText } = foundTag
    const scenario = catalog.getScenario(tag.scenarioId)
    if (!scenario) {
      codec.sendError(res, {
        status: 404,
        type: 'not_found_error',
        code: 'scenario_not_found',
        message: `Unknown or disabled scenario "${tag.scenarioId}". Inspect enabled scenarios at GET /v1/scenarios.`,
      })
      return
    }
    if (tag.turnIdx >= scenario.turns.length) {
      codec.sendError(res, {
        status: 400,
        type: 'invalid_request_error',
        code: 'turn_out_of_range',
        message: `Turn index ${tag.turnIdx} out of range for scenario "${scenario.id}" (turns=${scenario.turns.length}).`,
      })
      return
    }

    const turn = scenario.turns[tag.turnIdx]!
    const steps = turn.buildSteps(tag.runId, tag.userTag)
    uniqueScenariosSeen.add(scenario.id)
    uniqueDatasetsSeen.add(scenario.datasetId)
    uniqueCategoriesSeen.add(scenario.category)

    const toolMessages = canonical.messages.slice(userMsgIndex + 1).filter((m) => m.role === 'tool')
    const stepIdx = toolMessages.length
    const prevToolSnippet =
      toolMessages.length > 0
        ? (toolMessages[toolMessages.length - 1]?.content ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160)
        : ''

    activeStreams++
    peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
    try {
      const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
      if (stepIdx < steps.length) {
        const step = steps[stepIdx]!
        const callId = `call_${tag.runId}_t${tag.turnIdx}_${stepIdx}`
        const resolvedToolName = resolveToolCallName(step.toolName, canonical.tools)
        const adaptedArgs = adaptToolCallArgs(step.toolName, step.args, canonical.tools)
        const argsJson = JSON.stringify(adaptedArgs)
        const groundedReasoning = prevToolSnippet
          ? `Observed prior tool output: "${prevToolSnippet}". ${step.reasoning}`
          : step.reasoning
        const finalStepReasoning = synthesizeReasoning({
          baseReasoning: groundedReasoning,
          policy: reasoningPolicy,
          contextHint: `${scenario.id} step ${stepIdx + 1}/${steps.length} (${resolvedToolName})`,
          seedKey: `${scenario.id}|${tag.runId}|t${tag.turnIdx}|s${stepIdx}`,
        })
        toolCallsEmitted++
        const plan: CanonicalCompletionPlan = {
          id: completionId,
          created,
          model: canonical.model,
          stream: canonical.stream,
          reasoning: finalStepReasoning,
          content: step.assistantLead,
          toolCalls: [{ id: callId, name: resolvedToolName, arguments: argsJson }],
          paceArgs: step.paceArgs !== false,
          promptTokens,
          ttftMs: ttft,
          tokPerSec: config.tokPerSec,
          abortMidstream: shouldAbortMidstream,
          meta: canonical.meta,
        }
        const stats = await codec.sendCompletion(res, plan)
        if (stats.aborted) injectedMidstreamAbortCount++
        commitResponseChainIfApplicable(canonical, completionId, plan, stats)
        recordStreamCompletion(
          plan.promptTokens,
          stats.completionTokens,
          stats.pacedTokens,
          stats.streamSec,
          canonical.stream && !stats.aborted && !stats.clientDisconnected,
        )
      } else {
        const allToolText = toolMessages.map((m) => m.content).join('\n')
        const verification = turn.verifyToolOutputs(tag.runId, allToolText, promptText)
        if (verification.passed) verifiedPassCount++
        else verifiedFailCount++

        const finalResp = turn.buildFinalResponse(tag.runId, verification)
        const finalSummaryReasoning = synthesizeReasoning({
          baseReasoning: finalResp.reasoning,
          policy: reasoningPolicy,
          contextHint: `${scenario.id} final verification (${verification.passed ? 'PASS' : 'FAIL'})`,
          seedKey: `${scenario.id}|${tag.runId}|t${tag.turnIdx}|final`,
        })
        const plan: CanonicalCompletionPlan = {
          id: completionId,
          created,
          model: canonical.model,
          stream: canonical.stream,
          reasoning: finalSummaryReasoning,
          content: finalResp.content,
          paceArgs: true,
          promptTokens,
          ttftMs: ttft,
          tokPerSec: config.tokPerSec,
          abortMidstream: shouldAbortMidstream,
          meta: canonical.meta,
        }
        const stats = await codec.sendCompletion(res, plan)
        if (stats.aborted) injectedMidstreamAbortCount++
        commitResponseChainIfApplicable(canonical, completionId, plan, stats)
        recordStreamCompletion(
          plan.promptTokens,
          stats.completionTokens,
          stats.pacedTokens,
          stats.streamSec,
          canonical.stream && !stats.aborted && !stats.clientDisconnected,
        )
      }
    } finally {
      activeStreams = Math.max(0, activeStreams - 1)
    }
  }

  const buildHealthPayload = () => {
    const avgTokPerSec =
      totalStreamSec > 0 ? Math.round((totalPacedTokens / totalStreamSec) * 10) / 10 : config.tokPerSec
    const scenariosByCategory: Record<string, number> = {}
    for (const c of ALL_CATEGORIES) {
      scenariosByCategory[c] = catalog.byCategory.get(c)?.length ?? 0
    }
    const scenariosByDataset: Record<string, number> = {}
    for (const st of catalog.datasetStatuses) {
      if (st.loadedScenarios > 0) scenariosByDataset[st.metadata.id] = st.loadedScenarios
    }
    return {
      ok: true,
      service: 'mock-llm',
      version: '0.2.0',
      model: config.modelId,
      supportedProtocols: [...ALL_PROTOCOLS],
      profile: catalog.profile,
      loadedScenariosTotal: catalog.scenarios.length,
      scenariosByCategory,
      scenariosByDataset,
      effectiveCategoryWeights: catalog.effectiveWeights,
      configuredTtftMs: config.ttftMs,
      configuredTokPerSec: config.tokPerSec,
      configuredReasoning: {
        mode: defaultReasoningPolicy.mode,
        effort: defaultReasoningPolicy.effortLabel,
        minTokens: defaultReasoningPolicy.minTokens,
        maxTokens: defaultReasoningPolicy.maxTokens,
      },
      actualAvgTokPerSec: avgTokPerSec,
      pacedStreamsCompleted,
      requestsTotal,
      requestsByProtocol: { ...requestsByProtocol },
      activeStreams,
      peakActiveStreams,
      responsesChainCacheSize: responseHistory.size,
      totalPromptTokens,
      totalCompletionTokens,
      totalPacedTokens,
      toolCallsEmitted,
      verifiedPassCount,
      verifiedFailCount,
      injectedFaults: {
        http429: injected429Count,
        http503: injected503Count,
        midstreamAbort: injectedMidstreamAbortCount,
      },
      uniqueScenariosExecuted: uniqueScenariosSeen.size,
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
            '# HELP mock_llm_actual_tok_per_sec Observed per-stream completion speed',
            '# TYPE mock_llm_actual_tok_per_sec gauge',
            `mock_llm_actual_tok_per_sec ${h.actualAvgTokPerSec}`,
            '# HELP mock_llm_verified_total Tool-verified turn outcomes',
            '# TYPE mock_llm_verified_total counter',
            `mock_llm_verified_total{status="pass"} ${h.verifiedPassCount}`,
            `mock_llm_verified_total{status="fail"} ${h.verifiedFailCount}`,
            '# HELP mock_llm_scenarios_loaded Total enabled scenarios loaded',
            '# TYPE mock_llm_scenarios_loaded gauge',
            `mock_llm_scenarios_loaded ${h.loadedScenariosTotal}`,
          ]
          res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' })
          res.end(`${lines.join('\n')}\n`)
          return
        }

        // 3. OpenAI & Anthropic Compatible Models Discovery (`GET /v1/models`, `GET /models`, `GET /v1/models/:model`)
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

        // 4. Selectable Public Datasets Discovery
        if (pathname === '/v1/datasets' && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              profile: catalog.profile,
              availableProfiles: ALL_PROFILES,
              availableCategories: ALL_CATEGORIES,
              supportedProtocols: [...ALL_PROTOCOLS],
              effectiveCategoryWeights: catalog.effectiveWeights,
              totalLoadedScenarios: catalog.scenarios.length,
              datasets: catalog.datasetStatuses.map((s) => ({
                ...s.metadata,
                available: s.available,
                enabled: s.enabled,
                loadedScenarios: s.loadedScenarios,
                totalUpstream: s.totalUpstream,
                skippedCount: s.skippedCount,
                c5Falsified: s.c5Falsified,
                ...(s.syncError ? { syncError: s.syncError } : {}),
              })),
            }),
          )
          return
        }

        // 5. Scenarios Listing
        if (pathname === '/v1/scenarios' && method === 'GET') {
          const dsParam = url.searchParams.get('dataset')
          const catParam = url.searchParams.get('category')
          const domainParam = url.searchParams.get('domain')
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
          if (domainParam !== null && domainParam !== 'coding' && domainParam !== 'non-coding') {
            throw new Error(`Invalid query parameter "domain": "${domainParam}" (expected "coding" or "non-coding")`)
          }

          const datasetIds = dsParam ? parseDatasetList(dsParam) : undefined
          const categories = catParam ? parseCategoryList(catParam) : undefined
          const domain =
            domainParam === 'coding' || domainParam === 'non-coding' ? domainParam : undefined

          const result = catalog.listDescriptors({ datasetIds, categories, domain, offset, limit })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(result))
          return
        }

        // 6. Deterministic Multi-Turn Scenario Sampler for External Load Drivers
        if (pathname === '/v1/scenarios/sample' && method === 'POST') {
          const body = await readJsonBody<{
            count?: unknown
            seed?: unknown
            mode?: unknown
            categories?: string[] | string
            datasets?: string[] | string
            userTag?: string
          }>(req)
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
            userTag: typeof body.userTag === 'string' && body.userTag.length > 0 ? body.userTag : 'bench',
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ count: plans.length, items: plans }))
          return
        }

        // 7A. Protocol 1: OpenAI / DeepSeek Chat Completions
        if ((pathname === '/v1/chat/completions' || pathname === '/chat/completions') && method === 'POST') {
          activeCodec = openAiChatCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req)
          const canonical = parseOpenAiChatRequest(rawBody, config.modelId)
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        // 7B. Protocol 2: Anthropic / Claude Messages API (+ count_tokens)
        if ((pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens') && method === 'POST') {
          activeCodec = anthropicMessagesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req)
          const canonical = parseAnthropicRequest(rawBody, config.modelId)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ input_tokens: estimateCanonicalPromptTokens(canonical) }))
          return
        }
        if ((pathname === '/v1/messages' || pathname === '/messages') && method === 'POST') {
          activeCodec = anthropicMessagesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req)
          const canonical = parseAnthropicRequest(rawBody, config.modelId)
          await handleCanonicalInference(req, res, canonical, getCodec(canonical.protocol))
          return
        }

        // 7C. Protocol 3: OpenAI Responses API
        if ((pathname === '/v1/responses' || pathname === '/responses') && method === 'POST') {
          activeCodec = openAiResponsesCodec
          const rawBody = await readJsonBody<Record<string, unknown>>(req)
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
            const rawBody = await readJsonBody<Record<string, unknown>>(req)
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
          const rawBody = await readJsonBody<Record<string, unknown>>(req)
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
                  (err instanceof Error && /Unknown|Invalid|No enabled scenarios/.test(err.message))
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

        if (activeCodec) {
          activeCodec.sendError(res, errorShape)
        } else if (!res.headersSent) {
          res.writeHead(errorShape.status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: errorShape.message }))
        } else if (!res.writableEnded) {
          res.end()
        }
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => resolve())
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port

  return {
    server,
    catalog,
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
