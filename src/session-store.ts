/**
 * O(1) Bounded Stateful Turn-Cursor Replay Engine (`@dinkerlay/mock-llm` v2).
 *
 * Implements invariants INV-1 through INV-7 with full upstream DSH wire compatibility:
 *   - INV-1: O(1) per-session cursor keyed by `x-session-id` (or `[TRACE|...]` / fallback fingerprint)
 *   - INV-2: Auxiliary (`x-dsh-purpose` non-main purposes + DSH compaction/title-update directives) zero-pollution bypass
 *   - INV-3: Context compaction immunity (shrinking `messages` never rewinds server-side cursor)
 *   - INV-4: Native DSH background `job_output` state machine (`moved to background job`,
 *            `started background job`, multi-poll `[status: running]` with `pendingJobId`,
 *            trailing `<system-reminder>` skip, and bounded max-poll guard)
 *   - INV-5: Strict tool-schema filtering, `str_replace_editor` command dispatch, Toolathon
 *            namespaced aliases, `bash.workdir` & Windows/null-byte path hygiene, hard 256 KiB byte cap
 *   - INV-6: Multi-turn session chaining immune to stale Turn-1 tags, trailing `<system-reminder>`,
 *            compaction checkpoints, and idle background-job settlement notices
 *   - INV-7: Bounded LRU + TTL session map with fail-loud numeric validation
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
import type { NativeTrace, SessionStoreConfig, ToolErrorPolicy, TraceStep, TraceToolCall } from './types.js'
import { createMulberry32, type TraceCatalog } from './traces/catalog.js'
import {
  appendSseIntegrityAnchor,
  buildRollingGcStep,
  buildStatefulProjectTurnTrace,
  deriveSessionTag,
  isolateExecutableStepToolCalls,
  STATEFUL_PROJECT_TRACE_PREFIX,
} from './traces/executable-engine.js'

const DEFAULT_MAX_SESSIONS = 10_000
const DEFAULT_TTL_MS = 30 * 60_000
const DEFAULT_MAX_JOB_WAIT_POLLS = 8
const DEFAULT_TOOL_ERROR_POLICY: ToolErrorPolicy = 'aware'
const DEFAULT_MAX_TOOL_INFRA_RETRIES = 1
export const MAX_TOOL_ARGS_BYTES = 256 * 1024
export const MOCK_LLM_TOOL_INFRA_FAILURE_MARKER = '[MOCK_LLM_TOOL_INFRA_FAILURE]'
export const ALL_TOOL_ERROR_POLICIES: readonly ToolErrorPolicy[] = ['aware', 'blind'] as const

const TRACE_TAG_RE = /\[TRACE\|([^|\]]+)\|([a-zA-Z0-9._-]+)\]/
const LEGACY_TAG_RE = /\[(?:MOCK|WORK|BENCH)\|([^|\]]+)\|([a-zA-Z0-9._-]+)(?:\|[^|\]]+)?(?:\|(\d+))?\]/
const STRESS_TAG_RE = /\[STRESS\|(stateful-project|task-per-turn)\|([a-zA-Z0-9._-]+)\]/i

// INV-4 & R2-P1-1: Strictly anchored to real `@deepseek-ai/dsh-tool-bash` & `@deepseek-ai/dsh-tool-jobs` output formats
const BG_JOB_START_RE =
  /\[still running after [^\]]*?;\s*moved to background job\s+([a-zA-Z0-9._:-]+)\]|^started background job\s+([a-zA-Z0-9._:-]+)(?:\s|$)/im
const JOB_RUNNING_STATUS_RE = /\[status:\s*(?:running|stopping)(?:\s*,[^\]]*)?\]/i
const JOB_TERMINAL_STATUS_RE = /\[status:\s*(?:completed|failed|killed|exited|cancelled|error)(?:\s*,[^\]]*)?\]/i

// INV-S6: Unambiguous sandbox infrastructure failure signatures emitted by `dsh-sandbox-proxy`,
// `@deepseek-ai/dsh-sandbox`, `remote-sandbox-plugin`, `sandbox-runner`, or `bwrap` — intentionally
// excludes normal user command non-zero exits (e.g. pytest/gcc/grep exit 1/2) so TDD traces never false-positive.
const SANDBOX_INFRA_ERROR_RE =
  /(?:dsh-sandbox-proxy:(?!\s*refusing execution outside user workspace)\s*[^\r\n]+|no sandbox backend is usable on this host[^\r\n]*|No online(?: heavy)? sandbox nodes available[^\r\n]*|dsh-remote-sandbox:\s*no sandbox endpoints[^\r\n]*|Sandbox execution queue(?:d timeout| full)[^\r\n]*|Sandbox runner queue full[^\r\n]*|(?:^|\n|Runner failure:\s*)bwrap:[^\r\n]+|(?:dsh-sandbox:\s*)?sandbox killed(?::\s*exceeded per-command memory limit|\s*\(exit 137)[^\r\n]*|(?:dsh-sandbox:\s*)?sandbox terminated by (?:SIGKILL|SIGXCPU)[^\r\n]*|bwrap sandbox setup failure\s*\(exit 126\)|dsh-sandbox:\s*Terminated by cluster administrator)/i

// INV-2: Purposes that represent main agent turns (any OTHER non-empty `x-dsh-purpose` is auxiliary!)
const MAIN_CONVERSATION_PURPOSES = new Set([
  'agent',
  'main',
  'primary',
  'chat',
  'conversation',
  'subagent',
  'default',
])

// P0-2, P1-6, R2-P1-2, INV-S5, R7-P2-2, R8-P2-1 & R9-P2-1: Upstream DSH 0.3/0.4+ system-injected `role: "user"` messages that must NOT be
// mistaken for human follow-up prompts or break trailing tool-result inspection.
const SYSTEM_INJECTED_USER_RE =
  /^(?:<system-reminder>|<environment-context>|<workspace-context>|<turn-context>|<tool-reminder>|\[system\]|\[model changed:\s+assistant turns above this point\b|Current runtime context\.|Time sampled while preparing turn\b|This is an automatically generated checkpoint\b|The conversation was compacted\b|Session resumed\b|<compacted-summary>|You are repeating the exact same tool call\b|Repeated tool call detected:|The working directory (?:changed from\b|[^\r\n]+\bis unavailable\.)|The user changed the approval policy from\b|background job\s+(?:[a-zA-Z0-9._:-]+(?:\s+\([^\r\n]+\)\s+finished\b|[^\r\n]*\r?\n(?:\[notice truncated\]\r?\n)?Done;\s*job_output\.)|ended;\s*use job_list\b))/i

const CONTAINER_ROOT_PREFIX_RE =
  /^\/(?:app|workspace|tmp_workspace|testbed|repo|project|mnt\/[^/]+|home\/[a-zA-Z0-9._-]+\/(?:workspace|app|project)|root\/(?:workspace|app))(\/|$)/i

const PATH_NORMALIZED_TOOLS = new Set([
  'bash',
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
  'terminal-run_command',
  'filesystem-read_file',
  'filesystem-read_text_file',
  'filesystem-write_file',
  'filesystem-edit_file',
  'filesystem-search_files',
  'filesystem-directory_tree',
  'filesystem-list_directory',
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
  'workdir',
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
  // Toolathon / MCP namespaced tools (`memmate-tools`) mapped to standard DSH tools (P1-7)
  'terminal-run_command': ['bash'],
  'local-python-execute': ['bash'],
  'filesystem-read_file': ['read'],
  'filesystem-read_text_file': ['read'],
  'filesystem-write_file': ['write'],
  'filesystem-edit_file': ['edit'],
  'filesystem-search_files': ['grep'],
  'filesystem-directory_tree': ['glob'],
  'filesystem-list_directory': ['glob'],
  'filesystem-list_allowed_directories': ['glob'],
  'fetch-fetch_txt': ['web_fetch'],
  'fetch-fetch_html': ['web_fetch'],
  'fetch-fetch_markdown': ['web_fetch'],
}

export interface ParsedExplicitTag {
  readonly traceId: string
  readonly runId: string
}

export function isSystemInjectedUserMessage(content: string): boolean {
  const trimmed = content.trim()
  if (trimmed.length === 0) return false
  return SYSTEM_INJECTED_USER_RE.test(trimmed) || trimmed.startsWith('<compacted-summary>')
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
 * INV-2: Detects auxiliary / compaction / session-title / timeline-report / auto-review calls
 * that MUST bypass and NEVER advance a session's main trace replay cursor.
 */
export function detectAuxiliaryRequest(
  headers: IncomingHttpHeaders,
  canonical: CanonicalRequest,
): AuxiliaryKind | null {
  const rawPurpose = headers['x-dsh-purpose'] ?? headers['x-mock-purpose']
  const purposeStr = (Array.isArray(rawPurpose) ? rawPurpose[0] : rawPurpose)?.trim().toLowerCase() ?? ''
  if (purposeStr.length > 0 && !MAIN_CONVERSATION_PURPOSES.has(purposeStr)) {
    if (purposeStr.includes('title')) return 'title'
    if (purposeStr.includes('compact') || purposeStr.includes('summar')) return 'compaction'
    return 'auxiliary'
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
  const lastHumanUserMsg = [...canonical.messages]
    .reverse()
    .find((m) => m.role === 'user' && !isSystemInjectedUserMessage(m.content))
  if (
    lastHumanUserMsg &&
    /^(?:generate|update) the session title from this json (?:array|object)/im.test(lastHumanUserMsg.content)
  ) {
    return 'title'
  }

  // Real `@deepseek-ai/dsh-compaction-basic` places this directive in the latest user message even with tools[] non-empty
  if (
    lastHumanUserMsg &&
    /^You are performing a CONTEXT CHECKPOINT COMPACTION\b/m.test(lastHumanUserMsg.content)
  ) {
    return 'compaction'
  }

  // Generic compaction summarization fallback ONLY when no tools are declared (avoids false positives on coding prompts)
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
 * INV-4 & P0-2 & P0-4: Inspects trailing contiguous `tool` messages (skipping trailing DSH
 * `<system-reminder>` / time-context injected `user` messages) for active background jobs.
 */
export function detectPendingBackgroundJob(
  messages: readonly CanonicalMessage[],
  activePendingJobId: string | null,
): { readonly jobId: string | null; readonly sawTerminalStatus: boolean } {
  let sawAnyTool = false
  let sawRunningStatus = false
  let sawTerminalStatus = false

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    // P0-2: Skip trailing system-injected user messages appended by dsh-time-context / dsh-latest-reminder
    if (!sawAnyTool && m.role === 'user' && isSystemInjectedUserMessage(m.content)) {
      continue
    }
    if (m.role !== 'tool') break
    sawAnyTool = true

    const isTerminal = JOB_TERMINAL_STATUS_RE.test(m.content)
    if (isTerminal) {
      sawTerminalStatus = true
      continue
    }

    const startMatch = BG_JOB_START_RE.exec(m.content)
    if (startMatch) {
      const id = (startMatch[1] ?? startMatch[2] ?? '').trim()
      if (id.length > 0) return { jobId: id, sawTerminalStatus: false }
    }

    if (JOB_RUNNING_STATUS_RE.test(m.content)) {
      sawRunningStatus = true
    }
  }

  if (activePendingJobId && sawRunningStatus && !sawTerminalStatus) {
    return { jobId: activePendingJobId, sawTerminalStatus: false }
  }
  return { jobId: null, sawTerminalStatus }
}

/**
 * Backwards-compatible wrapper exporting just the detected job ID.
 */
export function detectPendingBackgroundJobId(
  messages: readonly CanonicalMessage[],
  activePendingJobId: string | null = null,
): string | null {
  return detectPendingBackgroundJob(messages, activePendingJobId).jobId
}

export function validateToolErrorPolicy(raw: string): ToolErrorPolicy {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'aware' || normalized === 'blind') return normalized
  throw new Error(
    `Invalid toolErrorPolicy "${raw}": expected one of ${ALL_TOOL_ERROR_POLICIES.join(', ')}`,
  )
}

/**
 * INV-S6: Inspects trailing contiguous `tool` messages (skipping trailing DSH `<system-reminder>` /
 * time-context injected `user` messages) for unambiguous sandbox infrastructure failures
 * (429 queue full, queue timeout, proxy unavailable, bwrap setup error, cgroup OOM kill).
 *
 * Intentionally ignores normal non-zero command exits (e.g. pytest/gcc/grep exit 1) so authentic
 * multi-step TDD / edit-and-retry traces continue normally.
 */
export function detectToolInfraError(messages: readonly CanonicalMessage[]): string | null {
  let sawAnyTool = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (!sawAnyTool && m.role === 'user' && isSystemInjectedUserMessage(m.content)) {
      continue
    }
    if (m.role !== 'tool') break
    sawAnyTool = true
    const match = SANDBOX_INFRA_ERROR_RE.exec(m.content)
    if (match) {
      return match[0].replace(/[\r\n]+/g, ' ').trim().slice(0, 180)
    }
  }
  return null
}

function findDeclaredToolByExactOrCi(
  name: string,
  declaredTools: readonly CanonicalToolDefinition[],
): CanonicalToolDefinition | null {
  const exact = declaredTools.find((t) => t.name === name)
  if (exact) return exact
  const lower = name.toLowerCase()
  return declaredTools.find((t) => t.name.toLowerCase() === lower) ?? null
}

function findDeclaredTool(
  canonicalName: string,
  declaredTools: readonly CanonicalToolDefinition[],
): CanonicalToolDefinition | null {
  if (declaredTools.length === 0) return null
  const direct = findDeclaredToolByExactOrCi(canonicalName, declaredTools)
  if (direct) return direct
  const aliases = TOOL_SEMANTIC_ALIASES[canonicalName.toLowerCase()]
  if (aliases) {
    for (const alias of aliases) {
      const found = findDeclaredToolByExactOrCi(alias, declaredTools)
      if (found) return found
    }
  }
  return null
}

/**
 * INV-5 & P1-3: Normalizes container-absolute paths (`/app/`, `/workspace/`, `/tmp_workspace/`,
 * `/mnt/<vol>/`, `/tmp`), Windows backslashes/drive letters, and strips null bytes & traversal `..`.
 */
export function normalizeWorkspacePath(rawPath: string): string {
  const noNull = rawPath.replace(/\0/g, '').trim()
  if (noNull.length === 0) return ''

  // Normalize Windows backslashes & drive prefixes (`C:\Users\...` -> `Users/...`)
  let next = noNull.replace(/\\/g, '/').replace(/^[a-zA-Z]:\/?/, '')

  const match = CONTAINER_ROOT_PREFIX_RE.exec(next)
  if (match) {
    next = next.slice(match[0].length)
    if (next.length === 0) return '.'
  } else if (next === '/tmp') {
    return '.tmp'
  } else if (next.startsWith('/tmp/')) {
    next = `.tmp/${next.slice(5)}`
  } else if (next.startsWith('/')) {
    next = next.replace(/^\/+/, '')
    if (next.length === 0) return '.'
  }

  const normalized = path.posix.normalize(next)
  const parts = normalized.split('/').filter((seg) => seg !== '' && seg !== '.' && seg !== '..')
  if (parts.length === 0) return '.'
  return parts.join('/')
}

function shrinkJsonValue(value: unknown, maxStrChars: number, maxArrayLen: number, depth = 0): unknown {
  if (typeof value === 'string') {
    // Strip dense control-character floods (e.g. \u0000) which 6x-amplify JSON UTF-8 size
    const cleaned = value.length > maxStrChars ? `${value.slice(0, maxStrChars)}...[truncated]` : value
    return cleaned.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  }
  if (Array.isArray(value)) {
    if (depth >= 8) return '[truncated]'
    const slice = value.slice(0, maxArrayLen)
    return slice.map((item) => shrinkJsonValue(item, maxStrChars, maxArrayLen, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 8) return { _truncated: true }
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>)
    for (const [k, v] of entries.slice(0, 200)) {
      const safeKey = k.length > 128 ? k.slice(0, 128) : k
      out[safeKey] = shrinkJsonValue(v, maxStrChars, maxArrayLen, depth + 1)
    }
    return out
  }
  return value
}

/**
 * P1-2: Guarantees serialized JSON object strictly satisfies `Buffer.byteLength <= maxBytes`
 * for multi-key, deeply nested, and JSON-escape-amplified payloads.
 */
export function boundJsonObjectToMaxBytes(
  obj: Record<string, unknown>,
  maxBytes = MAX_TOOL_ARGS_BYTES,
): string {
  let serialized = JSON.stringify(obj)
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized

  const budgets: Array<[number, number]> = [
    [32_768, 256],
    [8_192, 128],
    [2_048, 64],
    [512, 32],
    [128, 16],
    [32, 8],
  ]
  for (const [strLim, arrLim] of budgets) {
    const shrunk = shrinkJsonValue(obj, strLim, arrLim) as Record<string, unknown>
    serialized = JSON.stringify(shrunk)
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized
  }

  // Final hard key-dropping fallback for objects with hundreds of keys
  const fallback: Record<string, unknown> = { _truncated: true }
  for (const [k, v] of Object.entries(obj)) {
    const safeKey = k.replace(/[\u0000-\u001f]/g, '').slice(0, 64)
    const candidate = { ...fallback, [safeKey]: shrinkJsonValue(v, 32, 4) }
    const nextSer = JSON.stringify(candidate)
    if (Buffer.byteLength(nextSer, 'utf8') > maxBytes) break
    fallback[safeKey] = candidate[safeKey]
  }
  return JSON.stringify(fallback)
}

function buildSafePythonHeredocCommand(code: string): string {
  let delim = '__DSH_PY__'
  let idx = 0
  while (code.includes(delim)) {
    idx++
    delim = `__DSH_PY_${idx}__`
  }
  const body = code.endsWith('\n') ? code : `${code}\n`
  return `python3 - <<'${delim}'\n${body}${delim}`
}

/**
 * Resolves semantic tool target AND transforms special tool arguments (`str_replace_editor`
 * command dispatch, `local-python-execute` -> `bash`, `filesystem-directory_tree` -> `glob`).
 *
 * R2-P1-3: Checks target tool eligibility BEFORE calling `JSON.parse` on `rawTc.arguments`.
 */
function resolveAndTransformToolCall(
  rawTc: TraceToolCall,
  declaredTools: readonly CanonicalToolDefinition[],
): { targetTool: CanonicalToolDefinition; args: Record<string, unknown> } | null {
  if (declaredTools.length === 0) return null
  const lowerRaw = rawTc.name.toLowerCase()

  // Fast path: direct match declared by caller (only parse after match is confirmed)
  const directTool = findDeclaredToolByExactOrCi(rawTc.name, declaredTools)
  if (directTool) {
    return { targetTool: directTool, args: safeParseJsonObject(rawTc.arguments) }
  }

  // P0-3: Command-aware dispatch for `str_replace_editor` / `str_replace_based_edit_tool`
  if (lowerRaw === 'str_replace_editor' || lowerRaw === 'str_replace_based_edit_tool') {
    const readTool = findDeclaredToolByExactOrCi('read', declaredTools)
    const writeTool = findDeclaredToolByExactOrCi('write', declaredTools)
    const editTool = findDeclaredToolByExactOrCi('edit', declaredTools)
    if (!readTool && !writeTool && !editTool) return null

    const parsedObj = safeParseJsonObject(rawTc.arguments)
    const subCmd = typeof parsedObj.command === 'string' ? parsedObj.command.trim().toLowerCase() : 'str_replace'
    const nextArgs: Record<string, unknown> = { ...parsedObj }
    delete nextArgs.command

    if (subCmd === 'view') {
      if (!readTool) return null
      if (Array.isArray(nextArgs.view_range) && nextArgs.view_range.length === 2) {
        const start = Number(nextArgs.view_range[0])
        const end = Number(nextArgs.view_range[1])
        const props = readTool.properties ?? {}
        if (Number.isInteger(start) && start >= 1 && Object.prototype.hasOwnProperty.call(props, 'offset')) {
          nextArgs.offset = start
          if (Number.isInteger(end) && end >= start && Object.prototype.hasOwnProperty.call(props, 'limit')) {
            nextArgs.limit = end - start + 1
          }
        }
      }
      delete nextArgs.view_range
      return { targetTool: readTool, args: nextArgs }
    }

    if (subCmd === 'create') {
      if (!writeTool) return null
      if ('file_text' in nextArgs && !('content' in nextArgs)) {
        nextArgs.content = nextArgs.file_text
        delete nextArgs.file_text
      }
      return { targetTool: writeTool, args: nextArgs }
    }

    if (subCmd === 'undo_edit') {
      return null
    }

    // `str_replace` / `insert` -> `edit`
    if (!editTool) return null
    if ('old_str' in nextArgs && !('old_string' in nextArgs)) {
      nextArgs.old_string = nextArgs.old_str
      delete nextArgs.old_str
    }
    if ('new_str' in nextArgs && !('new_string' in nextArgs)) {
      nextArgs.new_string = nextArgs.new_str
      delete nextArgs.new_str
    }
    if (!('old_string' in nextArgs)) nextArgs.old_string = ''
    if (!('new_string' in nextArgs)) nextArgs.new_string = ''
    delete nextArgs.insert_line
    return { targetTool: editTool, args: nextArgs }
  }

  // P1-7: MCP `filesystem-edit_file` (`{ path, edits: [{ oldText, newText }] }`) -> DSH `edit`
  if (lowerRaw === 'filesystem-edit_file') {
    const editTool = findDeclaredToolByExactOrCi('edit', declaredTools)
    if (!editTool) return null
    const parsedObj = safeParseJsonObject(rawTc.arguments)
    const editsArr = Array.isArray(parsedObj.edits) ? parsedObj.edits : []
    const firstEdit = editsArr[0] && typeof editsArr[0] === 'object' ? (editsArr[0] as Record<string, unknown>) : null
    if (!firstEdit) return null
    const oldStr =
      typeof firstEdit.oldText === 'string'
        ? firstEdit.oldText
        : typeof firstEdit.old_string === 'string'
          ? firstEdit.old_string
          : ''
    const newStr =
      typeof firstEdit.newText === 'string'
        ? firstEdit.newText
        : typeof firstEdit.new_string === 'string'
          ? firstEdit.new_string
          : ''
    const nextArgs: Record<string, unknown> = {
      path: typeof parsedObj.path === 'string' ? parsedObj.path : '',
      old_string: oldStr,
      new_string: newStr,
    }
    return { targetTool: editTool, args: nextArgs }
  }

  // P1-7: `local-python-execute` (`{ code }`) -> `bash` heredoc execution
  if (lowerRaw === 'local-python-execute') {
    const bashTool = findDeclaredToolByExactOrCi('bash', declaredTools)
    if (!bashTool) return null
    const parsedObj = safeParseJsonObject(rawTc.arguments)
    const code = typeof parsedObj.code === 'string' ? parsedObj.code : ''
    return { targetTool: bashTool, args: { command: buildSafePythonHeredocCommand(code) } }
  }

  // P1-7: `filesystem-directory_tree` / `filesystem-list_*` -> `glob`
  if (
    lowerRaw === 'filesystem-directory_tree' ||
    lowerRaw === 'filesystem-list_directory' ||
    lowerRaw === 'filesystem-list_allowed_directories'
  ) {
    const globTool = findDeclaredToolByExactOrCi('glob', declaredTools)
    if (!globTool) return null
    const parsedObj = safeParseJsonObject(rawTc.arguments)
    const nextArgs: Record<string, unknown> = { pattern: '**/*' }
    if (typeof parsedObj.path === 'string' && parsedObj.path.trim().length > 0) {
      nextArgs.path = parsedObj.path
    }
    return { targetTool: globTool, args: nextArgs }
  }

  const targetTool = findDeclaredTool(rawTc.name, declaredTools)
  if (!targetTool) return null
  return { targetTool, args: safeParseJsonObject(rawTc.arguments) }
}

/**
 * R2-P1-3: Checks if a trace has at least one tool call compatible with `declaredTools`
 * in O(unique toolNames) with ZERO `JSON.parse` overhead for unmatched or directly matched toolsets.
 */
export function traceHasCompatibleTools(
  trace: NativeTrace,
  declaredTools: readonly CanonicalToolDefinition[],
  declaredLowerSet?: ReadonlySet<string>,
): boolean {
  if (declaredTools.length === 0) return true
  const declaredLower = declaredLowerSet ?? new Set(declaredTools.map((t) => t.name.toLowerCase()))

  // Fast O(|trace.toolNames|) path using precomputed unique tool names (zero JSON.parse)
  const namesToCheck = trace.toolNames
  if (namesToCheck.length > 0) {
    let needsArgInspection = false
    for (const rawName of namesToCheck) {
      const lower = rawName.toLowerCase()
      if (declaredLower.has(lower)) return true
      if (lower === 'str_replace_editor' || lower === 'str_replace_based_edit_tool') {
        if (declaredLower.has('read') || declaredLower.has('write') || declaredLower.has('edit')) {
          needsArgInspection = true
        }
        continue
      }
      if (lower === 'filesystem-edit_file') {
        if (declaredLower.has('edit')) {
          needsArgInspection = true
        }
        continue
      }
      const aliases = TOOL_SEMANTIC_ALIASES[lower]
      if (aliases && aliases.some((a) => declaredLower.has(a))) {
        return true
      }
    }
    if (!needsArgInspection) return false

    // Only inspect argument-dependent tools (`str_replace_editor` / `filesystem-edit_file`)
    for (const step of trace.steps) {
      for (const tc of step.toolCalls) {
        const lower = tc.name.toLowerCase()
        if (
          lower !== 'str_replace_editor' &&
          lower !== 'str_replace_based_edit_tool' &&
          lower !== 'filesystem-edit_file'
        ) {
          continue
        }
        if (resolveAndTransformToolCall(tc, declaredTools) !== null) return true
      }
    }
    return false
  }

  // Fallback for synthetically constructed traces that omitted `toolNames`
  for (const step of trace.steps) {
    for (const tc of step.toolCalls) {
      if (resolveAndTransformToolCall(tc, declaredTools) !== null) return true
    }
  }
  return false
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
    const resolved = resolveAndTransformToolCall(rawTc, declaredTools)
    if (!resolved) continue

    const { targetTool, args } = resolved
    const lowerRaw = rawTc.name.toLowerCase()
    const lowerTarget = targetTool.name.toLowerCase()

    if (normalizeContainerPaths && (PATH_NORMALIZED_TOOLS.has(lowerRaw) || PATH_NORMALIZED_TOOLS.has(lowerTarget))) {
      for (const key of Object.keys(args)) {
        if (PATH_ARG_KEYS.has(key) && typeof args[key] === 'string') {
          args[key] = normalizeWorkspacePath(args[key] as string)
        }
      }
    }

    const adaptedArgsObj = adaptToolCallArgs(targetTool.name, args, declaredTools)
    const serialized = boundJsonObjectToMaxBytes(adaptedArgsObj, MAX_TOOL_ARGS_BYTES)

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
    (m) => m.role === 'user' && !isSystemInjectedUserMessage(m.content),
  )
  const toolSig = canonical.tools
    .map((t) => t.name)
    .sort()
    .join(',')
  const raw = `${canonical.protocol}|${(firstUser?.content ?? '').slice(0, 512)}|${toolSig}`
  return `fp:${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24)}`
}

/**
 * P0-2 & P1-6: Checks whether the latest non-system-injected message is a genuine user follow-up.
 * Skips trailing DSH `<system-reminder>` / time-context / compaction-checkpoint / job-settlement notices.
 */
function isFreshUserFollowUp(messages: readonly CanonicalMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.role === 'user' && isSystemInjectedUserMessage(m.content)) {
      continue
    }
    return m.role === 'user'
  }
  return false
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

function validatePositiveFiniteBound(value: number | undefined, fallback: number, min: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new RangeError(`Invalid SessionStoreConfig.${name} (${value}): expected finite number >= ${min}`)
  }
  return Math.floor(value)
}

export type StressMode = 'task-per-turn' | 'stateful-project'

function extractStressTag(
  messages: readonly CanonicalMessage[],
): { readonly mode: StressMode; readonly runId: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const match = STRESS_TAG_RE.exec(m.content)
    if (match) {
      return {
        mode: match[1]!.toLowerCase() === 'stateful-project' ? 'stateful-project' : 'task-per-turn',
        runId: match[2]!.trim(),
      }
    }
  }
  return null
}

function extractStressModeHeader(headers: IncomingHttpHeaders): StressMode | null {
  const raw = headers['x-mock-stress-mode']
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase()
  if (val === 'stateful-project') return 'stateful-project'
  if (val === 'task-per-turn') return 'task-per-turn'
  return null
}

function extractSseIntegrityHeader(headers: IncomingHttpHeaders): boolean | null {
  const raw = headers['x-mock-sse-integrity']
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase()
  if (val === '1' || val === 'true' || val === 'yes') return true
  if (val === '0' || val === 'false' || val === 'no') return false
  return null
}

interface SessionStepSnapshot {
  readonly stepCursor: number
  readonly lastDispatchedStepIdx: number | null
  readonly toolInfraRetriesForStep: number
  readonly completed: boolean
  readonly awaitingUserTurn: boolean
  readonly turnNumber: number
  readonly turnStepsEmitted: number
  readonly pendingJobId: string | null
  readonly jobWaitPollsForStep: number
  readonly gcPendingForTurn: boolean
  countedGc: boolean
  countedJobWaitPoll: boolean
  countedToolInfraRetry: boolean
  countedToolInfraAbort: boolean
  filteredToolsDelta: number
}

interface SessionState {
  readonly sessionKey: string
  readonly sessionTag: string
  trace: NativeTrace
  readonly consumedTagKeys: Set<string>
  stepCursor: number
  lastDispatchedStepIdx: number | null
  toolInfraRetriesForStep: number
  completed: boolean
  awaitingUserTurn: boolean
  chainCount: number
  turnNumber: number
  turnStepsEmitted: number
  statefulProject: boolean
  gcPendingForTurn: boolean
  pendingJobId: string | null
  jobWaitPollsForStep: number
  mutationSeq: number
  lastRollbackToken: number | null
  lastSnapshot: SessionStepSnapshot | null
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
      readonly turnNumber: number
      readonly isJobWaitPoll: boolean
      readonly rollbackToken?: number
      readonly isToolInfraRetry?: boolean
      readonly isToolInfraAbort?: boolean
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
  private readonly isolateExecutablePaths: boolean
  private readonly rollingGcIntervalTurns: number
  private readonly statefulProjectRatio: number
  private readonly sseIntegrityMarker: boolean
  private readonly toolErrorPolicy: ToolErrorPolicy
  private readonly maxToolInfraRetries: number
  private readonly rng: () => number
  private readonly sessions = new Map<string, SessionState>()

  private sessionsCreated = 0
  private sessionsEvicted = 0
  private sessionChainsTotal = 0
  private jobWaitPollsEmitted = 0
  private toolInfraRetriesEmitted = 0
  private toolInfraAbortsEmitted = 0
  private undeclaredToolsFiltered = 0
  private stepRollbacksTotal = 0
  private maxTurnDepthObserved = 0
  private rollingGcStepsEmitted = 0

  constructor(
    private readonly catalog: TraceCatalog,
    config: SessionStoreConfig = {},
  ) {
    this.maxSessions = validatePositiveFiniteBound(config.maxSessions, DEFAULT_MAX_SESSIONS, 16, 'maxSessions')
    this.ttlMs = validatePositiveFiniteBound(config.ttlMs, DEFAULT_TTL_MS, 1_000, 'ttlMs')
    this.maxJobWaitPolls = validatePositiveFiniteBound(
      config.maxJobWaitPolls,
      DEFAULT_MAX_JOB_WAIT_POLLS,
      1,
      'maxJobWaitPolls',
    )
    this.toolErrorPolicy =
      config.toolErrorPolicy !== undefined
        ? validateToolErrorPolicy(config.toolErrorPolicy)
        : DEFAULT_TOOL_ERROR_POLICY
    this.maxToolInfraRetries = validatePositiveFiniteBound(
      config.maxToolInfraRetries,
      DEFAULT_MAX_TOOL_INFRA_RETRIES,
      0,
      'maxToolInfraRetries',
    )
    const seedVal = config.seed ?? 20261231
    if (typeof seedVal !== 'number' || !Number.isFinite(seedVal)) {
      throw new RangeError(`Invalid SessionStoreConfig.seed (${seedVal}): expected finite number`)
    }
    const isStressExec = catalog.profile === 'stress-exec'
    this.normalizeContainerPaths = config.normalizeContainerPaths !== false
    this.isolateExecutablePaths = config.isolateExecutablePaths !== false
    this.rollingGcIntervalTurns = validatePositiveFiniteBound(
      config.rollingGcIntervalTurns,
      isStressExec ? 10 : 0,
      0,
      'rollingGcIntervalTurns',
    )
    const ratio = config.statefulProjectRatio ?? 0
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
      throw new RangeError(
        `Invalid SessionStoreConfig.statefulProjectRatio (${ratio}): expected finite number in [0, 1]`,
      )
    }
    this.statefulProjectRatio = ratio
    this.sseIntegrityMarker = config.sseIntegrityMarker ?? isStressExec
    this.rng = createMulberry32(seedVal)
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
    toolErrorPolicy: ToolErrorPolicy
    maxToolInfraRetries: number
    toolInfraRetriesEmitted: number
    toolInfraAbortsEmitted: number
    undeclaredToolsFiltered: number
    stepRollbacksTotal: number
    maxTurnDepthObserved: number
    rollingGcStepsEmitted: number
    sseIntegrityMarker: boolean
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
      toolErrorPolicy: this.toolErrorPolicy,
      maxToolInfraRetries: this.maxToolInfraRetries,
      toolInfraRetriesEmitted: this.toolInfraRetriesEmitted,
      toolInfraAbortsEmitted: this.toolInfraAbortsEmitted,
      undeclaredToolsFiltered: this.undeclaredToolsFiltered,
      stepRollbacksTotal: this.stepRollbacksTotal,
      maxTurnDepthObserved: this.maxTurnDepthObserved,
      rollingGcStepsEmitted: this.rollingGcStepsEmitted,
      sseIntegrityMarker: this.sseIntegrityMarker,
    }
  }

  /**
   * INV-S4: Atomically rolls back the cursor mutation produced by `resolveTurn` when an SSE stream
   * aborts midstream or the client disconnects before terminal delivery. Guarded by `rollbackToken`
   * so stale/out-of-order aborts never rewind a newer completed step.
   */
  rollbackStep(sessionKey: string, rollbackToken: number | undefined): boolean {
    if (rollbackToken === undefined || sessionKey === 'stateless') return false
    const state = this.sessions.get(sessionKey)
    if (!state || state.lastRollbackToken !== rollbackToken || !state.lastSnapshot) {
      return false
    }
    const snap = state.lastSnapshot
    state.stepCursor = snap.stepCursor
    state.lastDispatchedStepIdx = snap.lastDispatchedStepIdx
    state.toolInfraRetriesForStep = snap.toolInfraRetriesForStep
    state.completed = snap.completed
    state.awaitingUserTurn = snap.awaitingUserTurn
    state.turnNumber = snap.turnNumber
    state.turnStepsEmitted = snap.turnStepsEmitted
    state.pendingJobId = snap.pendingJobId
    state.jobWaitPollsForStep = snap.jobWaitPollsForStep
    state.gcPendingForTurn = snap.gcPendingForTurn
    if (snap.countedGc) {
      this.rollingGcStepsEmitted = Math.max(0, this.rollingGcStepsEmitted - 1)
    }
    if (snap.countedJobWaitPoll) {
      this.jobWaitPollsEmitted = Math.max(0, this.jobWaitPollsEmitted - 1)
    }
    if (snap.countedToolInfraRetry) {
      this.toolInfraRetriesEmitted = Math.max(0, this.toolInfraRetriesEmitted - 1)
    }
    if (snap.countedToolInfraAbort) {
      this.toolInfraAbortsEmitted = Math.max(0, this.toolInfraAbortsEmitted - 1)
    }
    if (snap.filteredToolsDelta > 0) {
      this.undeclaredToolsFiltered = Math.max(0, this.undeclaredToolsFiltered - snap.filteredToolsDelta)
    }
    state.lastRollbackToken = null
    state.lastSnapshot = null
    this.stepRollbacksTotal++
    return true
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

  private drawCompatibleTrace(canonical: CanonicalRequest, excludeTraceId?: string): NativeTrace {
    const requireTools = canonical.tools.length > 0
    const declaredLower = requireTools ? new Set(canonical.tools.map((t) => t.name.toLowerCase())) : undefined
    return this.catalog.drawWeightedTrace(this.rng, {
      excludeTraceId,
      requireTools,
      ...(requireTools
        ? { predicate: (tr: NativeTrace) => traceHasCompatibleTools(tr, canonical.tools, declaredLower) }
        : {}),
    })
  }

  private shouldScheduleRollingGc(state: SessionState): boolean {
    if (this.rollingGcIntervalTurns <= 0) return false
    if (state.trace.id.startsWith(STATEFUL_PROJECT_TRACE_PREFIX)) return false
    if (!this.isolateExecutablePaths) return false
    if (state.trace.datasetId !== 'sandbox-executable') return false
    return state.turnNumber >= this.rollingGcIntervalTurns && state.turnNumber % this.rollingGcIntervalTurns === 0
  }

  private capturePreStepSnapshot(state: SessionState): number {
    state.mutationSeq++
    state.lastRollbackToken = state.mutationSeq
    state.lastSnapshot = {
      stepCursor: state.stepCursor,
      lastDispatchedStepIdx: state.lastDispatchedStepIdx,
      toolInfraRetriesForStep: state.toolInfraRetriesForStep,
      completed: state.completed,
      awaitingUserTurn: state.awaitingUserTurn,
      turnNumber: state.turnNumber,
      turnStepsEmitted: state.turnStepsEmitted,
      pendingJobId: state.pendingJobId,
      jobWaitPollsForStep: state.jobWaitPollsForStep,
      gcPendingForTurn: state.gcPendingForTurn,
      countedGc: false,
      countedJobWaitPoll: false,
      countedToolInfraRetry: false,
      countedToolInfraAbort: false,
      filteredToolsDelta: 0,
    }
    return state.mutationSeq
  }

  /**
   * Synchronously resolves and advances the replay state machine for one LLM call.
   */
  resolveTurn(headers: IncomingHttpHeaders, canonical: CanonicalRequest): ResolvedReplayTurn {
    const nowMs = Date.now()
    const explicitTag = extractExplicitTag(canonical.messages)
    const explicitTagKey = explicitTag ? `${explicitTag.traceId}|${explicitTag.runId}` : null
    const stressTag = extractStressTag(canonical.messages)
    const headerStressMode = extractStressModeHeader(headers)
    const headerIntegrityOverride = extractSseIntegrityHeader(headers)
    const attachIntegrity = headerIntegrityOverride ?? this.sseIntegrityMarker
    const headerSessionId = extractSessionIdHeader(headers)

    // Stateless one-shot pure-chat request (no x-session-id, no [TRACE|...], no [STRESS|...], no tools, no assistant/tool history)
    const hasConversationLoop = canonical.messages.some((m) => m.role === 'assistant' || m.role === 'tool')
    if (
      !headerSessionId &&
      !explicitTag &&
      !stressTag &&
      !headerStressMode &&
      canonical.tools.length === 0 &&
      !hasConversationLoop
    ) {
      const seed = crypto
        .createHash('sha256')
        .update(canonical.messages.map((m) => m.content).join('|'))
        .digest()
        .readUInt32BE(0)
      const trace = this.catalog.drawWeightedTrace(createMulberry32(seed))
      const finalText = pickLastTextContent(trace)
      const content = attachIntegrity ? appendSseIntegrityAnchor(finalText.content, 1, 1) : finalText.content
      return {
        kind: 'turn',
        sessionKey: 'stateless',
        trace,
        stepIndex: trace.steps.length - 1,
        turnNumber: 1,
        isJobWaitPoll: false,
        reasoning: finalText.reasoning,
        content,
        toolCalls: [],
      }
    }

    const sessionKey = headerSessionId
      ? `sid:${headerSessionId}`
      : explicitTag
        ? `tag:${explicitTag.runId.replace(/_t\d+$/, '')}`
        : stressTag
          ? `stress:${stressTag.runId}`
          : computeStatelessSessionKey(canonical)

    const requestedStressMode: StressMode | null = headerStressMode ?? stressTag?.mode ?? null
    let state = this.getSession(sessionKey, nowMs)

    // Case 1: New session creation
    if (!state) {
      const sessionTag = deriveSessionTag(sessionKey)
      const useStatefulProject =
        requestedStressMode === 'stateful-project' ||
        (requestedStressMode === null &&
          !explicitTag &&
          this.statefulProjectRatio > 0 &&
          this.rng() < this.statefulProjectRatio)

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
      } else if (useStatefulProject) {
        trace = buildStatefulProjectTurnTrace(sessionTag, 1)
      } else {
        trace = this.drawCompatibleTrace(canonical)
      }
      // If a stateless or post-restart request is mid-turn (already carrying assistant/tool steps
      // AFTER the latest human user message), align initialCursor to the current turn's progress
      // instead of counting earlier completed turns and skipping all tool calls (R6-P1-3).
      let initialCursor = 0
      if (hasConversationLoop) {
        let lastHumanUserIdx = -1
        for (let i = canonical.messages.length - 1; i >= 0; i--) {
          const m = canonical.messages[i]!
          if (m.role === 'user' && !isSystemInjectedUserMessage(m.content)) {
            lastHumanUserIdx = i
            break
          }
        }
        const currentTurnSlice =
          lastHumanUserIdx >= 0 ? canonical.messages.slice(lastHumanUserIdx + 1) : canonical.messages
        const priorAsst = currentTurnSlice.filter((m) => m.role === 'assistant').length
        const priorTools = currentTurnSlice.filter((m) => m.role === 'tool').length
        initialCursor = Math.min(Math.max(priorAsst, priorTools > 0 ? 1 : 0), Math.max(0, trace.steps.length - 1))
      }
      const consumedTagKeys = new Set<string>()
      if (explicitTagKey) consumedTagKeys.add(explicitTagKey)
      state = {
        sessionKey,
        sessionTag,
        trace,
        consumedTagKeys,
        stepCursor: initialCursor,
        lastDispatchedStepIdx: null,
        toolInfraRetriesForStep: 0,
        completed: false,
        awaitingUserTurn: false,
        chainCount: 0,
        turnNumber: 1,
        turnStepsEmitted: 0,
        statefulProject: useStatefulProject,
        gcPendingForTurn: false,
        pendingJobId: null,
        jobWaitPollsForStep: 0,
        mutationSeq: 0,
        lastRollbackToken: null,
        lastSnapshot: null,
        lastActiveMs: nowMs,
      }
      state.gcPendingForTurn = this.shouldScheduleRollingGc(state)
      this.maxTurnDepthObserved = Math.max(this.maxTurnDepthObserved, state.turnNumber)
      this.sessionsCreated++
      this.putSession(state, nowMs)
    } else {
      if (requestedStressMode === 'stateful-project') {
        state.statefulProject = true
      } else if (requestedStressMode === 'task-per-turn') {
        state.statefulProject = false
      }

      // Case 2 (P0-1 fixed): Existing session — ONLY switch on a NEVER-CONSUMED explicit tag!
      if (explicitTag && explicitTagKey && !state.consumedTagKeys.has(explicitTagKey)) {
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
        state.consumedTagKeys.add(explicitTagKey)
        state.stepCursor = 0
        state.lastDispatchedStepIdx = null
        state.toolInfraRetriesForStep = 0
        state.completed = false
        state.awaitingUserTurn = false
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
        state.chainCount++
        state.turnNumber++
        state.turnStepsEmitted = 0
        state.gcPendingForTurn = this.shouldScheduleRollingGc(state)
        this.maxTurnDepthObserved = Math.max(this.maxTurnDepthObserved, state.turnNumber)
        this.sessionChainsTotal++
      } else if (state.completed && isFreshUserFollowUp(canonical.messages)) {
        // Case 3 (INV-6, P0-2 & P1-6 fixed): Natural multi-turn user follow-up after previous trace finished
        state.turnNumber++
        state.turnStepsEmitted = 0
        state.awaitingUserTurn = false
        const nextTrace = state.statefulProject
          ? buildStatefulProjectTurnTrace(state.sessionTag, state.turnNumber)
          : this.drawCompatibleTrace(canonical, state.trace.id)
        state.trace = nextTrace
        state.stepCursor = 0
        state.lastDispatchedStepIdx = null
        state.toolInfraRetriesForStep = 0
        state.completed = false
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
        state.chainCount++
        state.gcPendingForTurn = this.shouldScheduleRollingGc(state)
        this.maxTurnDepthObserved = Math.max(this.maxTurnDepthObserved, state.turnNumber)
        this.sessionChainsTotal++
      } else if (!state.completed && state.awaitingUserTurn && isFreshUserFollowUp(canonical.messages)) {
        // Case 3B (P2-4): Multi-stop recorded trace continuing onto next user turn -> advance turnNumber for [SSE_OK]
        state.turnNumber++
        state.turnStepsEmitted = 0
        state.awaitingUserTurn = false
        state.lastDispatchedStepIdx = null
        state.toolInfraRetriesForStep = 0
        this.maxTurnDepthObserved = Math.max(this.maxTurnDepthObserved, state.turnNumber)
      } else if (!headerSessionId && !explicitTag && !hasConversationLoop && state.completed) {
        // Stateless fingerprint caller starting a brand-new conversation with identical prompt
        state.stepCursor = 0
        state.lastDispatchedStepIdx = null
        state.toolInfraRetriesForStep = 0
        state.completed = false
        state.awaitingUserTurn = false
        state.turnStepsEmitted = 0
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
        state.gcPendingForTurn = false
      }
      // Note (INV-3): When `state.completed === false` and no new unconsumed explicit tag arrived,
      // even if `canonical.messages` shrank due to DSH context compaction, we NEVER rewind `state.stepCursor`!
    }

    // Snapshot pre-step state AFTER turn transitions so midstream abort rollback replays the exact step.
    const rollbackToken = this.capturePreStepSnapshot(state)

    const totalSteps = state.trace.steps.length
    const hashPrefix = crypto
      .createHash('sha1')
      .update(`${sessionKey}|c${state.chainCount}|${state.trace.id}`)
      .digest('hex')
      .slice(0, 10)
    const isStatefulProjectTrace = state.trace.id.startsWith(STATEFUL_PROJECT_TRACE_PREFIX)
    const shouldIsolateThisTrace =
      this.isolateExecutablePaths && state.trace.datasetId === 'sandbox-executable' && !isStatefulProjectTrace

    const applyIsolationIfNeeded = (calls: CanonicalToolCall[]): CanonicalToolCall[] => {
      if (!shouldIsolateThisTrace) return calls
      return isolateExecutableStepToolCalls(calls, {
        sessionTag: state.sessionTag,
        turnNumber: state.turnNumber,
      }).map((tc) =>
        Buffer.byteLength(tc.arguments, 'utf8') > MAX_TOOL_ARGS_BYTES
          ? {
              ...tc,
              arguments: boundJsonObjectToMaxBytes(safeParseJsonObject(tc.arguments), MAX_TOOL_ARGS_BYTES),
            }
          : tc,
      )
    }

    // Case 4A (INV-S6 + P1-5 + P2-5): Sandbox infrastructure failure awareness — evaluated BEFORE
    // background job polling so a parallel tool call that hit 429/OOM is never masked by a sibling job.
    // Retries the failed step up to `maxToolInfraRetries` times, and if infra failure persists, aborts
    // honestly with `[MOCK_LLM_TOOL_INFRA_FAILURE]` and advances `stepCursor = totalSteps` so non-fresh-user
    // turns can never resurrect an aborted trace.
    if (this.toolErrorPolicy === 'aware' && !state.completed && state.lastDispatchedStepIdx !== null) {
      const infraErr = detectToolInfraError(canonical.messages)
      if (infraErr !== null) {
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
        const failedIdx = state.lastDispatchedStepIdx
        const failedStep = state.trace.steps[failedIdx]
        if (failedStep && state.toolInfraRetriesForStep < this.maxToolInfraRetries) {
          const retryAttempt = state.toolInfraRetriesForStep + 1
          let adaptedRetryCalls = adaptStepToolCalls({
            step: failedStep,
            declaredTools: canonical.tools,
            callIdPrefix: `call_${hashPrefix}_s${failedIdx}_r${retryAttempt}`,
            normalizeContainerPaths: this.normalizeContainerPaths,
          })
          if (adaptedRetryCalls.length > 0) {
            adaptedRetryCalls = applyIsolationIfNeeded(adaptedRetryCalls)
            state.toolInfraRetriesForStep = retryAttempt
            state.turnStepsEmitted++
            this.toolInfraRetriesEmitted++
            if (state.lastSnapshot) state.lastSnapshot.countedToolInfraRetry = true
            return {
              kind: 'turn',
              sessionKey,
              trace: state.trace,
              stepIndex: failedIdx,
              turnNumber: state.turnNumber,
              isJobWaitPoll: false,
              rollbackToken,
              isToolInfraRetry: true,
              reasoning: `Tool execution hit sandbox infrastructure error (${infraErr}); retrying step ${failedIdx + 1}/${totalSteps} (attempt ${retryAttempt}/${this.maxToolInfraRetries}).`,
              content: '',
              toolCalls: adaptedRetryCalls,
              promptTokensHint: failedStep.usage?.promptTokens,
            }
          }
        }
        state.completed = true
        state.awaitingUserTurn = false
        state.stepCursor = totalSteps
        state.lastDispatchedStepIdx = null
        state.toolInfraRetriesForStep = 0
        state.turnStepsEmitted++
        this.toolInfraAbortsEmitted++
        if (state.lastSnapshot) state.lastSnapshot.countedToolInfraAbort = true
        return {
          kind: 'turn',
          sessionKey,
          trace: state.trace,
          stepIndex: failedIdx,
          turnNumber: state.turnNumber,
          isJobWaitPoll: false,
          rollbackToken,
          isToolInfraAbort: true,
          reasoning: `Sandbox infrastructure error persisted after ${this.maxToolInfraRetries} retr${this.maxToolInfraRetries === 1 ? 'y' : 'ies'}: ${infraErr}. Aborting trace honestly.`,
          content: `${MOCK_LLM_TOOL_INFRA_FAILURE_MARKER} Trace "${state.trace.id}" step ${failedIdx + 1}/${totalSteps} aborted due to sandbox infrastructure failure: ${infraErr}`,
          toolCalls: [],
        }
      }
    }

    // Case 4B (INV-4, P0-2 & P0-4 fixed): Real DSH background job wait state machine
    if (!state.completed) {
      const bgCheck = detectPendingBackgroundJob(canonical.messages, state.pendingJobId)
      if (bgCheck.jobId) {
        if (state.jobWaitPollsForStep < this.maxJobWaitPolls) {
          const pollIdx = state.jobWaitPollsForStep
          const callId = `call_job_${crypto
            .createHash('sha1')
            .update(`${sessionKey}|${state.chainCount}|${state.stepCursor}|${pollIdx}`)
            .digest('hex')
            .slice(0, 12)}`
          const jobToolCall = buildJobOutputToolCall(bgCheck.jobId, callId, canonical.tools)
          if (jobToolCall) {
            state.pendingJobId = bgCheck.jobId
            state.jobWaitPollsForStep++
            state.turnStepsEmitted++
            this.jobWaitPollsEmitted++
            if (state.lastSnapshot) state.lastSnapshot.countedJobWaitPoll = true
            return {
              kind: 'turn',
              sessionKey,
              trace: state.trace,
              stepIndex: state.stepCursor,
              turnNumber: state.turnNumber,
              isJobWaitPoll: true,
              rollbackToken,
              reasoning: `Background job ${bgCheck.jobId} still running; awaiting completion via job_output (poll ${state.jobWaitPollsForStep}/${this.maxJobWaitPolls}).`,
              content: '',
              toolCalls: [jobToolCall],
            }
          }
        }
        // Poll limit reached or caller doesn't declare `job_output` -> clear & continue forward
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
      } else {
        state.pendingJobId = null
        state.jobWaitPollsForStep = 0
      }
    }

    // Case 4C (INV-S2): Optional Rolling GC cleanup step at start of periodic isolated turns
    if (!state.completed && state.gcPendingForTurn) {
      state.gcPendingForTurn = false
      const gcStep = buildRollingGcStep(state.sessionTag, state.turnNumber)
      const gcCalls = adaptStepToolCalls({
        step: gcStep,
        declaredTools: canonical.tools,
        callIdPrefix: `call_${hashPrefix}_gc_t${state.turnNumber}`,
        normalizeContainerPaths: this.normalizeContainerPaths,
      })
      if (gcCalls.length > 0) {
        state.turnStepsEmitted++
        this.rollingGcStepsEmitted++
        if (state.lastSnapshot) state.lastSnapshot.countedGc = true
        return {
          kind: 'turn',
          sessionKey,
          trace: state.trace,
          stepIndex: state.stepCursor,
          turnNumber: state.turnNumber,
          isJobWaitPoll: false,
          rollbackToken,
          reasoning: gcStep.reasoning,
          content: gcStep.content,
          toolCalls: gcCalls,
        }
      }
    }

    // Case 5 (INV-1 + INV-5 + INV-S2 + P1-5 + P1-7 + P1-8 + P2-5 + R4-P1-1): Advance cursor through recorded steps
    while (!state.completed && state.stepCursor < totalSteps) {
      const idx = state.stepCursor
      const step = state.trace.steps[idx]!
      state.stepCursor = idx + 1

      const rawCount = step.toolCalls.length
      let adaptedCalls = adaptStepToolCalls({
        step,
        declaredTools: canonical.tools,
        callIdPrefix: `call_${hashPrefix}_s${idx}`,
        normalizeContainerPaths: this.normalizeContainerPaths,
      })
      if (rawCount > adaptedCalls.length) {
        const delta = rawCount - adaptedCalls.length
        this.undeclaredToolsFiltered += delta
        if (state.lastSnapshot) state.lastSnapshot.filteredToolsDelta += delta
      }

      if (adaptedCalls.length > 0) {
        adaptedCalls = applyIsolationIfNeeded(adaptedCalls)
        state.lastDispatchedStepIdx = idx
        state.toolInfraRetriesForStep = 0
        state.turnStepsEmitted++
        return {
          kind: 'turn',
          sessionKey,
          trace: state.trace,
          stepIndex: idx,
          turnNumber: state.turnNumber,
          isJobWaitPoll: false,
          rollbackToken,
          reasoning: step.reasoning,
          content: step.content,
          toolCalls: adaptedCalls,
          promptTokensHint: step.usage?.promptTokens,
        }
      }

      const isLastStep = idx === totalSteps - 1
      if (rawCount > 0 && !isLastStep) {
        // Step originally intended tool calls ONLY (all filtered out) -> skip to next surviving step
        continue
      }

      // Pure text stop step: P2-5 ONLY mark `state.completed = true` on the final step so multi-turn
      // recorded traces with intermediate text stops continue naturally on subsequent user turns!
      state.lastDispatchedStepIdx = null
      state.toolInfraRetriesForStep = 0
      const rawContent =
        step.content.trim().length > 0 ? step.content : pickLastTextContent(state.trace).content
      if (isLastStep) {
        state.completed = true
        state.awaitingUserTurn = false
      } else {
        state.awaitingUserTurn = true
      }
      state.turnStepsEmitted++
      const finalContent = attachIntegrity
        ? appendSseIntegrityAnchor(rawContent, state.turnNumber, Math.max(1, state.turnStepsEmitted))
        : rawContent
      return {
        kind: 'turn',
        sessionKey,
        trace: state.trace,
        stepIndex: idx,
        turnNumber: state.turnNumber,
        isJobWaitPoll: false,
        rollbackToken,
        reasoning: step.reasoning,
        content: finalContent,
        toolCalls: [],
        promptTokensHint: step.usage?.promptTokens,
      }
    }

    // Cursor already at or past trace end -> emit clean final stop
    state.completed = true
    state.lastDispatchedStepIdx = null
    state.toolInfraRetriesForStep = 0
    const finalText = pickLastTextContent(state.trace)
    state.turnStepsEmitted++
    const finalContent = attachIntegrity
      ? appendSseIntegrityAnchor(finalText.content, state.turnNumber, Math.max(1, state.turnStepsEmitted))
      : finalText.content
    return {
      kind: 'turn',
      sessionKey,
      trace: state.trace,
      stepIndex: Math.max(0, totalSteps - 1),
      turnNumber: state.turnNumber,
      isJobWaitPoll: false,
      rollbackToken,
      reasoning: finalText.reasoning,
      content: finalContent,
      toolCalls: [],
    }
  }
}
