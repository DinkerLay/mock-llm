#!/usr/bin/env node
/**
 * CLI Entrypoint for `@dinkerlay/mock-llm` v2 — Native DSH Trace Stateful Turn-Cursor Replayer.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_PROFILES,
  ALL_SCENARIO_CATEGORIES,
  type ProfileId,
  type ScenarioCategoryId,
  type TraceDatasetId,
} from './types.js'
import {
  parseCategoryList,
  parseCategoryWeights,
  parseDatasetList,
  TRACE_DATASET_REGISTRY,
  validateProfile,
} from './traces/registry.js'
import { DEFAULT_CATALOG_DIR, TraceCatalog } from './traces/catalog.js'
import {
  MAX_REASONING_TOKENS_CEILING,
  resolveReasoningPolicy,
  validateReasoningEffort,
} from './protocols/index.js'
import { startMockLlmServer } from './server.js'
import { validateToolErrorPolicy } from './session-store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function parseFlags(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue
    const eq = raw.indexOf('=')
    if (eq === -1) {
      out[raw.slice(2)] = true
    } else {
      out[raw.slice(2, eq)] = raw.slice(eq + 1)
    }
  }
  return out
}

function flagStr(flags: Record<string, string | boolean>, key: string, envKey?: string): string | undefined {
  const v = flags[key]
  if (typeof v === 'string') return v
  if (v === true) {
    throw new Error(`Flag "--${key}" requires a value (e.g. --${key}=...)`)
  }
  if (envKey && process.env[envKey] !== undefined && process.env[envKey] !== '') {
    return process.env[envKey]
  }
  return undefined
}

function parseNumberFlag(
  flags: Record<string, string | boolean>,
  key: string,
  envKey: string,
  fallback: number,
  bounds: { min: number; max: number; integer?: boolean },
): number {
  const raw = flagStr(flags, key, envKey)
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error(`Invalid empty numeric value for "--${key}"`)
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || (bounds.integer && !Number.isInteger(num)) || num < bounds.min || num > bounds.max) {
    throw new Error(
      `Invalid "--${key}=${raw}": expected ${bounds.integer ? 'integer' : 'number'} in [${bounds.min}, ${bounds.max}]`,
    )
  }
  return num
}

function redactUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
    }
    return u.toString()
  } catch {
    return '<invalid-url>'
  }
}

function printHelp(): void {
  console.log(`@dinkerlay/mock-llm v2 — Native DSH Trace Stateful Turn-Cursor SSE Replayer

Usage:
  mock-llm serve [options]       Start 4-protocol stateful Native DSH Trace Replayer
  mock-llm datasets [--json]     List all verified native DSH trace datasets & local sync status
  mock-llm sync [options]        Sync native DSH traces from Hugging Face into data/catalog/

Serve Options:
  --host=0.0.0.0                 Bind host (env: MOCK_LLM_HOST)
  --port=4900                    Bind port (env: MOCK_LLM_PORT)
  --model=mock-llm-v1            Model ID exposed in /v1/models (env: MOCK_LLM_MODEL)
  --tok-per-sec=200              Monotonic streaming token rate (env: MOCK_LLM_TOK_PER_SEC)
  --ttft-ms=320                  Mean time-to-first-token ms ±25% (env: MOCK_LLM_TTFT_MS)
  --reasoning-effort=recorded    Reasoning mode: none|recorded|short|low|medium|high|max (env: MOCK_LLM_REASONING_EFFORT)
  --reasoning-min-tokens=N       Explicit min reasoning tokens/call 0..32000 (env: MOCK_LLM_REASONING_MIN_TOKENS)
  --reasoning-max-tokens=N       Explicit max reasoning tokens/call 0..32000 (env: MOCK_LLM_REASONING_MAX_TOKENS)
  --profile=balanced             Preset: ${ALL_PROFILES.join(' | ')} (env: MOCK_LLM_PROFILE)
  --datasets=id1,id2             Explicit trace datasets (comma-separated, "mit", or "all")
  --categories=c1,c2             Filter categories: ${ALL_SCENARIO_CATEGORIES.join(', ')}
  --weights=cat=0.3,...          Custom 7-category traffic-mix weights (env: MOCK_LLM_WEIGHTS)
  --no-builtin-starter           Disable zero-download built-in starter gap-fill traces
  --catalog-dir=./data/catalog   Path to synced trace catalog (env: MOCK_LLM_CATALOG_DIR)
  --max-sessions=10000           Bounded LRU session cursor cache capacity (env: MOCK_LLM_MAX_SESSIONS)
  --session-ttl-ms=1800000       Idle session cursor TTL in ms (env: MOCK_LLM_SESSION_TTL_MS)
  --max-job-wait-polls=8         Max consecutive job_output wait polls per step (env: MOCK_LLM_MAX_JOB_WAIT_POLLS)
  --tool-error-policy=aware      Reaction to sandbox infra tool failures: aware|blind (env: MOCK_LLM_TOOL_ERROR_POLICY)
  --max-tool-infra-retries=1     Max same-step retries on sandbox infra failure in aware mode (env: MOCK_LLM_MAX_TOOL_INFRA_RETRIES)
  --no-normalize-paths           Disable container-absolute (/app/, /workspace/) path normalization
  --no-isolate-paths             Disable dynamic per-session/per-turn path isolation on executable traces
  --rolling-gc-turns=N           Emit Rolling GC bash cleanup every N turns (0=off; default 10 on stress-exec)
  --stateful-project-ratio=0.0   Fraction [0..1] of stress-exec sessions using incremental stateful-project mode
  --sse-integrity-marker         Append [SSE_OK|t=...|s=...|h=...] integrity anchor on terminal stop turns (env: MOCK_LLM_SSE_INTEGRITY_MARKER)
  --no-sse-integrity-marker      Disable SSE integrity anchor (even on stress-exec profile)
  --max-request-bytes=67108864   Max JSON request payload bytes (env: MOCK_LLM_MAX_REQUEST_BYTES)
  --cassette=./cassettes/a.jsonl Enable offline Record & Replay cassette store
  --record-upstream=URL          Proxy & record unmatched requests to upstream OpenAI/DeepSeek API
  --record-api-key-env=ENV_VAR   Env var holding upstream Bearer token for recording
  --fault-429=0.0                Deterministic HTTP 429 fault injection probability [0..1]
  --fault-503=0.0                Deterministic HTTP 503 fault injection probability [0..1]
  --fault-midstream=0.0          Deterministic mid-stream socket abort probability [0..1]
`)
}

async function cmdDatasets(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv)
  const catalogDir = flagStr(flags, 'catalog-dir', 'MOCK_LLM_CATALOG_DIR') ?? DEFAULT_CATALOG_DIR
  const catalog = new TraceCatalog({ profile: 'full', catalogDir, includeBuiltinStarter: true })

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          catalogDir,
          profiles: ALL_PROFILES,
          categories: ALL_SCENARIO_CATEGORIES,
          datasets: catalog.datasetStatuses,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`\nVerified Native DSH Trace Datasets (catalogDir=${catalogDir})\n`)
  console.log(
    `${'DATASET ID'.padEnd(26)} ${'TIER'.padEnd(9)} ${'SYNCED'.padEnd(8)} ${'TASKS'.padEnd(7)} ${'LICENSE'.padEnd(14)} NAME`,
  )
  console.log('-'.repeat(112))
  for (const s of catalog.datasetStatuses) {
    const m = s.metadata
    const syncedStr =
      m.id === 'builtin-starter'
        ? s.loadedTraces > 0
          ? `${s.loadedTraces} built`
          : 'standby'
        : s.available
          ? String(s.loadedTraces)
          : 'not-sync'
    const tasksStr = s.available ? String(s.uniqueTasks) : String(m.approxUniqueTasks)
    console.log(
      `${m.id.padEnd(26)} ${m.tier.padEnd(9)} ${syncedStr.padEnd(8)} ${tasksStr.padEnd(7)} ${m.license.padEnd(14)} ${m.name}`,
    )
  }
  console.log(`\nTotal registered datasets: ${TRACE_DATASET_REGISTRY.length} | Loaded traces ready now: ${catalog.traces.length}`)
  console.log(`Run "mock-llm sync --tier=mit" (539 MIT traces) or "mock-llm sync --tier=full" (up to 12,919 traces).\n`)
}

async function cmdSync(argv: readonly string[]): Promise<void> {
  const candidates = [
    path.resolve(__dirname, '../scripts/sync_dsh_traces.py'),
    path.resolve(__dirname, '../../scripts/sync_dsh_traces.py'),
    path.resolve(process.cwd(), 'scripts/sync_dsh_traces.py'),
  ]
  const resolved = candidates.find((p) => fs.existsSync(p))
  if (!resolved) {
    throw new Error(`Could not locate scripts/sync_dsh_traces.py (searched: ${candidates.join(', ')})`)
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('python3', [resolved, ...argv], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`sync_dsh_traces.py exited with code ${code}`))
    })
  })
}

async function cmdServe(argv: readonly string[]): Promise<void> {
  const flags = parseFlags(argv)
  const host = flagStr(flags, 'host', 'MOCK_LLM_HOST') ?? '0.0.0.0'
  const port = parseNumberFlag(flags, 'port', 'MOCK_LLM_PORT', 4900, { min: 0, max: 65535, integer: true })
  const modelId = flagStr(flags, 'model', 'MOCK_LLM_MODEL') ?? 'mock-llm-v1'
  const ttftMs = parseNumberFlag(flags, 'ttft-ms', 'MOCK_LLM_TTFT_MS', 320, { min: 0, max: 60_000 })
  const tokPerSec = parseNumberFlag(flags, 'tok-per-sec', 'MOCK_LLM_TOK_PER_SEC', 200, { min: 0, max: 100_000 })
  const catalogDir = flagStr(flags, 'catalog-dir', 'MOCK_LLM_CATALOG_DIR') ?? DEFAULT_CATALOG_DIR

  const rawProfile = flagStr(flags, 'profile', 'MOCK_LLM_PROFILE')
  const profile: ProfileId = rawProfile ? validateProfile(rawProfile) : 'balanced'

  const rawDatasets = flagStr(flags, 'datasets', 'MOCK_LLM_DATASETS')
  const datasets: TraceDatasetId[] | undefined = rawDatasets ? parseDatasetList(rawDatasets) : undefined

  const rawCategories = flagStr(flags, 'categories', 'MOCK_LLM_CATEGORIES')
  const categories: ScenarioCategoryId[] | undefined = rawCategories ? parseCategoryList(rawCategories) : undefined

  const rawWeights = flagStr(flags, 'weights', 'MOCK_LLM_WEIGHTS')
  const categoryWeights = rawWeights ? parseCategoryWeights(rawWeights) : undefined

  const maxSessions = parseNumberFlag(flags, 'max-sessions', 'MOCK_LLM_MAX_SESSIONS', 10_000, {
    min: 16,
    max: 1_000_000,
    integer: true,
  })
  const ttlMs = parseNumberFlag(flags, 'session-ttl-ms', 'MOCK_LLM_SESSION_TTL_MS', 30 * 60_000, {
    min: 1_000,
    max: 86_400_000,
    integer: true,
  })
  const maxJobWaitPolls = parseNumberFlag(flags, 'max-job-wait-polls', 'MOCK_LLM_MAX_JOB_WAIT_POLLS', 8, {
    min: 1,
    max: 100,
    integer: true,
  })
  const rawToolErrorPolicy = flagStr(flags, 'tool-error-policy', 'MOCK_LLM_TOOL_ERROR_POLICY')
  const toolErrorPolicy = rawToolErrorPolicy ? validateToolErrorPolicy(rawToolErrorPolicy) : 'aware'
  const maxToolInfraRetries = parseNumberFlag(
    flags,
    'max-tool-infra-retries',
    'MOCK_LLM_MAX_TOOL_INFRA_RETRIES',
    1,
    { min: 0, max: 5, integer: true },
  )

  const cassettePath = flagStr(flags, 'cassette', 'MOCK_LLM_CASSETTE')
  const recordUpstreamUrl = flagStr(flags, 'record-upstream', 'MOCK_LLM_RECORD_UPSTREAM')
  if (recordUpstreamUrl) {
    const parsedUrl = new URL(recordUpstreamUrl)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(
        `Invalid "--record-upstream" protocol "${parsedUrl.protocol}": only http: and https: are supported`,
      )
    }
  }
  const recordKeyEnv = flagStr(flags, 'record-api-key-env', 'MOCK_LLM_RECORD_API_KEY_ENV')
  let recordApiKey: string | undefined
  if (recordKeyEnv) {
    const envVal = process.env[recordKeyEnv]
    if (!envVal) {
      throw new Error(`Environment variable "${recordKeyEnv}" specified by --record-api-key-env is not set or empty`)
    }
    recordApiKey = envVal
  } else {
    recordApiKey = process.env.MOCK_LLM_RECORD_API_KEY
  }

  const rate429 = parseNumberFlag(flags, 'fault-429', 'MOCK_LLM_FAULT_429', 0, { min: 0, max: 1 })
  const rate503 = parseNumberFlag(flags, 'fault-503', 'MOCK_LLM_FAULT_503', 0, { min: 0, max: 1 })
  const rateMidstreamAbort = parseNumberFlag(flags, 'fault-midstream', 'MOCK_LLM_FAULT_MIDSTREAM', 0, {
    min: 0,
    max: 1,
  })
  if (rate429 + rate503 > 1) {
    throw new Error(`Invalid fault probabilities: --fault-429 (${rate429}) + --fault-503 (${rate503}) exceeds 1.0`)
  }

  const rawReasoningEffort = flagStr(flags, 'reasoning-effort', 'MOCK_LLM_REASONING_EFFORT')
  const reasoningEffort = rawReasoningEffort ? validateReasoningEffort(rawReasoningEffort) : undefined
  const rawMinReasoning = flagStr(flags, 'reasoning-min-tokens', 'MOCK_LLM_REASONING_MIN_TOKENS')
  const rawMaxReasoning = flagStr(flags, 'reasoning-max-tokens', 'MOCK_LLM_REASONING_MAX_TOKENS')
  const reasoningMinTokens =
    rawMinReasoning !== undefined
      ? parseNumberFlag(flags, 'reasoning-min-tokens', 'MOCK_LLM_REASONING_MIN_TOKENS', 0, {
          min: 0,
          max: MAX_REASONING_TOKENS_CEILING,
          integer: true,
        })
      : undefined
  const reasoningMaxTokens =
    rawMaxReasoning !== undefined
      ? parseNumberFlag(flags, 'reasoning-max-tokens', 'MOCK_LLM_REASONING_MAX_TOKENS', 0, {
          min: 0,
          max: MAX_REASONING_TOKENS_CEILING,
          integer: true,
        })
      : undefined
  if (
    reasoningMinTokens !== undefined &&
    reasoningMaxTokens !== undefined &&
    reasoningMinTokens > reasoningMaxTokens
  ) {
    throw new Error(
      `Invalid reasoning bounds: --reasoning-min-tokens (${reasoningMinTokens}) exceeds --reasoning-max-tokens (${reasoningMaxTokens})`,
    )
  }
  const reasoningConfig =
    reasoningEffort !== undefined || reasoningMinTokens !== undefined || reasoningMaxTokens !== undefined
      ? {
          ...(reasoningEffort !== undefined ? { effort: reasoningEffort } : {}),
          ...(reasoningMinTokens !== undefined ? { minTokens: reasoningMinTokens } : {}),
          ...(reasoningMaxTokens !== undefined ? { maxTokens: reasoningMaxTokens } : {}),
        }
      : undefined
  const effectiveReasoning = resolveReasoningPolicy(reasoningConfig)

  const rawRollingGc = flagStr(flags, 'rolling-gc-turns', 'MOCK_LLM_ROLLING_GC_TURNS')
  const rollingGcIntervalTurns =
    rawRollingGc !== undefined
      ? parseNumberFlag(flags, 'rolling-gc-turns', 'MOCK_LLM_ROLLING_GC_TURNS', 10, {
          min: 0,
          max: 500,
          integer: true,
        })
      : undefined
  const rawStatefulRatio = flagStr(flags, 'stateful-project-ratio', 'MOCK_LLM_STATEFUL_PROJECT_RATIO')
  const statefulProjectRatio =
    rawStatefulRatio !== undefined
      ? parseNumberFlag(flags, 'stateful-project-ratio', 'MOCK_LLM_STATEFUL_PROJECT_RATIO', 0, {
          min: 0,
          max: 1,
        })
      : undefined
  const maxRequestBytes = parseNumberFlag(
    flags,
    'max-request-bytes',
    'MOCK_LLM_MAX_REQUEST_BYTES',
    64 * 1024 * 1024,
    {
      min: 1024,
      max: 512 * 1024 * 1024,
      integer: true,
    },
  )
  let sseIntegrityMarker: boolean | undefined
  if (flags['no-sse-integrity-marker']) {
    sseIntegrityMarker = false
  } else if (flags['sse-integrity-marker'] !== undefined) {
    const rawFlag = flags['sse-integrity-marker']
    if (typeof rawFlag === 'boolean') {
      sseIntegrityMarker = rawFlag
    } else {
      const normalized = rawFlag.trim().toLowerCase()
      if (normalized === '1' || normalized === 'true' || normalized === 'yes') sseIntegrityMarker = true
      else if (normalized === '0' || normalized === 'false' || normalized === 'no') sseIntegrityMarker = false
      else {
        throw new Error(
          `Invalid "--sse-integrity-marker=${rawFlag}": expected boolean (true|false|1|0)`,
        )
      }
    }
  } else if (
    process.env.MOCK_LLM_SSE_INTEGRITY_MARKER !== undefined &&
    process.env.MOCK_LLM_SSE_INTEGRITY_MARKER.trim() !== ''
  ) {
    const rawEnv = process.env.MOCK_LLM_SSE_INTEGRITY_MARKER.trim().toLowerCase()
    if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'yes') sseIntegrityMarker = true
    else if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'no') sseIntegrityMarker = false
    else {
      throw new Error(
        `Invalid MOCK_LLM_SSE_INTEGRITY_MARKER="${process.env.MOCK_LLM_SSE_INTEGRITY_MARKER}": expected boolean (true|false|1|0)`,
      )
    }
  }

  const inst = await startMockLlmServer({
    host,
    port,
    modelId,
    ttftMs,
    tokPerSec,
    maxRequestBytes,
    ...(reasoningConfig ? { reasoning: reasoningConfig } : {}),
    selection: {
      profile,
      datasets,
      categories,
      categoryWeights,
      catalogDir,
      ...(flags['no-builtin-starter'] ? { includeBuiltinStarter: false } : {}),
    },
    sessions: {
      maxSessions,
      ttlMs,
      maxJobWaitPolls,
      toolErrorPolicy,
      maxToolInfraRetries,
      ...(flags['no-normalize-paths'] ? { normalizeContainerPaths: false } : {}),
      ...(flags['no-isolate-paths'] ? { isolateExecutablePaths: false } : {}),
      ...(rollingGcIntervalTurns !== undefined ? { rollingGcIntervalTurns } : {}),
      ...(statefulProjectRatio !== undefined ? { statefulProjectRatio } : {}),
      ...(sseIntegrityMarker !== undefined ? { sseIntegrityMarker } : {}),
    },
    faults:
      rate429 > 0 || rate503 > 0 || rateMidstreamAbort > 0
        ? { rate429, rate503, rateMidstreamAbort }
        : undefined,
    cassette: cassettePath ? { cassettePath, recordUpstreamUrl, recordApiKey } : undefined,
  })

  const activeDs = inst.catalog.datasetStatuses
    .filter((d) => d.loadedTraces > 0)
    .map((d) => `${d.metadata.id}(${d.loadedTraces})`)
    .join(', ')

  const reasoningDesc =
    effectiveReasoning.mode === 'range'
      ? `${effectiveReasoning.effortLabel} (${effectiveReasoning.minTokens}-${effectiveReasoning.maxTokens} tok)`
      : effectiveReasoning.effortLabel
  console.log(
    `[mock-llm v2] listening on http://${inst.host}:${inst.port} ` +
      `(model=${modelId}, profile=${profile}, speed=${tokPerSec} tok/s, ttft=${ttftMs}ms, reasoning=${reasoningDesc}, toolErrorPolicy=${toolErrorPolicy}(retries=${maxToolInfraRetries}), traces=${inst.catalog.traces.length}, maxSessions=${maxSessions})`,
  )
  console.log(
    `[mock-llm v2] protocols: openai-chat (/v1/chat/completions), anthropic-messages (/v1/messages), openai-responses (/v1/responses), gemini (/v1beta/models/:model:streamGenerateContent)`,
  )
  console.log(`[mock-llm v2] loaded datasets: ${activeDs}`)
  if (cassettePath) {
    console.log(
      `[mock-llm v2] cassette=${cassettePath} (${recordUpstreamUrl ? `record+replay via ${redactUrlForLog(recordUpstreamUrl)}` : 'offline replay'})`,
    )
  }

  const shutdown = async () => {
    await inst.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2)
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp()
    return
  }
  if (sub === 'serve') {
    await cmdServe(rest)
    return
  }
  if (sub === 'datasets') {
    await cmdDatasets(rest)
    return
  }
  if (sub === 'sync') {
    await cmdSync(rest)
    return
  }
  throw new Error(`Unknown command "${sub}". Run "mock-llm --help" for usage.`)
}

main().catch((err) => {
  console.error(`[mock-llm] fatal: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
