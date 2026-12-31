#!/usr/bin/env node
/**
 * CLI Entrypoint for `@dinkerlay/mock-llm`.
 *
 * Commands:
 *   mock-llm serve    [--host=0.0.0.0] [--port=4900] [--model=mock-llm-v1]
 *                     [--tok-per-sec=200] [--ttft-ms=320]
 *                     [--profile=balanced|starter|coding|non-coding|full]
 *                     [--datasets=convfinqa,scicode,swe-bench-verified,...]
 *                     [--categories=swe-repo,finance,search-synthesis,...]
 *                     [--weights=finance=0.3,swe-repo=0.2,...]
 *                     [--catalog-dir=./data/catalog]
 *                     [--cassette=./cassettes/session.jsonl]
 *                     [--record-upstream=https://api.deepseek.com/v1]
 *                     [--record-api-key-env=DEEPSEEK_API_KEY]
 *                     [--fault-429=0] [--fault-503=0] [--fault-midstream=0]
 *   mock-llm datasets [--catalog-dir=./data/catalog] [--json]
 *   mock-llm sync     [forwarded args to scripts/sync_datasets.py]
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_CATEGORIES,
  ALL_PROFILES,
  type CategoryId,
  type DatasetId,
  type ProfileId,
} from './types.js'
import {
  DATASET_REGISTRY,
  DEFAULT_CATALOG_DIR,
  parseCategoryList,
  parseCategoryWeights,
  parseDatasetList,
  ScenarioCatalog,
  validateProfile,
} from './datasets/registry.js'
import {
  MAX_REASONING_TOKENS_CEILING,
  resolveReasoningPolicy,
  validateReasoningEffort,
} from './protocols/index.js'
import { startMockLlmServer } from './server.js'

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
  console.log(`@dinkerlay/mock-llm — Selectable Multi-Domain Trace-Replay Mock LLM Server

Usage:
  mock-llm serve [options]       Start multi-protocol (OpenAI Chat/Responses, Anthropic, Gemini) Mock LLM server
  mock-llm datasets [--json]     List all selectable public datasets and local sync status
  mock-llm sync [options]        Sync & C5-verify selected public datasets into data/catalog/

Serve Options:
  --host=0.0.0.0                 Bind host (env: MOCK_LLM_HOST)
  --port=4900                    Bind port (env: MOCK_LLM_PORT)
  --model=mock-llm-v1            Model ID exposed in /v1/models (env: MOCK_LLM_MODEL)
  --tok-per-sec=200              Monotonic streaming token rate (env: MOCK_LLM_TOK_PER_SEC)
  --ttft-ms=320                  Mean time-to-first-token ms ±25% (env: MOCK_LLM_TTFT_MS)
  --reasoning-effort=short       Reasoning length preset: none|short|low|medium|high|max (env: MOCK_LLM_REASONING_EFFORT)
  --reasoning-min-tokens=N       Explicit min reasoning tokens/call 0..32000 (env: MOCK_LLM_REASONING_MIN_TOKENS)
  --reasoning-max-tokens=N       Explicit max reasoning tokens/call 0..32000 (env: MOCK_LLM_REASONING_MAX_TOKENS)
  --profile=balanced             Preset: ${ALL_PROFILES.join(' | ')} (env: MOCK_LLM_PROFILE)
  --datasets=id1,id2             Explicit selectable datasets (comma-separated or "all")
  --categories=c1,c2             Filter categories: ${ALL_CATEGORIES.join(', ')}
  --weights=cat=0.3,...          Custom sampling weights per category
  --no-builtin-starter           Disable zero-download starter gap-fill scenarios
  --catalog-dir=./data/catalog   Path to synced dataset catalog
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
  const catalog = new ScenarioCatalog({ profile: 'full', catalogDir, includeBuiltinStarter: true })

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          catalogDir,
          profiles: ALL_PROFILES,
          categories: ALL_CATEGORIES,
          datasets: catalog.datasetStatuses,
        },
        null,
        2,
      ),
    )
    return
  }

  console.log(`\nSelectable Public Datasets (catalogDir=${catalogDir})\n`)
  console.log(
    `${'DATASET ID'.padEnd(24)} ${'CATEGORY'.padEnd(17)} ${'DOMAIN'.padEnd(11)} ${'SYNCED'.padEnd(8)} ${'C5'.padEnd(5)} ${'LICENSE'.padEnd(12)} NAME`,
  )
  console.log('-'.repeat(110))
  for (const s of catalog.datasetStatuses) {
    const m = s.metadata
    const isStarter = m.id === 'builtin-starter'
    const catLabel = isStarter ? 'all-8' : m.category
    const domLabel = isStarter ? 'mixed' : m.domain
    const syncedStr = isStarter ? `${s.totalUpstream} built` : s.available ? String(s.loadedScenarios) : 'not-sync'
    const c5Str = s.available ? (s.c5Falsified ? 'PASS' : 'NO') : '-'
    console.log(
      `${m.id.padEnd(24)} ${catLabel.padEnd(17)} ${domLabel.padEnd(11)} ${syncedStr.padEnd(8)} ${c5Str.padEnd(5)} ${m.license.padEnd(12)} ${m.name}`,
    )
  }
  console.log(`\nTotal registered datasets: ${DATASET_REGISTRY.length} | Loaded scenarios ready now: ${catalog.scenarios.length}`)
  console.log(`Run "mock-llm sync --datasets=convfinqa,scicode,bigcodebench,design2code" to download & C5-verify any subset.\n`)
}

async function cmdSync(argv: readonly string[]): Promise<void> {
  const fs = await import('node:fs')
  const candidates = [
    path.resolve(__dirname, '../scripts/sync_datasets.py'),
    path.resolve(__dirname, '../../scripts/sync_datasets.py'),
    path.resolve(process.cwd(), 'scripts/sync_datasets.py'),
  ]
  const resolved = candidates.find((p) => fs.existsSync(p))
  if (!resolved) {
    throw new Error(`Could not locate scripts/sync_datasets.py (searched: ${candidates.join(', ')})`)
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('python3', [resolved, ...argv], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`sync_datasets.py exited with code ${code}`))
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
  const datasets: DatasetId[] | undefined = rawDatasets ? parseDatasetList(rawDatasets) : undefined

  const rawCategories = flagStr(flags, 'categories', 'MOCK_LLM_CATEGORIES')
  const categories: CategoryId[] | undefined = rawCategories ? parseCategoryList(rawCategories) : undefined

  const rawWeights = flagStr(flags, 'weights', 'MOCK_LLM_WEIGHTS')
  const categoryWeights = rawWeights ? parseCategoryWeights(rawWeights) : undefined

  const cassettePath = flagStr(flags, 'cassette', 'MOCK_LLM_CASSETTE')
  const recordUpstreamUrl = flagStr(flags, 'record-upstream', 'MOCK_LLM_RECORD_UPSTREAM')
  if (recordUpstreamUrl) {
    const parsedUrl = new URL(recordUpstreamUrl)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Invalid "--record-upstream" protocol "${parsedUrl.protocol}": only http: and https: are supported`)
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
  const rateMidstreamAbort = parseNumberFlag(flags, 'fault-midstream', 'MOCK_LLM_FAULT_MIDSTREAM', 0, { min: 0, max: 1 })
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

  const inst = await startMockLlmServer({
    host,
    port,
    modelId,
    ttftMs,
    tokPerSec,
    ...(reasoningConfig ? { reasoning: reasoningConfig } : {}),
    selection: {
      profile,
      datasets,
      categories,
      categoryWeights,
      catalogDir,
      ...(flags['no-builtin-starter'] ? { includeBuiltinStarter: false } : {}),
    },
    faults:
      rate429 > 0 || rate503 > 0 || rateMidstreamAbort > 0
        ? { rate429, rate503, rateMidstreamAbort }
        : undefined,
    cassette: cassettePath
      ? { cassettePath, recordUpstreamUrl, recordApiKey }
      : undefined,
  })

  const activeDs = inst.catalog.datasetStatuses
    .filter((d) => d.loadedScenarios > 0)
    .map((d) => `${d.metadata.id}(${d.loadedScenarios})`)
    .join(', ')

  const reasoningDesc =
    effectiveReasoning.mode === 'range'
      ? `${effectiveReasoning.effortLabel} (${effectiveReasoning.minTokens}-${effectiveReasoning.maxTokens} tok)`
      : effectiveReasoning.effortLabel
  console.log(
    `[mock-llm] listening on http://${inst.host}:${inst.port} ` +
      `(model=${modelId}, profile=${profile}, speed=${tokPerSec} tok/s, ttft=${ttftMs}ms, reasoning=${reasoningDesc}, scenarios=${inst.catalog.scenarios.length})`,
  )
  console.log(
    `[mock-llm] protocols: openai-chat (/v1/chat/completions), anthropic-messages (/v1/messages), openai-responses (/v1/responses), gemini (/v1beta/models/:model:streamGenerateContent)`,
  )
  console.log(`[mock-llm] loaded datasets: ${activeDs}`)
  if (cassettePath) {
    console.log(
      `[mock-llm] cassette=${cassettePath} (${recordUpstreamUrl ? `record+replay via ${redactUrlForLog(recordUpstreamUrl)}` : 'offline replay'})`,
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
