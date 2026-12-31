/**
 * Configurable Reasoning / Thinking Length Synthesizer for `@dinkerlay/mock-llm`.
 *
 * Calibrated against Artificial Analysis Intelligence Index v5.1.1 per-step and per-task
 * reasoning distributions:
 *   - `none`:   0 tokens (simulates non-reasoning models; omits thinking/reasoning blocks)
 *   - `short`:  base scenario step reasoning (~30–80 tokens, default backwards-compatible)
 *   - `low`:    200–600 tokens / LLM call
 *   - `medium`: 600–2,000 tokens / LLM call (typical single-step agent reasoning)
 *   - `high`:   2,000–6,000 tokens / LLM call (deep debugging / SciCode / AA-LCR)
 *   - `max`:    6,000–16,000 tokens / LLM call (AA max-effort deep thinking; 10–20 steps = 60k–250k/task)
 *
 * Supports:
 *   1. Server-wide defaults via CLI / Env (`--reasoning-effort`, `--reasoning-min-tokens`, `--reasoning-max-tokens`)
 *   2. Native per-request SDK fields (`reasoning_effort`, `reasoning.effort`, `thinking.budget_tokens`,
 *      `generationConfig.thinkingConfig.thinkingBudget` / `thinkingLevel`)
 *   3. Per-request HTTP headers (`X-Mock-Reasoning-Effort`, `X-Mock-Reasoning-Tokens: "1200" | "500-2000"`)
 */

import crypto from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import type { ReasoningConfig, ReasoningEffort } from '../types.js'
import { CHARS_PER_TOKEN } from './pacer.js'
import { ProtocolValidationError } from './types.js'

export const MAX_REASONING_TOKENS_CEILING = 32_000

export const REASONING_EFFORT_PRESETS: Readonly<
  Record<ReasoningEffort, { readonly minTokens: number; readonly maxTokens: number }>
> = {
  none: { minTokens: 0, maxTokens: 0 },
  short: { minTokens: 0, maxTokens: 0 }, // special sentinel: keep recorded trace reasoning verbatim
  recorded: { minTokens: 0, maxTokens: 0 }, // canonical alias for verbatim recorded reasoning
  low: { minTokens: 200, maxTokens: 600 },
  medium: { minTokens: 600, maxTokens: 2_000 },
  high: { minTokens: 2_000, maxTokens: 6_000 },
  max: { minTokens: 6_000, maxTokens: 16_000 },
}

export const ALL_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'none',
  'short',
  'recorded',
  'low',
  'medium',
  'high',
  'max',
] as const

export interface ResolvedReasoningPolicy {
  readonly mode: 'none' | 'short' | 'range'
  readonly minTokens: number
  readonly maxTokens: number
  readonly effortLabel: string
}

export function validateReasoningEffort(raw: string): ReasoningEffort {
  const norm = raw.trim().toLowerCase()
  if ((ALL_REASONING_EFFORTS as readonly string[]).includes(norm)) {
    return norm as ReasoningEffort
  }
  // Map OpenAI/AA `xhigh` or `minimal` aliases gracefully
  if (norm === 'xhigh') return 'max'
  if (norm === 'minimal') return 'low'
  throw new ProtocolValidationError(
    `Invalid reasoning effort "${raw}": expected one of ${ALL_REASONING_EFFORTS.join(', ')} (or "minimal", "xhigh")`,
    { status: 400, code: 'invalid_reasoning_effort' },
  )
}

export function parseReasoningTokensSpec(raw: string): { minTokens: number; maxTokens: number } {
  const trimmed = raw.trim()
  const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed)
  let minTokens: number
  let maxTokens: number
  if (rangeMatch) {
    minTokens = Number(rangeMatch[1])
    maxTokens = Number(rangeMatch[2])
  } else if (/^\d+$/.test(trimmed)) {
    minTokens = Number(trimmed)
    maxTokens = minTokens
  } else {
    throw new ProtocolValidationError(
      `Invalid reasoning token spec "${raw}": expected integer (e.g. "1200") or range (e.g. "500-2000")`,
      { status: 400, code: 'invalid_reasoning_tokens' },
    )
  }
  if (
    !Number.isInteger(minTokens) ||
    !Number.isInteger(maxTokens) ||
    minTokens < 0 ||
    maxTokens < minTokens ||
    maxTokens > MAX_REASONING_TOKENS_CEILING
  ) {
    throw new ProtocolValidationError(
      `Invalid reasoning token bounds [${minTokens}, ${maxTokens}]: must satisfy 0 <= min <= max <= ${MAX_REASONING_TOKENS_CEILING}`,
      { status: 400, code: 'invalid_reasoning_tokens' },
    )
  }
  return { minTokens, maxTokens }
}

export function resolveReasoningPolicy(
  serverConfig: ReasoningConfig | undefined,
  requestOverride?: {
    readonly effort?: ReasoningEffort
    readonly minTokens?: number
    readonly maxTokens?: number
  },
): ResolvedReasoningPolicy {
  // 1. Explicit per-request min/max tokens take highest precedence
  if (requestOverride?.minTokens !== undefined || requestOverride?.maxTokens !== undefined) {
    const minT = Math.max(0, Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(requestOverride.minTokens ?? requestOverride.maxTokens ?? 0)))
    const maxT = Math.max(minT, Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(requestOverride.maxTokens ?? minT)))
    if (maxT === 0) return { mode: 'none', minTokens: 0, maxTokens: 0, effortLabel: 'none' }
    return { mode: 'range', minTokens: minT, maxTokens: maxT, effortLabel: `custom:${minT}-${maxT}` }
  }

  // 2. Per-request effort preset
  if (requestOverride?.effort) {
    if (requestOverride.effort === 'none') return { mode: 'none', minTokens: 0, maxTokens: 0, effortLabel: 'none' }
    if (requestOverride.effort === 'short' || requestOverride.effort === 'recorded') {
      return { mode: 'short', minTokens: 0, maxTokens: 0, effortLabel: requestOverride.effort }
    }
    const p = REASONING_EFFORT_PRESETS[requestOverride.effort]
    return { mode: 'range', minTokens: p.minTokens, maxTokens: p.maxTokens, effortLabel: requestOverride.effort }
  }

  // 3. Server-wide explicit min/max tokens
  if (serverConfig?.minTokens !== undefined || serverConfig?.maxTokens !== undefined) {
    const minT = Math.max(0, Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(serverConfig.minTokens ?? serverConfig.maxTokens ?? 0)))
    const maxT = Math.max(minT, Math.min(MAX_REASONING_TOKENS_CEILING, Math.round(serverConfig.maxTokens ?? minT)))
    if (maxT === 0) return { mode: 'none', minTokens: 0, maxTokens: 0, effortLabel: 'none' }
    return { mode: 'range', minTokens: minT, maxTokens: maxT, effortLabel: `custom:${minT}-${maxT}` }
  }

  // 4. Server-wide effort preset (default: `recorded` / `short` keeps authentic trace reasoning verbatim)
  const effort = serverConfig?.effort ?? 'short'
  if (effort === 'none') return { mode: 'none', minTokens: 0, maxTokens: 0, effortLabel: 'none' }
  if (effort === 'short' || effort === 'recorded') {
    return { mode: 'short', minTokens: 0, maxTokens: 0, effortLabel: effort }
  }
  const p = REASONING_EFFORT_PRESETS[effort]
  return { mode: 'range', minTokens: p.minTokens, maxTokens: p.maxTokens, effortLabel: effort }
}

/**
 * Extracts optional per-request reasoning overrides from HTTP headers (`X-Mock-Reasoning-Tokens`,
 * `X-Mock-Reasoning-Effort`) and native protocol body fields.
 */
export function extractHeaderReasoningOverride(headers: IncomingHttpHeaders): {
  effort?: ReasoningEffort
  minTokens?: number
  maxTokens?: number
} | undefined {
  const rawTokens = headers['x-mock-reasoning-tokens']
  const rawEffort = headers['x-mock-reasoning-effort']
  const tokensStr = Array.isArray(rawTokens) ? rawTokens[0] : rawTokens
  const effortStr = Array.isArray(rawEffort) ? rawEffort[0] : rawEffort

  if (typeof tokensStr === 'string' && tokensStr.trim().length > 0) {
    return parseReasoningTokensSpec(tokensStr)
  }
  if (typeof effortStr === 'string' && effortStr.trim().length > 0) {
    return { effort: validateReasoningEffort(effortStr) }
  }
  return undefined
}

const REASONING_TEMPLATES: readonly string[] = [
  'Step analysis: break down the user objective, verify every explicit constraint, and check whether existing workspace state or prior tool outputs already establish invariants we must preserve.',
  'Boundary verification: inspect edge cases including empty inputs, encoding differences, numeric precision, timezone or locale assumptions, and deterministic ordering before emitting the next action.',
  'Execution plan review: compare the direct solution path against safer incremental verification steps so that each tool invocation produces an observable, falsifiable signal rather than an untested assumption.',
  'Error-path audit: anticipate non-zero exit codes, missing dependencies, permission boundaries, stale caches, or partial writes, and confirm that the chosen command fails loudly if any precondition breaks.',
  'Cross-check against specification: re-read the requested output format, schema field names, required verification markers, and latency/resource constraints to avoid subtle contract drift.',
  'Intermediate synthesis: reconcile observations gathered across earlier turns, eliminate distractor hypotheses, and isolate the minimal deterministic change required to satisfy all checks cleanly.',
  'Complexity and stability check: confirm memory usage stays bounded, loops avoid quadratic blowup on adversarial inputs, and cleanup logic leaves zero orphaned processes or temporary artifacts.',
  'Final pre-flight sanity check: verify parameter types, quoting, relative paths, and assertion semantics before streaming the concrete response or tool invocation.',
]

/**
 * Synthesizes realistic, deterministic chain-of-thought reasoning sized accurately to the
 * resolved policy (`none`, `short`, or `[minTokens, maxTokens]`).
 */
export function synthesizeReasoning(params: {
  readonly baseReasoning: string
  readonly policy: ResolvedReasoningPolicy
  readonly contextHint?: string
  readonly seedKey: string
}): string {
  const { baseReasoning, policy, contextHint, seedKey } = params
  if (policy.mode === 'none') return ''
  if (policy.mode === 'short') return baseReasoning

  // Pick deterministic target token count inside [minTokens, maxTokens]
  const digest = crypto.createHash('sha256').update(seedKey).digest()
  const randUnit = digest.readUInt32BE(0) / 0xffffffff
  const targetTokens =
    policy.minTokens === policy.maxTokens
      ? policy.minTokens
      : Math.round(policy.minTokens + randUnit * (policy.maxTokens - policy.minTokens))

  if (targetTokens <= 0) return ''
  const targetChars = Math.max(16, targetTokens * CHARS_PER_TOKEN)

  const lead = baseReasoning.trim()
  if (lead.length >= targetChars) {
    return lead.slice(0, targetChars)
  }

  const hintSnippet = (contextHint ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const parts: string[] = []
  let charCount = 0

  if (lead.length > 0) {
    parts.push(lead)
    charCount += lead.length
  }

  let stepNum = 1
  const startOffset = digest[4]! % REASONING_TEMPLATES.length
  while (charCount < targetChars) {
    const tmpl = REASONING_TEMPLATES[(startOffset + stepNum - 1) % REASONING_TEMPLATES.length]!
    const ctxNote =
      stepNum === 1 && hintSnippet
        ? ` Context focus: "${hintSnippet}".`
        : stepNum % 4 === 0
          ? ` Checkpoint #${stepNum}: confirmed consistency across prior reasoning steps and target constraints.`
          : ''
    const para = `\n\n[Thought ${stepNum}] ${tmpl}${ctxNote}`
    parts.push(para)
    charCount += para.length
    stepNum++
  }

  const joined = parts.join('')
  if (joined.length <= targetChars) return joined
  // Trim cleanly at word boundary near targetChars so token count lands within ±2%
  const sliced = joined.slice(0, targetChars)
  const lastSpace = sliced.lastIndexOf(' ')
  return lastSpace > targetChars - 40 ? `${sliced.slice(0, lastSpace)}.` : sliced
}
