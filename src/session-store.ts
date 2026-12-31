/**
 * O(1) Bounded Stateful Turn-Cursor Replay Engine (`@dinkerlay/mock-llm` v2).
 *
 * Implements invariants INV-1 through INV-7:
 *   - INV-1: O(1) per-session cursor keyed by `x-session-id` (or `[TRACE|...]` / fallback fingerprint)
 *   - INV-2: Auxiliary (`x-dsh-purpose: title|compaction|auxiliary`) zero-pollution bypass
 *   - INV-3: Context compaction immunity (shrinking `messages` never rewinds server-side cursor)
 *   - INV-4: Native DSH background `job_output` pause/resume state machine with bounded loop guard
 *   - INV-5: Strict tool-schema filtering, semantic aliasing, and workspace path normalization
 *   - INV-6: Automatic multi-turn session chaining when a fresh user prompt follows `stop`
 *   - INV-7: Bounded LRU + TTL session map preventing unbounded memory growth under 500+ concurrency
 */

import crypto from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import path from 'node:path'
import {
  adaptToolCallArgs,
  safeParseJsonObject,
  type CanonicalMessage,
  type CanonicalRequest,
  type CanonicalToolCall,
  type CanonicalToolDefinition,
} from './protocols/index.js'
import type { NativeTrace, SessionStoreConfig, TraceStep } from './types.js'
import { createMulberry32, type TraceCatalog } from './traces/catalog.js'

const DEFAULT_MAX_SESSIONS = 10_000
const DEFAULT_TTL_MS = 30 * 60_000
const DEFAULT_MAX_JOB_WAIT_POLLS = 8
const MAX_TOOL_ARGS_BYTES = 256 * 1024

const TRACE_TAG_RE = /\[TRACE\|([^|\]]+)\|([a-zA-Z0-9._-]+)\]/
const LEGACY_TAG_RE = /\[(?:MOCK|WORK|BENCH)\|([^|\]]+)\|([a-zA-Z0-9._-]+)(?:\|[^|\]]+)?(?:\|(\d+))?\]/

const BG_JOB_RE =
  /\[still running after [^\]]*?;?\s*moved to background job\s+([a-zA-Z0-9._:-]+)\]|moved to background job\s+([a-zA-Z0-9._:-]+)/i

const SYSTEM_INJECTED_USER_RE =
  /^(?:<system-reminder>|Current runtime context\.|Time sampled while preparing turn\b|<compacted-summary>)/i

const CONTAINER_ROOT_PREFIX_RE =
  /^\/(?:app|workspace|tmp_workspace|testbed|repo|project|home\/[a-zA-Z0-9._-]+\/(?:workspace|app|project)|root\/(?:workspace|app))(\/|$)/i

const FILE_TOOL_NAMES = new Set([
  'read',
  'write',
  'edit',
  'patch',
  'grep',
  'glob',
  'delete',
  'move',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'read_file',
  'write_file',
  'edit_file',
  'view_file',
])

const PATH_ARG_KEYS = new Set([
  'path',
  'file_path',
  'filePath',
  'target_path',
  'old_path',
  'new_path',
  'directory',
  'cwd',
])

const TOOL_SEMANTIC_ALIASES: Readonly<Record<string, readonly string[]>> = {
  str_replace_editor: ['edit', 'write'],
  str_replace_based_edit_tool: ['edit', 'write'],
  edit_file: ['edit'],
  replace_in_file: ['edit'],
  write_file: ['write'],
  create_file: ['write'],
  read_file: ['read'],
  view_file: ['read'],
  execute_command: ['bash'],
  run_command: ['bash'],
  shell: ['bash'],
  terminal: ['bash'],
  search_files: ['grep'],
  ripgrep: ['grep'],
  find_files: ['glob'],
  list_files: ['glob'],
}

export interface ParsedExplicitTag {
  readonly traceId: string
  readonly runId: string
}

export function extractExplicitTag(messages: readonly CanonicalMessage[]): ParsedExplicitTag | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const mTrace = TRACE_TAG_RE.exec(m.content)
    if (mTrace) {
      return { traceId: mTrace[1]!.trim(), runId: mTrace[2]!.trim() }
    }
    const mLegacy = LEGACY_TAG_RE.exec(m.content)
    if (mLegacy) {
      return { traceId: mLegacy[1]!.trim(), runId: mLegacy[2]!.trim() }
    }
  }
  return null
}

export function extractSessionIdHeader(headers: IncomingHttpHeaders): string | null {
  const raw = headers['x-session-id'] ?? headers['x-dsh-session-id']
  const val = Array.isArray(raw) ? raw[0] : raw
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  if (trimmed.length === 0) return null
  return trimmed.slice(0, 256)
}

export type AuxiliaryKind = 'title' | 'compaction' | 'auxiliary'

/**
 * INV-2: Detects auxiliary / compaction / session-title calls that MUST bypass and
 * NEVER advance a session's main trace replay cursor.
 */
export function detectAuxiliaryRequest(
  headers: IncomingHttpHeaders,
  canonical: CanonicalRequest,
): AuxiliaryKind | null {
  const rawPurpose = headers['x-dsh-purpose'] ?? headers['x-mock-purpose']
  const purposeStr = (Array.isArray(rawPurpose) ? rawPurpose[0] : rawPurpose)?.trim().toLowerCase() ?? ''
  if (purposeStr.length > 0) {
    if (purposeStr.includes('title')) return 'title'
    if (purposeStr.includes('compact') || purposeStr.includes('summar')) return 'compaction'
    if (
      purposeStr === 'auxiliary' ||
      purposeStr === 'aux' ||
      purposeStr === 'memory' ||
      purposeStr === 'metadata'
    ) {
      return 'auxiliary'
    }
  }

  const systemText = canonical.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n')
  if (
    /create a concise title for an ai (coding-)?assistant session|generate a (concise |short )?session title/i.test(
      systemText,
    )
  ) {
    return 'title'
  }
  const userText = canonical.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .join('\n')
  if (/^generate the session title from this json array/im.test(userText)) {
    return 'title'
  }

  // Compaction summarization fallback ONLY when no tools are declared (avoids false positives on agent coding prompts)
  if (
    canonical.tools.length === 0 &&
    /summarize the conversation so far|compact(?:ing)? (?:the )?conversation history|context compaction/i.test(
      systemText,
    )
  ) {
    return 'compaction'
  }

  return null
}

/**
 * INV-4: Extracts pending background job ID from trailing contiguous tool results.
 */
export function detectPendingBackgroundJobId(messages: readonly CanonicalMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.role !== 'tool') break
    const match = BG_JOB_RE.exec(m.content)
    if (match) {
      const id = (match[1] ?? match[2] ?? '').trim()
      if (id.length > 0) return id
    }
  }
  return null
}

function findDeclaredTool(
  canonicalName: string,
  declaredTools: readonly CanonicalToolDefinition[],
): CanonicalToolDefinition | null {
  if (declaredTools.length === 0) return null
  const exact = declaredTools.find((t) => t.name === canonicalName)
  if (exact) return exact
  const lower = canonicalName.toLowerCase()
  const ci = declaredTools.find((t) => t.name.toLowerCase() === lower)
  if (ci) return ci
  const aliases = TOOL_SEMANTIC_ALIASES[lower]
  if (aliases) {
    for (const alias of aliases) {
      const found = declaredTools.find((t) => t.name.toLowerCase() === alias)
      if (found) return found
    }
  }
  return null
}

/**
 * INV-5: Normalizes benchmark container-absolute paths (`/app/...`, `/workspace/...`, `/testbed/...`)
 * into safe workspace-relative paths compatible with `StrictUserSandboxedFileSystem`.
 */
export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return trimmed

  let next = trimmed
  const match = CONTAINER_ROOT_PREFIX_RE.exec(next)
  if (match) {
    next = next.slice(match[0].length)
    if (next.length === 0) return '.'
  } else if (next.startsWith('/tmp/')) {
    next = `.tmp/${next.slice(5)}`
  } else if (next.startsWith('/')) {
    next = next.replace(/^\/+/, '')
    if (next.length === 0) return '.'
  }

  const normalized = path.posix.normalize(next)
  // Strip any leading `../` escape segments so workspace containment holds
  const parts = normalized.split('/').filter((seg) => seg !== '' && seg !== '..')
  if (parts.length === 0) return '.'
  return parts.join('/')
}

/**
 * INV-5: Filters & adapts recorded tool calls strictly against the caller's declared `tools[]`.
 * Never emits undeclared ghost tool names.
 */
export function adaptStepToolCalls(params: {
  readonly step: TraceStep
  readonly declaredTools: readonly CanonicalToolDefinition[]
  readonly callIdPrefix: string
  readonly normalizeContainerPaths: boolean
}): CanonicalToolCall[] {
  const { step, declaredTools, callIdPrefix, normalizeContainerPaths } = params
  if (declaredTools.length === 0 || step.toolCalls.length === 0) return []

  const adapted: CanonicalToolCall[] = []
  for (let i = 0; i < step.toolCalls.length; i++) {
    const rawTc = step.toolCalls[i]!
    const targetTool = findDeclaredTool(rawTc.name, declaredTools)
    if (!targetTool) continue

    const parsedObj = safeParseJsonObject(rawTc.arguments)
    const lowerRaw = rawTc.name.toLowerCase()
    const lowerTarget = targetTool.name.toLowerCase()

    if (normalizeContainerPaths && (FILE_TOOL_NAMES.has(lowerRaw) || FILE_TOOL_NAMES.has(lowerTarget))) {
      for (const key of Object.keys(parsedObj)) {
        if (PATH_ARG_KEYS.has(key) && typeof parsedObj[key] === 'string') {
          parsedObj[key] = normalizeWorkspacePath(parsedObj[key] as string)
        }
      }
    }

    const adaptedArgsObj = adaptToolCallArgs(targetTool.name, parsedObj, declaredTools)
    let serialized = JSON.stringify(adaptedArgsObj)
    if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_ARGS_BYTES) {
      // Bound extreme recorded file payloads safely while remaining valid JSON
      const boundedObj: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(adaptedArgsObj)) {
        boundedObj[k] = typeof v === 'string' && v.length > 65_536 ? `${v.slice(0, 65_536)}\n...[truncated]` : v
      }
      serialized = JSON.stringify(boundedObj)
    }

    adapted.push({
      id: `${callIdPrefix}_${i}`,
      name: targetTool.name,
      arguments: serialized,
    })
  }
  return adapted
}

function buildJobOutputToolCall(
  jobId: string,
  callId: string,
  declaredTools: readonly CanonicalToolDefinition[],
): CanonicalToolCall | null {
  const toolDef = findDeclaredTool('job_output', declaredTools)
  if (!toolDef) return null
  const props = toolDef.properties ?? {}
  const hasProp = (k: string) => Object.prototype.hasOwnProperty.call(props, k)
  const args: Record<string, unknown> = {}
  if (hasProp('jobId') && !hasProp('job_id')) args.jobId = jobId
  else args.job_id = jobId
  args.wait = true
  if (hasProp('timeoutMs') && !hasProp('timeout_ms')) args.timeoutMs = 120_000
  else args.timeout_ms = 120_000
  return {
    id: callId,
    name: toolDef.name,
    arguments: JSON.stringify(args),
  }
}

function computeStatelessSessionKey(canonical: CanonicalRequest): string {
  const firstUser = canonical.messages.find(
    (m) => m.role === 'user' && !SYSTEM_INJECTED_USER_RE.test(m.content.trim()),
  )
  const toolSig = canonical.tools
    .map((t) => t.name)
    .sort()
    .join(',')
  const raw = `${canonical.protocol}|${(firstUser?.content ?? '').slice(0, 512)}|${toolSig}`
  return `fp:${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24)}`
}

function isFreshUserFollowUp(messages: readonly CanonicalMessage[]): boolean {
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return false
  return !SYSTEM_INJECTED_USER_RE.test(last.content.trim())
}

function pickLastTextContent(trace: NativeTrace): { reasoning: string; content: string } {
  for (let i = trace.steps.length - 1; i >= 0; i--) {
    const s = trace.steps[i]!
    if (s.content.trim().length > 0) {
      return { reasoning: s.reasoning, content: s.content }
    }
  }
  return {
    reasoning: trace.steps[trace.steps.length - 1]?.reasoning ?? '',
    content: `Completed native DSH trace "${trace.title}" (${trace.id}, ${trace.steps.length} steps).`,
  }
}

interface SessionState {
  readonly sessionKey: string
  trace: NativeTrace
  boundTagRunId: string | null
  stepCursor: number
  completed: boolean
  chainCount: number
  jobWaitPollsForStep: number
  lastActiveMs: number
}

export type ResolvedReplayTurn =
  | {
      readonly kind: 'error'
      readonly status: number
      readonly code: string
      readonly message: string
    }
  | {
      readonly kind: 'turn'
      readonly sessionKey: string
      readonly trace: NativeTrace
      readonly stepIndex: number
      readonly isJobWaitPoll: boolean
      readonly reasoning: string
      readonly content: string
      readonly toolCalls: readonly CanonicalToolCall[]
      readonly promptTokensHint?: number
    }

export class SessionCursorStore {
  private readonly maxSessions: number
  private readonly ttlMs: number
  private readonly maxJobWaitPolls: number
  private readonly normalizeContainerPaths: boolean
  private readonly rng: () => number
  private readonly sessions = new Map<string, SessionState>()

  private sessionsCreated = 0
  private sessionsEvicted = 0
  private sessionChainsTotal = 0
  private jobWaitPollsEmitted = 0
  private undeclaredToolsFiltered = 0

  constructor(
    private readonly catalog: TraceCatalog,
    config: SessionStoreConfig = {},
  ) {
    this.maxSessions = Math.max(16, Math.floor(config.maxSessions ?? DEFAULT_MAX_SESSIONS))
    this.ttlMs = Math.max(1_000, Math.floor(config.ttlMs ?? DEFAULT_TTL_MS))
    this.maxJobWaitPolls = Math.max(1, Math.floor(config.maxJobWaitPolls ?? DEFAULT_MAX_JOB_WAIT_POLLS))
    this.normalizeContainerPaths = config.normalizeContainerPaths !== false
    this.rng = createMulberry32(config.seed ?? 20261231)
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  getStats(): {
    activeSessions: number
    maxSessions: number
    ttlMs: number
    sessionsCreated: number
    sessionsEvicted: number
    sessionChainsTotal: number
    jobWaitPollsEmitted: number
    undeclaredToolsFiltered: number
  } {
    this.pruneExpired(Date.now(), 64)
    return {
      activeSessions: this.sessions.size,
      maxSessions: this.maxSessions,
      ttlMs: this.ttlMs,
      sessionsCreated: this.sessionsCreated,
      sessionsEvicted: this.sessionsEvicted,
      sessionChainsTotal: this.sessionChainsTotal,
      jobWaitPollsEmitted: this.jobWaitPollsEmitted,
      undeclaredToolsFiltered: this.undeclaredToolsFiltered,
    }
  }

  private pruneExpired(nowMs: number, budget: number): void {
    let checked = 0
    for (const [key, st] of this.sessions) {
      if (checked >= budget) break
      checked++
      if (nowMs - st.lastActiveMs > this.ttlMs) {
        this.sessions.delete(key)
        this.sessionsEvicted++
      } else {
        // Because LRU maintains ascending lastActiveMs order, first non-expired stops scan
        break
      }
    }
  }

  private getSession(key: string, nowMs: number): SessionState | undefined {
    const existing = this.sessions.get(key)
    if (!existing) return undefined
    if (nowMs - existing.lastActiveMs > this.ttlMs) {
      this.sessions.delete(key)
      this.sessionsEvicted++
      return undefined
    }
    // Bump LRU recency in O(1)
    this.sessions.delete(key)
    existing.lastActiveMs = nowMs
    this.sessions.set(key, existing)
    return existing
  }

  private putSession(state: SessionState, nowMs: number): void {
    if (this.sessions.has(state.sessionKey)) {
      this.sessions.delete(state.sessionKey)
    } else if (this.sessions.size >= this.maxSessions) {
      this.pruneExpired(nowMs, 64)
      while (this.sessions.size >= this.maxSessions) {
        const oldestKey = this.sessions.keys().next().value
        if (oldestKey === undefined) break
        this.sessions.delete(oldestKey)
        this.sessionsEvicted++
      }
    }
    state.lastActiveMs = nowMs
    this.sessions.set(state.sessionKey, state)
  }

  /**
   * Synchronously resolves and advances the replay state machine for one LLM call.
   */
  resolveTurn(headers: IncomingHttpHeaders, canonical: CanonicalRequest): ResolvedReplayTurn {
    const nowMs = Date.now()
    const explicitTag = extractExplicitTag(canonical.messages)
    const headerSessionId = extractSessionIdHeader(headers)

    // Stateless one-shot pure-chat request (no x-session-id, no [TRACE|...], no tools, no assistant/tool history)
    const hasConversationLoop = canonical.messages.some((m) => m.role === 'assistant' || m.role === 'tool')
    if (!headerSessionId && !explicitTag && canonical.tools.length === 0 && !hasConversationLoop) {
      const seed = crypto
        .createHash('sha256')
        .update(canonical.messages.map((m) => m.content).join('|'))
        .digest()
        .readUInt32BE(0)
      const trace = this.catalog.drawWeightedTrace(createMulberry32(seed))
      const finalText = pickLastTextContent(trace)
      return {
        kind: 'turn',
        sessionKey: 'stateless',
        trace,
        stepIndex: trace.steps.length - 1,
        isJobWaitPoll: false,
        reasoning: finalText.reasoning,
        content: finalText.content,
        toolCalls: [],
      }
    }

    const sessionKey = headerSessionId
      ? `sid:${headerSessionId}`
      : explicitTag
        ? `tag:${explicitTag.runId}`
        : computeStatelessSessionKey(canonical)

    let state = this.getSession(sessionKey, nowMs)

    // Case 1: New session creation
    if (!state) {
      let trace: NativeTrace
      if (explicitTag) {
        const matched = this.catalog.getTrace(explicitTag.traceId)
        if (!matched) {
          return {
            kind: 'error',
            status: 404,
            code: 'trace_not_found',
            message: `Unknown or disabled native DSH trace "${explicitTag.traceId}". Inspect loaded traces at GET /v1/traces.`,
          }
        }
        trace = matched
      } else {
        trace = this.catalog.drawWeightedTrace(this.rng, {
          requireTools: canonical.tools.length > 0,
        })
      }
      // If a stateless or post-restart request already carries prior assistant/tool turns,
      // align the initial cursor cleanly instead of replaying step 0.
      let initialCursor = 0
      if (hasConversationLoop) {
        const priorAsst = canonical.messages.filter((m) => m.role === 'assistant').length
        const priorTools = canonical.messages.filter((m) => m.role === 'tool').length
        initialCursor = Math.min(Math.max(priorAsst, priorTools > 0 ? 1 : 0), Math.max(0, trace.steps.length - 1))
      }
      state = {
        sessionKey,
        trace,
        boundTagRunId: explicitTag?.runId ?? null,
        stepCursor: initialCursor,
        completed: false,
        chainCount: 0,
        jobWaitPollsForStep: 0,
        lastActiveMs: nowMs,
      }
      this.sessionsCreated++
      this.putSession(state, nowMs)
    } else {
      // Case 2: Existing session — check explicit tag switch (multi-turn driver sending Turn N+1 tag)
      if (
        explicitTag &&
        (explicitTag.traceId !== state.trace.id || explicitTag.runId !== state.boundTagRunId)
      ) {
        const nextTrace = this.catalog.getTrace(explicitTag.traceId)
        if (!nextTrace) {
          return {
            kind: 'error',
            status: 404,
            code: 'trace_not_found',
            message: `Unknown or disabled native DSH trace "${explicitTag.traceId}". Inspect loaded traces at GET /v1/traces.`,
          }
        }
        state.trace = nextTrace
        state.boundTagRunId = explicitTag.runId
        state.stepCursor = 0
        state.completed = false
        state.jobWaitPollsForStep = 0
        state.chainCount++
        this.sessionChainsTotal++
      } else if (state.completed && isFreshUserFollowUp(canonical.messages)) {
        // Case 3 (INV-6): Natural multi-turn user follow-up after previous trace finished
        const nextTrace = this.catalog.drawWeightedTrace(this.rng, {
          excludeTraceId: state.trace.id,
          requireTools: canonical.tools.length > 0,
        })
        state.trace = nextTrace
        state.boundTagRunId = explicitTag?.runId ?? null
        state.stepCursor = 0
        state.completed = false
        state.jobWaitPollsForStep = 0
        state.chainCount++
        this.sessionChainsTotal++
      } else if (!headerSessionId && !explicitTag && !hasConversationLoop && state.completed) {
        // Stateless fingerprint caller starting a brand-new conversation with identical prompt
        state.stepCursor = 0
        state.completed = false
        state.jobWaitPollsForStep = 0
      }
      // Note (INV-3): When `state.completed === false` and no new explicit tag arrived,
      // even if `canonical.messages` shrank due to DSH context compaction, we NEVER rewind `state.stepCursor`!
    }

    // Case 4 (INV-4): Check for DSH native background job move in trailing tool outputs
    const pendingJobId = detectPendingBackgroundJobId(canonical.messages)
    if (pendingJobId && !state.completed) {
      if (state.jobWaitPollsForStep < this.maxJobWaitPolls) {
        const pollIdx = state.jobWaitPollsForStep
        const callId = `call_job_${crypto.createHash('sha1').update(`${sessionKey}|${state.chainCount}|${state.stepCursor}|${pollIdx}`).digest('hex').slice(0, 12)}`
        const jobToolCall = buildJobOutputToolCall(pendingJobId, callId, canonical.tools)
        if (jobToolCall) {
          state.jobWaitPollsForStep++
          this.jobWaitPollsEmitted++
          return {
            kind: 'turn',
            sessionKey,
            trace: state.trace,
            stepIndex: state.stepCursor,
            isJobWaitPoll: true,
            reasoning: `Command moved to background job ${pendingJobId}; awaiting completion via job_output (poll ${state.jobWaitPollsForStep}/${this.maxJobWaitPolls}).`,
            content: '',
            toolCalls: [jobToolCall],
          }
        }
      }
      // Max poll ceiling reached or caller doesn't declare `job_output` -> reset & continue forward
      state.jobWaitPollsForStep = 0
    } else {
      state.jobWaitPollsForStep = 0
    }

    // Case 5 (INV-1 + INV-5): Advance cursor through recorded steps, filtering undeclared tools cleanly
    const totalSteps = state.trace.steps.length
    const hashPrefix = crypto
      .createHash('sha1')
      .update(`${sessionKey}|c${state.chainCount}|${state.trace.id}`)
      .digest('hex')
      .slice(0, 10)

    while (state.stepCursor < totalSteps) {
      const idx = state.stepCursor
      const step = state.trace.steps[idx]!
      state.stepCursor = idx + 1

      const rawCount = step.toolCalls.length
      const adaptedCalls = adaptStepToolCalls({
        step,
        declaredTools: canonical.tools,
        callIdPrefix: `call_${hashPrefix}_s${idx}`,
        normalizeContainerPaths: this.normalizeContainerPaths,
      })
      if (rawCount > adaptedCalls.length) {
        this.undeclaredToolsFiltered += rawCount - adaptedCalls.length
      }

      if (adaptedCalls.length > 0) {
        // Emit this step's valid declared tool calls
        return {
          kind: 'turn',
          sessionKey,
          trace: state.trace,
          stepIndex: idx,
          isJobWaitPoll: false,
          reasoning: step.reasoning,
          content: step.content,
          toolCalls: adaptedCalls,
          promptTokensHint: step.usage?.promptTokens,
        }
      }

      // If step originally intended tool calls ONLY (no surviving tools), skip ahead unless we're on the final step
      const isLastStep = idx === totalSteps - 1
      if (rawCount > 0 && !isLastStep) {
        continue
      }

      // Pure text / stop step (or final step of trace)
      const content =
        step.content.trim().length > 0 ? step.content : pickLastTextContent(state.trace).content
      state.completed = true
      return {
        kind: 'turn',
        sessionKey,
        trace: state.trace,
        stepIndex: idx,
        isJobWaitPoll: false,
        reasoning: step.reasoning,
        content,
        toolCalls: [],
        promptTokensHint: step.usage?.promptTokens,
      }
    }

    // Cursor already at or past trace end -> emit clean final stop
    state.completed = true
    const finalText = pickLastTextContent(state.trace)
    return {
      kind: 'turn',
      sessionKey,
      trace: state.trace,
      stepIndex: Math.max(0, totalSteps - 1),
      isJobWaitPoll: false,
      reasoning: finalText.reasoning,
      content: finalText.content,
      toolCalls: [],
    }
  }
}
