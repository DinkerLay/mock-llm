/**
 * Shared token pacing, SSE framing, token estimation, and tool-argument schema adaptation
 * primitives used by all 4 protocol codecs (`openai-chat`, `anthropic-messages`,
 * `openai-responses`, `gemini`).
 */

import type { ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import type {
  CanonicalCompletionPlan,
  CanonicalToolDefinition,
  OpenAiToolDefinition,
} from './types.js'

export const CHARS_PER_TOKEN = 4
export const TOKENS_PER_CHUNK = 4 // ~16 chars per SSE frame -> 20ms interval @ 200 tok/s
export const UNPACED_CHUNK_CHARS = 8_192

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN))
}

export function estimateCompletionTokens(plan: CanonicalCompletionPlan): {
  completionTokens: number
  reasoningTokens: number
} {
  const hasTools = Array.isArray(plan.toolCalls) && plan.toolCalls.length > 0
  const reasoningTokens = plan.reasoning ? estimateTokens(plan.reasoning) : 0
  const contentTokens = plan.content ? estimateTokens(plan.content) : 0
  const toolArgsLen = hasTools
    ? plan.toolCalls!.reduce((acc, tc) => acc + tc.arguments.length + tc.name.length, 0)
    : 0
  const toolTokens = toolArgsLen > 0 ? Math.ceil(toolArgsLen / CHARS_PER_TOKEN) + 8 : 0
  return {
    completionTokens: Math.max(1, reasoningTokens + contentTokens + toolTokens),
    reasoningTokens,
  }
}

export function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve()
}

export function isResponseDisconnected(res: ServerResponse): boolean {
  return res.writableEnded || res.destroyed || res.closed || Boolean(res.socket?.destroyed)
}

/**
 * Sleeps for up to `ms` milliseconds, waking immediately with `false` if the HTTP response
 * closes/destroys/errors before the timer fires. Prevents TTFT and token-pacing sleeps from
 * holding streams open after client disconnects.
 */
export function sleepOrClose(ms: number, res?: ServerResponse): Promise<boolean> {
  if (res && isResponseDisconnected(res)) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  if (!res) {
    return new Promise((resolve) => setTimeout(() => resolve(true), ms))
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      res.off('close', onClose)
      res.off('error', onClose)
      res.off('finish', onClose)
      resolve(ok)
    }
    const onClose = () => finish(false)
    res.once('close', onClose)
    res.once('error', onClose)
    res.once('finish', onClose)
    if (isResponseDisconnected(res)) {
      finish(false)
      return
    }
    timer = setTimeout(() => finish(!isResponseDisconnected(res)), ms)
  })
}

function toWellFormedString(text: string): string {
  const fn = (text as unknown as { toWellFormed?: () => string }).toWellFormed
  return typeof fn === 'function' ? fn.call(text) : text
}

export function splitIntoChunks(
  text: string,
  chunkChars = CHARS_PER_TOKEN * TOKENS_PER_CHUNK,
): string[] {
  if (!text) return []
  const safeText = toWellFormedString(text)
  const step = Number.isFinite(chunkChars)
    ? Math.max(1, Math.floor(chunkChars))
    : CHARS_PER_TOKEN * TOKENS_PER_CHUNK
  const out: string[] = []
  let i = 0
  while (i < safeText.length) {
    let end = Math.min(safeText.length, i + step)
    if (end < safeText.length) {
      const lastCode = safeText.charCodeAt(end - 1)
      const nextCode = safeText.charCodeAt(end)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        end += 1
      }
    }
    out.push(safeText.slice(i, end))
    i = end
  }
  return out
}

export function writeSseHeaders(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  })
}

export interface SseBackpressureTracker {
  events: number
  waitMs: number
}

export function createBackpressureTracker(): SseBackpressureTracker {
  return { events: 0, waitMs: 0 }
}

/**
 * Writes a raw chunk to an HTTP ServerResponse while honoring Node.js stream backpressure.
 * Fast path (`res.write() === true`) returns synchronously without allocating listeners.
 * When the kernel send buffer is saturated (`res.write() === false`), pauses until `drain`,
 * `close`, or `error` so slow downstream workers never cause unbounded heap growth.
 */
export async function writeWithBackpressure(
  res: ServerResponse,
  chunk: string,
  tracker?: SseBackpressureTracker,
): Promise<boolean> {
  if (isResponseDisconnected(res)) return false
  let ok: boolean
  try {
    ok = res.write(chunk)
  } catch {
    return false
  }
  if (ok) return true

  const started = performance.now()
  if (tracker) tracker.events++

  const alive = await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (canContinue: boolean) => {
      if (settled) return
      settled = true
      res.off('drain', onDrain)
      res.off('close', onAbort)
      res.off('error', onAbort)
      res.off('finish', onAbort)
      resolve(canContinue)
    }
    const onDrain = () => finish(!isResponseDisconnected(res))
    const onAbort = () => finish(false)
    res.once('drain', onDrain)
    res.once('close', onAbort)
    res.once('error', onAbort)
    res.once('finish', onAbort)
    if (isResponseDisconnected(res)) finish(false)
  })

  if (tracker) tracker.waitMs += Math.max(0, performance.now() - started)
  return alive && !isResponseDisconnected(res)
}

export function writeSseData(res: ServerResponse, payload: unknown): boolean {
  if (isResponseDisconnected(res)) return false
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
  return true
}

export async function writeSseDataAsync(
  res: ServerResponse,
  payload: unknown,
  tracker?: SseBackpressureTracker,
): Promise<boolean> {
  return writeWithBackpressure(res, `data: ${JSON.stringify(payload)}\n\n`, tracker)
}

export function writeNamedSse(res: ServerResponse, eventName: string, payload: unknown): boolean {
  if (isResponseDisconnected(res)) return false
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
  return true
}

export async function writeNamedSseAsync(
  res: ServerResponse,
  eventName: string,
  payload: unknown,
  tracker?: SseBackpressureTracker,
): Promise<boolean> {
  return writeWithBackpressure(res, `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`, tracker)
}

export function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    return { raw }
  }
}

export class MonotonicTokenPacer {
  private readonly startMs = performance.now()
  private emittedTokens = 0

  constructor(private readonly tokPerSec: number) {}

  get tokensEmitted(): number {
    return this.emittedTokens
  }

  get elapsedSec(): number {
    return Math.max(0.001, (performance.now() - this.startMs) / 1000)
  }

  async pace(chunkText: string, res?: ServerResponse): Promise<boolean> {
    if (res && isResponseDisconnected(res)) return false
    const tok = Math.max(0.25, chunkText.length / CHARS_PER_TOKEN)
    this.emittedTokens += tok
    if (this.tokPerSec <= 0) return true
    const targetElapsedMs = (this.emittedTokens / this.tokPerSec) * 1000
    const remainingMs = targetElapsedMs - (performance.now() - this.startMs)
    if (remainingMs >= 2) {
      return sleepOrClose(remainingMs, res)
    }
    return !res || !isResponseDisconnected(res)
  }
}

function normalizeToolsInput(
  requestTools?: readonly (CanonicalToolDefinition | OpenAiToolDefinition)[],
): CanonicalToolDefinition[] {
  if (!Array.isArray(requestTools) || requestTools.length === 0) return []
  const out: CanonicalToolDefinition[] = []
  for (const t of requestTools) {
    if (!t || typeof t !== 'object') continue
    if ('name' in t && typeof t.name === 'string' && t.name.length > 0) {
      out.push({
        name: t.name,
        properties:
          'properties' in t && t.properties && typeof t.properties === 'object'
            ? (t.properties as Record<string, unknown>)
            : undefined,
      })
    } else if ('function' in t && t.function && typeof t.function.name === 'string' && t.function.name.length > 0) {
      const props = t.function.parameters?.properties
      out.push({
        name: t.function.name,
        properties: props && typeof props === 'object' ? props : undefined,
      })
    }
  }
  return out
}

/**
 * Adapts canonical Claude Code / DSH tool arguments (`file_path`, `old_string`,
 * `new_string`, `command`, `path`) to match the exact JSON Schema properties
 * declared by the calling agent across ANY supported protocol (`body.tools`).
 */
export function adaptToolCallArgs(
  toolName: string,
  rawArgs: Readonly<Record<string, unknown>>,
  requestTools?: readonly (CanonicalToolDefinition | OpenAiToolDefinition)[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawArgs }
  const normalized = normalizeToolsInput(requestTools)
  if (normalized.length === 0) return out

  const canonicalName = toolName.toLowerCase()
  const match =
    normalized.find((t) => t.name === toolName) ??
    normalized.find((t) => t.name.toLowerCase() === canonicalName)
  const props = match?.properties
  if (!props || typeof props !== 'object') return out

  const hasProp = (k: string) => Object.prototype.hasOwnProperty.call(props, k)

  if (canonicalName === 'write' || canonicalName === 'read' || canonicalName === 'edit') {
    if ('file_path' in out && hasProp('path') && !hasProp('file_path')) {
      out.path = out.file_path
      delete out.file_path
    } else if ('path' in out && hasProp('file_path') && !hasProp('path')) {
      out.file_path = out.path
      delete out.path
    }
  }

  if (canonicalName === 'write') {
    if ('file_text' in out && !('content' in out) && hasProp('content') && !hasProp('file_text')) {
      out.content = out.file_text
      delete out.file_text
    }
  }

  if (canonicalName === 'edit') {
    // Normalize str_replace_editor (`old_str`/`new_str`) before schema property matching
    if ('old_str' in out && !('old_string' in out) && !hasProp('old_str')) {
      out.old_string = out.old_str
      delete out.old_str
    }
    if ('new_str' in out && !('new_string' in out) && !hasProp('new_str')) {
      out.new_string = out.new_str
      delete out.new_str
    }
    if ('old_string' in out && !hasProp('old_string')) {
      if (hasProp('oldString')) {
        out.oldString = out.old_string
        delete out.old_string
      } else if (hasProp('oldText')) {
        out.oldText = out.old_string
        delete out.old_string
      } else if (hasProp('old_str')) {
        out.old_str = out.old_string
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
      } else if (hasProp('new_str')) {
        out.new_str = out.new_string
        delete out.new_string
      }
    }
  }

  if (canonicalName === 'grep') {
    if ('path' in out && hasProp('file_path') && !hasProp('path')) {
      out.file_path = out.path
      delete out.path
    }
  }

  if (canonicalName === 'bash') {
    if ('command' in out && hasProp('cmd') && !hasProp('command')) {
      out.cmd = out.command
      delete out.command
    }
    if ('cwd' in out && hasProp('workdir') && !hasProp('cwd')) {
      out.workdir = out.cwd
      delete out.cwd
    } else if ('workdir' in out && hasProp('cwd') && !hasProp('workdir')) {
      out.cwd = out.workdir
      delete out.workdir
    }
  }

  return out
}

/**
 * Matches canonical tool names (`bash`, `write`, `read`, `edit`, `grep`, `glob`) against the
 * caller's declared tool list, preserving exact casing (e.g. `Bash` for Claude Code) when
 * only a case-variant is declared.
 */
export function resolveToolCallName(
  canonicalToolName: string,
  requestTools?: readonly (CanonicalToolDefinition | OpenAiToolDefinition)[],
): string {
  const normalized = normalizeToolsInput(requestTools)
  if (normalized.length === 0) return canonicalToolName
  const exact = normalized.find((t) => t.name === canonicalToolName)
  if (exact) return exact.name
  const ci = normalized.find((t) => t.name.toLowerCase() === canonicalToolName.toLowerCase())
  return ci ? ci.name : canonicalToolName
}

