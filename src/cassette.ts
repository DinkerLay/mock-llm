/**
 * Record & Replay Cassette Store for `@dinkerlay/mock-llm`.
 *
 * Inspired by VCR / LLMSim:
 *   - Record mode: forwards unmatched OpenAI/DeepSeek chat completion requests to a
 *     real upstream endpoint, streams/reassembles the exact response (`reasoning_content`,
 *     `content`, `tool_calls`, `usage`), and appends an atomic JSONL cassette entry.
 *   - Replay mode: matches incoming requests deterministically by content-addressed
 *     SHA-256 fingerprint and replays strictly paced at configured `tokPerSec` with
 *     zero upstream API cost.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { CassetteEntry } from './types.js'

export interface NormalizedChatMsg {
  readonly role: string
  readonly content: string
  readonly toolCallId?: string
  readonly toolCallsSignature?: string
}

export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .join('\n')
  }
  return ''
}

export function computeRequestFingerprint(
  model: string,
  messages: ReadonlyArray<{
    role: string
    content?: unknown
    tool_call_id?: string
    tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>
  }>,
): string {
  const normalized: NormalizedChatMsg[] = messages.map((m) => ({
    role: m.role,
    content: extractMessageText(m.content).trim(),
    ...(typeof m.tool_call_id === 'string' && m.tool_call_id.length > 0
      ? { toolCallId: m.tool_call_id }
      : {}),
    ...(Array.isArray(m.tool_calls) && m.tool_calls.length > 0
      ? {
          toolCallsSignature: m.tool_calls
            .map((tc) => `${tc.function?.name ?? ''}:${tc.function?.arguments ?? ''}`)
            .join('|'),
        }
      : {}),
  }))
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ model, messages: normalized }))
    .digest('hex')
}

export class CassetteStore {
  private readonly entriesByHash = new Map<string, CassetteEntry>()
  private writeQueue: Promise<void> = Promise.resolve()
  private replayHits = 0
  private recordWrites = 0

  constructor(readonly filePath: string) {
    this.loadSync()
  }

  private loadSync(): void {
    if (!fs.existsSync(this.filePath)) return
    const lines = fs.readFileSync(this.filePath, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim()
      if (!line) continue
      let parsed: CassetteEntry
      try {
        parsed = JSON.parse(line) as CassetteEntry
      } catch (err) {
        throw new Error(
          `Corrupt JSONL cassette at ${this.filePath}:${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      if (parsed && typeof parsed.fingerprint === 'string' && parsed.response) {
        this.entriesByHash.set(parsed.fingerprint, parsed)
      }
    }
  }

  lookup(fingerprint: string): CassetteEntry | undefined {
    const found = this.entriesByHash.get(fingerprint)
    if (found) this.replayHits++
    return found
  }

  async append(entry: CassetteEntry): Promise<void> {
    this.entriesByHash.set(entry.fingerprint, entry)
    const runWrite = async () => {
      await fsp.mkdir(path.dirname(path.resolve(this.filePath)), { recursive: true })
      await fsp.appendFile(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8')
      this.recordWrites++
    }
    const next = this.writeQueue.then(runWrite, runWrite)
    this.writeQueue = next.catch(() => {})
    await next
  }

  getStats() {
    return {
      filePath: this.filePath,
      entriesLoaded: this.entriesByHash.size,
      replayHits: this.replayHits,
      recordWrites: this.recordWrites,
    }
  }
}

export interface UpstreamProxyResult {
  readonly reasoning_content?: string
  readonly content?: string
  readonly tool_calls?: Array<{
    readonly id: string
    readonly type: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
  }>
  readonly finish_reason: string
  readonly usage?: {
    readonly prompt_tokens: number
    readonly completion_tokens: number
    readonly total_tokens: number
  }
}

/**
 * Call an upstream OpenAI/DeepSeek-compatible `/chat/completions` endpoint (non-streaming
 * for clean atomic capture) so the exact response can be recorded into a cassette and
 * streamed back to the caller at the requested rate.
 */
export async function fetchUpstreamForRecord(params: {
  upstreamBaseUrl: string
  apiKey?: string
  requestBody: Record<string, unknown>
  timeoutMs?: number
}): Promise<UpstreamProxyResult> {
  const parsedUrl = new URL(params.upstreamBaseUrl)
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Invalid recordUpstreamUrl protocol "${parsedUrl.protocol}": only http: and https: are supported`)
  }
  const endpoint = `${params.upstreamBaseUrl.replace(/\/+$/, '')}/chat/completions`
  const forwardBody = { ...params.requestBody, stream: false }
  delete (forwardBody as Record<string, unknown>).stream_options

  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (params.apiKey) headers.authorization = `Bearer ${params.apiKey}`

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(forwardBody),
    signal: AbortSignal.timeout(params.timeoutMs ?? 60_000),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Upstream record request failed (${res.status} ${res.statusText}): ${errText.slice(0, 300)}`)
  }
  const json = (await res.json()) as {
    choices?: Array<{
      message?: {
        reasoning_content?: string
        content?: string | null
        tool_calls?: Array<{
          id: string
          type: 'function'
          function: { name: string; arguments: string }
        }>
      }
      finish_reason?: string
    }>
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
  }
  const choice = json.choices?.[0]
  if (!choice?.message) {
    throw new Error('Upstream response missing choices[0].message')
  }
  return {
    ...(choice.message.reasoning_content ? { reasoning_content: choice.message.reasoning_content } : {}),
    ...(typeof choice.message.content === 'string' && choice.message.content.length > 0
      ? { content: choice.message.content }
      : {}),
    ...(Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.length > 0
      ? { tool_calls: choice.message.tool_calls }
      : {}),
    finish_reason: choice.finish_reason ?? (choice.message.tool_calls?.length ? 'tool_calls' : 'stop'),
    ...(json.usage
      ? {
          usage: {
            prompt_tokens: Number(json.usage.prompt_tokens) || 0,
            completion_tokens: Number(json.usage.completion_tokens) || 0,
            total_tokens: Number(json.usage.total_tokens) || 0,
          },
        }
      : {}),
  }
}
