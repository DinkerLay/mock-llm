/**
 * High-Concurrency OpenAI/DeepSeek-Compatible Mock LLM Server (`@dinkerlay/mock-llm`).
 *
 * Features:
 *   - Monotonic-clock token pacing (`tokPerSec`, default 200 tok/s) + TTFT jitter
 *   - Native DeepSeek `reasoning_content` + `content` + chunked `tool_calls` + exact `usage`
 *   - Single unified multi-turn scenario engine across 8 selectable coding & non-coding categories
 *   - Record & Replay `.jsonl` cassette proxy mode (zero-cost offline replay of real LLM traces)
 *   - Seeded deterministic fault injection (429 / 503 / mid-stream drop)
 *   - Discovery & telemetry endpoints (`/health`, `/metrics`, `/v1/models`, `/v1/datasets`, `/v1/scenarios`, `/v1/scenarios/sample`)
 */

import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import {
  ALL_CATEGORIES,
  ALL_PROFILES,
  type CategoryId,
  type DatasetId,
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
  extractMessageText,
  fetchUpstreamForRecord,
} from './cassette.js'

interface ChatMessage {
  role: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }>
  tool_call_id?: string
}

interface OpenAiToolDefinition {
  type?: string
  function?: {
    name?: string
    parameters?: {
      properties?: Record<string, unknown>
    }
  }
}

interface ChatCompletionRequest {
  model?: string
  messages?: ChatMessage[]
  tools?: OpenAiToolDefinition[]
  stream?: boolean
  max_tokens?: number
  max_completion_tokens?: number
  stream_options?: { include_usage?: boolean }
}

/**
 * Adapts canonical Claude Code / DSH tool arguments (`file_path`, `old_string`,
 * `new_string`, `command`, `path`) to match the exact JSON Schema properties
 * declared by the calling agent in `body.tools`, when provided.
 */
export function adaptToolCallArgs(
  toolName: string,
  rawArgs: Readonly<Record<string, unknown>>,
  requestTools?: readonly OpenAiToolDefinition[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawArgs }
  if (!Array.isArray(requestTools) || requestTools.length === 0) return out

  const match = requestTools.find((t) => t?.function?.name === toolName)
  const props = match?.function?.parameters?.properties
  if (!props || typeof props !== 'object') return out

  const hasProp = (k: string) => Object.prototype.hasOwnProperty.call(props, k)

  if (toolName === 'write' || toolName === 'read' || toolName === 'edit') {
    if ('file_path' in out && hasProp('path') && !hasProp('file_path')) {
      out.path = out.file_path
      delete out.file_path
    } else if ('path' in out && hasProp('file_path') && !hasProp('path')) {
      out.file_path = out.path
      delete out.path
    }
  }

  if (toolName === 'edit') {
    if ('old_string' in out && !hasProp('old_string')) {
      if (hasProp('oldString')) {
        out.oldString = out.old_string
        delete out.old_string
      } else if (hasProp('oldText')) {
        out.oldText = out.old_string
        delete out.old_string
      }
    }
    if ('new_string' in out && !hasProp('new_string')) {
      if (hasProp('newString')) {
        out.newString = out.new_string
        delete out.new_string
      } else if (hasProp('newText')) {
        out.newText = out.new_string
        delete out.new_string
      }
    }
  }

  if (toolName === 'grep') {
    if ('path' in out && hasProp('file_path') && !hasProp('path')) {
      out.file_path = out.path
      delete out.path
    }
  }

  if (toolName === 'bash') {
    if ('command' in out && hasProp('cmd') && !hasProp('command')) {
      out.cmd = out.command
      delete out.command
    }
  }

  return out
}

const CHARS_PER_TOKEN = 4
const TOKENS_PER_CHUNK = 4 // ~16 chars per SSE frame -> 20ms interval @ 200 tok/s
const UNPACED_CHUNK_CHARS = 8_192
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

function findLatestUserTag(messages: readonly ChatMessage[]): { tag: ParsedTag; userMsgIndex: number; promptText: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const txt = extractMessageText(m.content)
    const parsed = matchPromptTag(txt)
    if (parsed) return { tag: parsed, userMsgIndex: i, promptText: txt }
  }
  return null
}

function isAuxiliaryTitlePrompt(_body: ChatCompletionRequest, messages: readonly ChatMessage[]): boolean {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => extractMessageText(m.content))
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
    .map((m) => extractMessageText(m.content))
    .join('\n')
  return /^generate the session title from this json array/im.test(userText)
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN))
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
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
        resolve((raw ? JSON.parse(raw) : {}) as T)
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', (err) => {
      if (!exceeded) reject(err)
    })
  })
}

function writeSse(res: ServerResponse, payload: unknown): boolean {
  if (res.writableEnded || res.destroyed) return false
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
  return true
}

function splitIntoChunks(text: string, chunkChars = CHARS_PER_TOKEN * TOKENS_PER_CHUNK): string[] {
  if (!text) return []
  const out: string[] = []
  for (let i = 0; i < text.length; i += chunkChars) {
    out.push(text.slice(i, i + chunkChars))
  }
  return out
}

class MonotonicTokenPacer {
  private readonly startMs = performance.now()
  private emittedTokens = 0

  constructor(private readonly tokPerSec: number) {}

  get tokensEmitted(): number {
    return this.emittedTokens
  }

  get elapsedSec(): number {
    return Math.max(0.001, (performance.now() - this.startMs) / 1000)
  }

  async pace(chunkText: string): Promise<void> {
    const tok = Math.max(0.25, chunkText.length / CHARS_PER_TOKEN)
    this.emittedTokens += tok
    if (this.tokPerSec <= 0) return
    const targetElapsedMs = (this.emittedTokens / this.tokPerSec) * 1000
    const remainingMs = targetElapsedMs - (performance.now() - this.startMs)
    if (remainingMs >= 2) {
      await sleep(remainingMs)
    }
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
  const catalog = new ScenarioCatalog(config.selection)
  const cassetteStore = config.cassette ? new CassetteStore(config.cassette.cassettePath) : null
  const faultRng = createMulberry32(config.faults?.seed ?? 1337)
  const rate429 = Math.max(0, Math.min(1, config.faults?.rate429 ?? 0))
  const rate503 = Math.max(0, Math.min(1, config.faults?.rate503 ?? 0))
  const rateMidstreamAbort = Math.max(0, Math.min(1, config.faults?.rateMidstreamAbort ?? 0))

  let requestsTotal = 0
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
      version: '0.1.0',
      model: config.modelId,
      profile: catalog.profile,
      loadedScenariosTotal: catalog.scenarios.length,
      scenariosByCategory,
      scenariosByDataset,
      effectiveCategoryWeights: catalog.effectiveWeights,
      configuredTtftMs: config.ttftMs,
      configuredTokPerSec: config.tokPerSec,
      actualAvgTokPerSec: avgTokPerSec,
      pacedStreamsCompleted,
      requestsTotal,
      activeStreams,
      peakActiveStreams,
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
            '# HELP mock_llm_requests_total Total chat completion requests handled',
            '# TYPE mock_llm_requests_total counter',
            `mock_llm_requests_total ${h.requestsTotal}`,
            '# HELP mock_llm_active_streams Currently active SSE streams',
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

        // 3. OpenAI Models Discovery
        if ((pathname === '/v1/models' || pathname === '/models') && method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: config.modelId,
                  object: 'model',
                  created: 1767000000,
                  owned_by: 'dinkerlay-mock-llm',
                },
              ],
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

        // 7. OpenAI / DeepSeek Chat Completions Endpoint
        if ((pathname === '/v1/chat/completions' || pathname === '/chat/completions') && method === 'POST') {
          requestsTotal++
          const body = await readJsonBody<ChatCompletionRequest>(req)
          const messages = Array.isArray(body.messages) ? body.messages : []
          const model = body.model || config.modelId
          const stream = body.stream === true
          const completionId = `chatcmpl-mock-${crypto.randomBytes(8).toString('hex')}`
          const created = Math.floor(Date.now() / 1000)

          const promptChars = messages.reduce((sum, m) => sum + extractMessageText(m.content).length, 0)
          const promptTokens = Math.max(32, Math.round(promptChars / CHARS_PER_TOKEN))

          // 7a. Fast-path auxiliary session auto-titling (requires explicit titling prompt signature)
          if (isAuxiliaryTitlePrompt(body, messages)) {
            const stats = await sendCompletion({
              res,
              stream,
              completionId,
              created,
              model,
              reasoning: '',
              content: 'Mock LLM Benchmark Session',
              promptTokens,
              ttftMs: 15,
              tokPerSec: 1000,
              abortMidstream: false,
            })
            recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, false)
            return
          }

          // 7b. Deterministic Fault Injection (429 / 503)
          if (rate429 > 0 || rate503 > 0) {
            const r = faultRng()
            if (r < rate429) {
              injected429Count++
              res.writeHead(429, {
                'content-type': 'application/json; charset=utf-8',
                'retry-after': '1',
              })
              res.end(
                JSON.stringify({
                  error: {
                    message: 'Injected rate limit fault by mock-llm',
                    type: 'rate_limit_error',
                    code: 'rate_limit_exceeded',
                  },
                }),
              )
              return
            }
            if (r < rate429 + rate503) {
              injected503Count++
              res.writeHead(503, {
                'content-type': 'application/json; charset=utf-8',
                'retry-after': '1',
              })
              res.end(
                JSON.stringify({
                  error: {
                    message: 'Injected transient upstream 503 fault by mock-llm',
                    type: 'server_error',
                    code: 'server_overloaded',
                  },
                }),
              )
              return
            }
          }

          const shouldAbortMidstream = stream && rateMidstreamAbort > 0 && faultRng() < rateMidstreamAbort

          // 7c. Record & Replay Cassette Lookup
          const fingerprint = cassetteStore ? computeRequestFingerprint(model, messages) : ''
          if (cassetteStore) {
            const cached = cassetteStore.lookup(fingerprint)
            if (cached) {
              activeStreams++
              peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
              try {
                const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
                const stats = await sendCompletion({
                  res,
                  stream,
                  completionId,
                  created,
                  model,
                  reasoning: cached.response.reasoning_content ?? '',
                  content: cached.response.content ?? '',
                  toolCalls: cached.response.tool_calls,
                  paceArgs: true,
                  promptTokens: cached.response.usage?.prompt_tokens ?? promptTokens,
                  ttftMs: ttft,
                  tokPerSec: config.tokPerSec,
                  abortMidstream: shouldAbortMidstream,
                })
                if (stats.aborted) injectedMidstreamAbortCount++
                if (cached.response.tool_calls?.length) toolCallsEmitted += cached.response.tool_calls.length
                recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, stream)
              } finally {
                activeStreams = Math.max(0, activeStreams - 1)
              }
              return
            }
          }

          const foundTag = findLatestUserTag(messages)

          // 7d. Record mode upstream proxy (when cassette enabled + recordUpstreamUrl configured + not a built-in tag)
          if (cassetteStore && config.cassette?.recordUpstreamUrl && !foundTag) {
            activeStreams++
            peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
            try {
              const upstream = await fetchUpstreamForRecord({
                upstreamBaseUrl: config.cassette.recordUpstreamUrl,
                apiKey: config.cassette.recordApiKey,
                requestBody: body as unknown as Record<string, unknown>,
              })
              const lastUser = [...messages].reverse().find((m) => m.role === 'user')
              await cassetteStore.append({
                schemaVersion: 1,
                recordedAt: new Date().toISOString(),
                fingerprint,
                model,
                messageCount: messages.length,
                lastUserPreview: extractMessageText(lastUser?.content).slice(0, 140),
                response: upstream,
              })
              const stats = await sendCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: upstream.reasoning_content ?? '',
                content: upstream.content ?? '',
                toolCalls: upstream.tool_calls,
                paceArgs: true,
                promptTokens: upstream.usage?.prompt_tokens ?? promptTokens,
                ttftMs: 0,
                tokPerSec: config.tokPerSec,
                abortMidstream: false,
              })
              if (upstream.tool_calls?.length) toolCallsEmitted += upstream.tool_calls.length
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, stream)
            } finally {
              activeStreams = Math.max(0, activeStreams - 1)
            }
            return
          }

          // 7e. Freeform human interactive prompt (Web UI chat without scenario tag)
          if (!foundTag) {
            const lastUser = [...messages].reverse().find((m) => m.role === 'user')
            const userPrompt = extractMessageText(lastUser?.content).trim().slice(0, 240)
            activeStreams++
            peakActiveStreams = Math.max(peakActiveStreams, activeStreams)
            try {
              const ttft = Math.round(config.ttftMs * (0.75 + Math.random() * 0.5))
              const stats = await sendCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: `Analyzing interactive prompt ("${userPrompt || 'hello'}") and streaming a concise summary at ${config.tokPerSec} tok/s.`,
                content:
                  `Hello from **@dinkerlay/mock-llm** (model \`${config.modelId}\`, streaming at **${config.tokPerSec} tok/s**).\n\n` +
                  `- **Profile**: \`${catalog.profile}\` (**${catalog.scenarios.length}** enabled multi-turn scenarios across **${ALL_CATEGORIES.filter((c) => (catalog.byCategory.get(c)?.length ?? 0) > 0).length}** categories)\n` +
                  `- **Prompt Received**: ${userPrompt || '(empty)'}\n` +
                  `- **Inspect Datasets**: \`GET /v1/datasets\` | **Sample Plans**: \`POST /v1/scenarios/sample\``,
                promptTokens,
                ttftMs: ttft,
                tokPerSec: config.tokPerSec,
                abortMidstream: shouldAbortMidstream,
              })
              if (stats.aborted) injectedMidstreamAbortCount++
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, stream)
            } finally {
              activeStreams = Math.max(0, activeStreams - 1)
            }
            return
          }

          // 7f. Unified Multi-Turn Benchmark Scenario Replay
          const { tag, userMsgIndex, promptText } = foundTag
          const scenario = catalog.getScenario(tag.scenarioId)
          if (!scenario) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                error: {
                  message: `Unknown or disabled scenario "${tag.scenarioId}". Inspect enabled scenarios at GET /v1/scenarios.`,
                  type: 'invalid_request_error',
                  code: 'scenario_not_found',
                },
              }),
            )
            return
          }
          if (tag.turnIdx >= scenario.turns.length) {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                error: {
                  message: `Turn index ${tag.turnIdx} out of range for scenario "${scenario.id}" (turns=${scenario.turns.length}).`,
                  type: 'invalid_request_error',
                  code: 'turn_out_of_range',
                },
              }),
            )
            return
          }

          const turn = scenario.turns[tag.turnIdx]!
          const steps = turn.buildSteps(tag.runId, tag.userTag)
          uniqueScenariosSeen.add(scenario.id)
          uniqueDatasetsSeen.add(scenario.datasetId)
          uniqueCategoriesSeen.add(scenario.category)

          const toolMessages = messages.slice(userMsgIndex + 1).filter((m) => m.role === 'tool')
          const stepIdx = toolMessages.length
          const prevToolSnippet =
            toolMessages.length > 0
              ? extractMessageText(toolMessages[toolMessages.length - 1]?.content)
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
              const adaptedArgs = adaptToolCallArgs(step.toolName, step.args, body.tools)
              const argsJson = JSON.stringify(adaptedArgs)
              const groundedReasoning = prevToolSnippet
                ? `Observed prior tool output: "${prevToolSnippet}". ${step.reasoning}`
                : step.reasoning
              toolCallsEmitted++
              const stats = await sendCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: groundedReasoning,
                content: step.assistantLead,
                toolCalls: [{ id: callId, type: 'function', function: { name: step.toolName, arguments: argsJson } }],
                paceArgs: step.paceArgs !== false,
                promptTokens,
                ttftMs: ttft,
                tokPerSec: config.tokPerSec,
                abortMidstream: shouldAbortMidstream,
              })
              if (stats.aborted) injectedMidstreamAbortCount++
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, stream)
            } else {
              const allToolText = toolMessages.map((m) => extractMessageText(m.content)).join('\n')
              const verification = turn.verifyToolOutputs(tag.runId, allToolText, promptText)
              if (verification.passed) verifiedPassCount++
              else verifiedFailCount++

              const finalResp = turn.buildFinalResponse(tag.runId, verification)
              const stats = await sendCompletion({
                res,
                stream,
                completionId,
                created,
                model,
                reasoning: finalResp.reasoning,
                content: finalResp.content,
                promptTokens,
                ttftMs: ttft,
                tokPerSec: config.tokPerSec,
                abortMidstream: shouldAbortMidstream,
              })
              if (stats.aborted) injectedMidstreamAbortCount++
              recordStreamCompletion(promptTokens, stats.completionTokens, stats.pacedTokens, stats.streamSec, stream)
            }
          } finally {
            activeStreams = Math.max(0, activeStreams - 1)
          }
          return
        }

        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: `Not found: ${method} ${pathname}` }))
      } catch (err) {
        const status =
          err instanceof PayloadTooLargeError
            ? 413
            : err instanceof SyntaxError || (err instanceof Error && /Unknown|Invalid|No enabled scenarios/.test(err.message))
              ? 400
              : 500
        if (!res.headersSent) {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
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

async function sendCompletion(p: {
  res: ServerResponse
  stream: boolean
  completionId: string
  created: number
  model: string
  reasoning: string
  content: string
  toolCalls?: ReadonlyArray<{
    readonly id: string
    readonly type: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
  }>
  paceArgs?: boolean
  promptTokens: number
  ttftMs: number
  tokPerSec: number
  abortMidstream: boolean
}): Promise<{ completionTokens: number; pacedTokens: number; streamSec: number; aborted: boolean }> {
  const hasTools = Array.isArray(p.toolCalls) && p.toolCalls.length > 0
  const finishReason = hasTools ? 'tool_calls' : 'stop'
  const paceArgs = p.paceArgs !== false

  const toolArgsLen = hasTools
    ? p.toolCalls!.reduce((acc, tc) => acc + tc.function.arguments.length + tc.function.name.length, 0)
    : 0
  const estTotal =
    (p.reasoning ? estimateTokens(p.reasoning) : 0) +
    (p.content ? estimateTokens(p.content) : 0) +
    (toolArgsLen > 0 ? Math.ceil(toolArgsLen / CHARS_PER_TOKEN) + 8 : 0)
  const completionTokens = Math.max(1, estTotal)

  if (p.ttftMs > 0) await sleep(p.ttftMs)

  if (!p.stream) {
    p.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    p.res.end(
      JSON.stringify({
        id: p.completionId,
        object: 'chat.completion',
        created: p.created,
        model: p.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              ...(p.reasoning ? { reasoning_content: p.reasoning } : {}),
              content: p.content || (hasTools ? null : ''),
              ...(hasTools ? { tool_calls: p.toolCalls } : {}),
            },
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: p.promptTokens,
          completion_tokens: completionTokens,
          total_tokens: p.promptTokens + completionTokens,
        },
      }),
    )
    return { completionTokens, pacedTokens: 0, streamSec: 0, aborted: false }
  }

  p.res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })

  const pacer = new MonotonicTokenPacer(p.tokPerSec)
  let sentRole = false
  let framesEmitted = 0

  const maybeAbort = (): boolean => {
    if (p.abortMidstream && framesEmitted >= 2) {
      p.res.destroy(new Error('Injected mid-stream abort by mock-llm'))
      return true
    }
    return false
  }

  // 1. Stream reasoning_content
  for (const chunk of splitIntoChunks(p.reasoning)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { reasoning_content: chunk } : { role: 'assistant', reasoning_content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    framesEmitted++
    const aborted = maybeAbort()
    if (!ok || aborted) {
      const em = Math.max(1, Math.round(pacer.tokensEmitted))
      return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec, aborted }
    }
    await pacer.pace(chunk)
  }

  // 2. Stream assistant text content
  for (const chunk of splitIntoChunks(p.content)) {
    const ok = writeSse(p.res, {
      id: p.completionId,
      object: 'chat.completion.chunk',
      created: p.created,
      model: p.model,
      choices: [
        {
          index: 0,
          delta: sentRole ? { content: chunk } : { role: 'assistant', content: chunk },
          finish_reason: null,
        },
      ],
    })
    sentRole = true
    framesEmitted++
    const aborted = maybeAbort()
    if (!ok || aborted) {
      const em = Math.max(1, Math.round(pacer.tokensEmitted))
      return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec, aborted }
    }
    await pacer.pace(chunk)
  }

  // 3. Stream chunked tool_calls
  if (hasTools) {
    for (let tcIdx = 0; tcIdx < p.toolCalls!.length; tcIdx++) {
      const tc = p.toolCalls![tcIdx]!
      const argChunks = paceArgs
        ? splitIntoChunks(tc.function.arguments)
        : splitIntoChunks(tc.function.arguments, UNPACED_CHUNK_CHARS)
      const firstArg = argChunks[0] ?? ''
      const okFirst = writeSse(p.res, {
        id: p.completionId,
        object: 'chat.completion.chunk',
        created: p.created,
        model: p.model,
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
                  function: { name: tc.function.name, arguments: firstArg },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      })
      sentRole = true
      framesEmitted++
      const abortedFirst = maybeAbort()
      if (!okFirst || abortedFirst) {
        const em = Math.max(1, Math.round(pacer.tokensEmitted))
        return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec, aborted: abortedFirst }
      }
      if (paceArgs) await pacer.pace(tc.function.name + firstArg)

      for (let i = 1; i < argChunks.length; i++) {
        const chunk = argChunks[i]!
        const ok = writeSse(p.res, {
          id: p.completionId,
          object: 'chat.completion.chunk',
          created: p.created,
          model: p.model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: tcIdx, function: { arguments: chunk } }] },
              finish_reason: null,
            },
          ],
        })
        framesEmitted++
        const aborted = maybeAbort()
        if (!ok || aborted) {
          const em = Math.max(1, Math.round(pacer.tokensEmitted))
          return { completionTokens: em, pacedTokens: em, streamSec: pacer.elapsedSec, aborted }
        }
        if (paceArgs) await pacer.pace(chunk)
      }
    }
  }

  const pacedTokens = Math.max(1, Math.round(pacer.tokensEmitted))
  const finalCompletionTokens = paceArgs
    ? Math.max(pacedTokens, completionTokens)
    : Math.max(pacedTokens, pacedTokens + Math.ceil(toolArgsLen / CHARS_PER_TOKEN))

  writeSse(p.res, {
    id: p.completionId,
    object: 'chat.completion.chunk',
    created: p.created,
    model: p.model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: {
      prompt_tokens: p.promptTokens,
      completion_tokens: finalCompletionTokens,
      total_tokens: p.promptTokens + finalCompletionTokens,
    },
  })
  if (!p.res.writableEnded) {
    p.res.write('data: [DONE]\n\n')
    p.res.end()
  }
  return { completionTokens: finalCompletionTokens, pacedTokens, streamSec: pacer.elapsedSec, aborted: false }
}
