/**
 * Native DSH Trace Catalog Loader & Traffic-Mix Weighted Sampler (`@dinkerlay/mock-llm` v2).
 *
 * Loads normalized `NativeTrace` `.jsonl.gz` files (or zero-download built-in starter traces),
 * maintains O(1) lookup maps, and samples traces using configurable 7-category traffic-mix
 * weights so raw upstream row-count skew never distorts load testing.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  ALL_DEPTH_TIERS,
  ALL_SCENARIO_CATEGORIES,
  classifyDepthTier,
  type CatalogDurationSummary,
  type DatasetRuntimeStatus,
  type DepthTier,
  type DurationPercentiles,
  type NativeTrace,
  type ProfileId,
  type SampledTracePlan,
  type SampledTraceTurn,
  type ScenarioCategoryId,
  type TraceCatalogManifest,
  type TraceDatasetId,
  type TraceDescriptor,
  type TraceDurationEstimate,
  type TraceSelectionOptions,
  type TraceStep,
  type TraceTimingParams,
  type TraceToolCall,
} from '../types.js'
import { CHARS_PER_TOKEN } from '../protocols/pacer.js'
import { resolveReasoningPolicy } from '../protocols/reasoning.js'
import { buildBuiltinStarterTraces } from './builtin-starter.js'
import { buildBuiltinExecutableTraces } from './executable-engine.js'
import {
  DEFAULT_CATEGORY_WEIGHTS,
  MIT_TIER_DATASET_IDS,
  TRACE_DATASET_BY_ID,
  TRACE_DATASET_REGISTRY,
} from './registry.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function findPackageRoot(startDir: string): string {
  let cur = startDir
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return path.resolve(startDir, '../..')
}

export const DEFAULT_CATALOG_DIR = path.join(findPackageRoot(__dirname), 'data', 'catalog')

export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = arr[i]!
    arr[i] = arr[j]!
    arr[j] = tmp
  }
  return arr
}

function resolveContainedCatalogFile(catalogDir: string, relFile: string): string {
  if (path.isAbsolute(relFile)) {
    throw new Error(`Manifest dataFile "${relFile}" must be a relative path inside catalogDir`)
  }
  const base = path.resolve(catalogDir)
  const resolved = path.resolve(base, relFile)
  const rel = path.relative(base, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Manifest dataFile "${relFile}" escapes catalogDir "${base}"`)
  }
  return resolved
}

function loadManifest(catalogDir: string): TraceCatalogManifest | null {
  const manifestPath = path.join(catalogDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return null
  const raw = fs.readFileSync(manifestPath, 'utf8')
  const parsed = JSON.parse(raw) as Partial<TraceCatalogManifest>
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 2 || !parsed.datasets) {
    return null
  }
  return parsed as TraceCatalogManifest
}

function validateTraceRecord(raw: unknown): NativeTrace | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== 2) return null
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0) return null
  if (typeof rec.datasetId !== 'string' || !TRACE_DATASET_BY_ID.has(rec.datasetId as TraceDatasetId)) return null
  if (
    typeof rec.category !== 'string' ||
    !(ALL_SCENARIO_CATEGORIES as readonly string[]).includes(rec.category)
  ) {
    return null
  }
  if (!Array.isArray(rec.steps) || rec.steps.length === 0) return null

  const cleanSteps: TraceStep[] = []
  const toolSet = new Set<string>()
  for (const rawStep of rec.steps) {
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue
    const s = rawStep as Record<string, unknown>
    const reasoning = typeof s.reasoning === 'string' ? s.reasoning : ''
    const content = typeof s.content === 'string' ? s.content : ''
    const rawTcs = Array.isArray(s.toolCalls) ? s.toolCalls : []
    const toolCalls: TraceToolCall[] = []
    for (const rawTc of rawTcs) {
      if (!rawTc || typeof rawTc !== 'object') continue
      const tcObj = rawTc as Record<string, unknown>
      const name = typeof tcObj.name === 'string' ? tcObj.name.trim() : ''
      if (!name) continue
      const argsStr =
        typeof tcObj.arguments === 'string'
          ? tcObj.arguments
          : tcObj.arguments && typeof tcObj.arguments === 'object'
            ? JSON.stringify(tcObj.arguments)
            : '{}'
      toolCalls.push({ name, arguments: argsStr })
      toolSet.add(name)
    }
    if (!reasoning && !content && toolCalls.length === 0) continue
    const rawFinish = s.finishReason
    const finishReason: TraceStep['finishReason'] =
      rawFinish === 'stop' || rawFinish === 'tool_calls' || rawFinish === 'length'
        ? rawFinish
        : toolCalls.length > 0
          ? 'tool_calls'
          : 'stop'
    const usageRaw = s.usage as Record<string, unknown> | undefined
    const usage =
      usageRaw && typeof usageRaw === 'object'
        ? {
            ...(typeof usageRaw.promptTokens === 'number' && Number.isFinite(usageRaw.promptTokens)
              ? { promptTokens: Math.max(0, Math.round(usageRaw.promptTokens)) }
              : {}),
            ...(typeof usageRaw.completionTokens === 'number' && Number.isFinite(usageRaw.completionTokens)
              ? { completionTokens: Math.max(0, Math.round(usageRaw.completionTokens)) }
              : {}),
          }
        : undefined
    cleanSteps.push({
      reasoning,
      content,
      toolCalls,
      finishReason,
      ...(usage && (usage.promptTokens !== undefined || usage.completionTokens !== undefined) ? { usage } : {}),
    })
  }
  if (cleanSteps.length === 0) return null

  const depthTier: DepthTier =
    typeof rec.depthTier === 'string' && (ALL_DEPTH_TIERS as readonly string[]).includes(rec.depthTier)
      ? (rec.depthTier as DepthTier)
      : classifyDepthTier(cleanSteps.length)

  return {
    schemaVersion: 2,
    id: rec.id.trim(),
    taskId: typeof rec.taskId === 'string' && rec.taskId.trim() ? rec.taskId.trim() : rec.id.trim(),
    datasetId: rec.datasetId as TraceDatasetId,
    category: rec.category as ScenarioCategoryId,
    depthTier,
    license: typeof rec.license === 'string' && rec.license ? rec.license : 'Unknown',
    title: typeof rec.title === 'string' && rec.title ? rec.title : rec.id.trim(),
    sourceUrl: typeof rec.sourceUrl === 'string' ? rec.sourceUrl : '',
    ...(typeof rec.sourceModel === 'string' && rec.sourceModel ? { sourceModel: rec.sourceModel } : {}),
    initialPrompt: typeof rec.initialPrompt === 'string' ? rec.initialPrompt : '',
    steps: cleanSteps,
    toolNames: [...toolSet].sort(),
    ...(typeof rec.totalTokens === 'number' && Number.isFinite(rec.totalTokens)
      ? { totalTokens: Math.max(0, Math.round(rec.totalTokens)) }
      : {}),
  }
}

function readTraceJsonlFile(filePath: string): NativeTrace[] {
  const buf = fs.readFileSync(filePath)
  const text = filePath.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8')
  const out: NativeTrace[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const valid = validateTraceRecord(parsed)
      if (valid) out.push(valid)
    } catch {
      // Skip malformed line defensively (sync tool already validates on write)
    }
  }
  return out
}

function resolveProfileCategories(
  profile: ProfileId,
  explicitCategories?: readonly ScenarioCategoryId[],
): Set<ScenarioCategoryId> {
  if (explicitCategories && explicitCategories.length > 0) {
    return new Set(explicitCategories)
  }
  if (profile === 'coding') {
    return new Set<ScenarioCategoryId>(['coding-terminal', 'tool-orchestration'])
  }
  if (profile === 'non-coding') {
    return new Set<ScenarioCategoryId>([
      'workplace-office',
      'writing-content',
      'finance-docs',
      'search-swarm',
      'social-safety',
    ])
  }
  return new Set<ScenarioCategoryId>(ALL_SCENARIO_CATEGORIES)
}

function resolveEnabledDatasets(
  profile: ProfileId,
  explicitDatasets?: readonly TraceDatasetId[],
  explicitCategories?: readonly ScenarioCategoryId[],
): Set<TraceDatasetId> {
  if (explicitDatasets && explicitDatasets.length > 0) {
    return new Set(explicitDatasets)
  }
  if (profile === 'starter') {
    return new Set<TraceDatasetId>(['builtin-starter'])
  }
  if (profile === 'executable' || profile === 'stress-exec') {
    return new Set<TraceDatasetId>(['sandbox-executable'])
  }
  const allowedCats = resolveProfileCategories(profile, explicitCategories)
  if (profile === 'mit') {
    const out = new Set<TraceDatasetId>()
    for (const id of MIT_TIER_DATASET_IDS) {
      const meta = TRACE_DATASET_BY_ID.get(id)!
      if (meta.categories.some((c) => allowedCats.has(c))) out.add(id)
    }
    return out
  }
  const out = new Set<TraceDatasetId>()
  for (const d of TRACE_DATASET_REGISTRY) {
    if (d.id === 'builtin-starter') continue
    if (d.categories.some((c) => allowedCats.has(c)) && (profile === 'full' || d.defaultSelected)) {
      out.add(d.id)
    }
  }
  return out
}

function resolveEnabledCategories(
  profile: ProfileId,
  explicitDatasets?: readonly TraceDatasetId[],
  explicitCategories?: readonly ScenarioCategoryId[],
): Set<ScenarioCategoryId> {
  const baseCats = resolveProfileCategories(profile, explicitCategories)
  if (!explicitDatasets || explicitDatasets.length === 0) {
    return baseCats
  }
  const dsCats = new Set<ScenarioCategoryId>()
  for (const id of explicitDatasets) {
    const meta = TRACE_DATASET_BY_ID.get(id)
    if (!meta) continue
    for (const c of meta.categories) {
      if (baseCats.has(c)) dsCats.add(c)
    }
  }
  return dsCats
}

interface StaticTraceMetrics {
  readonly stepCount: number
  readonly toolCallCount: number
  readonly reasoningChars: number
  readonly nonReasoningChars: number
  readonly estToolSec: number
}

const staticTraceMetricsCache = new WeakMap<NativeTrace, StaticTraceMetrics>()

function getStaticTraceMetrics(tr: NativeTrace): StaticTraceMetrics {
  const cached = staticTraceMetricsCache.get(tr)
  if (cached) return cached
  let toolCallCount = 0
  let reasoningChars = 0
  let nonReasoningChars = 0
  let estToolSec = 0
  for (const st of tr.steps) {
    reasoningChars += st.reasoning.length
    nonReasoningChars += st.content.length
    for (const tc of st.toolCalls) {
      toolCallCount += 1
      nonReasoningChars += tc.name.length + tc.arguments.length
      if (tc.name === 'bash') estToolSec += 0.5
      else if (tc.name === 'job_output') estToolSec += 1.0
      else estToolSec += 0.08
    }
  }
  const metrics: StaticTraceMetrics = {
    stepCount: tr.steps.length,
    toolCallCount,
    reasoningChars,
    nonReasoningChars,
    estToolSec,
  }
  staticTraceMetricsCache.set(tr, metrics)
  return metrics
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function resolveTimingParams(timing?: TraceTimingParams): { tokPerSec: number; ttftMs: number } {
  const tokPerSec =
    timing?.tokPerSec !== undefined && Number.isFinite(timing.tokPerSec) && timing.tokPerSec >= 0
      ? timing.tokPerSec
      : 200
  const ttftMs =
    timing?.ttftMs !== undefined && Number.isFinite(timing.ttftMs) && timing.ttftMs >= 0 ? timing.ttftMs : 320
  return { tokPerSec, ttftMs }
}

/**
 * Estimates single-session baseline duration for a native DSH trace at the given
 * `(tokPerSec, ttftMs, reasoning)` pacing parameters using the exact `MonotonicTokenPacer` math:
 *  - `estimatedPureLlmSec`: absolute physical floor assuming 0s tool execution overhead
 *  - `estimatedIdleSec`: realistic idle E2E baseline (+0.15s/step framework round-trip + per-tool idle execution)
 */
export function estimateTraceDuration(tr: NativeTrace, timing?: TraceTimingParams): TraceDurationEstimate {
  const { tokPerSec, ttftMs } = resolveTimingParams(timing)
  const m = getStaticTraceMetrics(tr)
  const reasoningPolicy = resolveReasoningPolicy(timing?.reasoning)
  let effectiveReasoningChars = m.reasoningChars
  if (reasoningPolicy.mode === 'none') {
    effectiveReasoningChars = 0
  } else if (reasoningPolicy.mode === 'range') {
    const avgReasoningTokensPerStep = (reasoningPolicy.minTokens + reasoningPolicy.maxTokens) / 2
    effectiveReasoningChars = m.stepCount * avgReasoningTokensPerStep * CHARS_PER_TOKEN
  }
  const effectiveTotalChars = m.nonReasoningChars + effectiveReasoningChars
  const estimatedOutputTokens = Math.max(1, Math.round(effectiveTotalChars / CHARS_PER_TOKEN))
  const pureLlmSec =
    m.stepCount * (ttftMs / 1000) + (tokPerSec > 0 ? effectiveTotalChars / CHARS_PER_TOKEN / tokPerSec : 0)
  const idleSec = pureLlmSec + m.stepCount * 0.15 + m.estToolSec
  return {
    stepCount: m.stepCount,
    toolCallCount: m.toolCallCount,
    estimatedOutputTokens,
    estimatedPureLlmSec: round1(pureLlmSec),
    estimatedIdleSec: round1(idleSec),
  }
}

function computePercentiles(values: readonly number[]): DurationPercentiles {
  if (values.length === 0) {
    return { min: 0, p25: 0, p50: 0, p75: 0, p90: 0, p95: 0, p99: 0, max: 0, avg: 0 }
  }
  const s = [...values].sort((a, b) => a - b)
  const at = (p: number) => round1(s[Math.min(s.length - 1, Math.floor(s.length * p))]!)
  const avg = round1(s.reduce((a, b) => a + b, 0) / s.length)
  return {
    min: round1(s[0]!),
    p25: at(0.25),
    p50: at(0.5),
    p75: at(0.75),
    p90: at(0.9),
    p95: at(0.95),
    p99: at(0.99),
    max: round1(s[s.length - 1]!),
    avg,
  }
}

const DURATION_THRESHOLDS_SEC = [60, 180, 300, 480, 660, 900, 1200, 1800, 2400] as const
export const MAX_CHAIN_TURNS = 500

export class TraceCatalog {
  readonly profile: ProfileId
  readonly catalogDir: string
  readonly manifest: TraceCatalogManifest | null
  readonly traces: readonly NativeTrace[]
  readonly byId: ReadonlyMap<string, NativeTrace>
  readonly byDataset: ReadonlyMap<TraceDatasetId, readonly NativeTrace[]>
  readonly byCategory: ReadonlyMap<ScenarioCategoryId, readonly NativeTrace[]>
  readonly byDepth: ReadonlyMap<DepthTier, readonly NativeTrace[]>
  readonly datasetStatuses: readonly DatasetRuntimeStatus[]
  readonly effectiveWeights: Readonly<Record<ScenarioCategoryId, number>>

  private readonly weightedDecks = new Map<ScenarioCategoryId, { items: NativeTrace[]; cursor: number }>()
  private readonly cumulativeWeights: ReadonlyArray<{ readonly cat: ScenarioCategoryId; readonly hi: number }>

  constructor(options: TraceSelectionOptions = {}) {
    this.profile = options.profile ?? 'balanced'
    this.catalogDir = options.catalogDir ?? DEFAULT_CATALOG_DIR
    this.manifest = loadManifest(this.catalogDir)

    const hasExplicitDatasets = Boolean(options.datasets && options.datasets.length > 0)
    const enabledDatasets = resolveEnabledDatasets(this.profile, options.datasets, options.categories)
    const enabledCategories = resolveEnabledCategories(this.profile, options.datasets, options.categories)

    const allLoaded: NativeTrace[] = []
    const datasetLoadedCounts = new Map<TraceDatasetId, number>()
    const datasetUniqueTasks = new Map<TraceDatasetId, Set<string>>()
    const datasetDepthCounts = new Map<TraceDatasetId, Record<DepthTier, number>>()
    const datasetAvailable = new Map<TraceDatasetId, boolean>()

    const recordLoaded = (tr: NativeTrace) => {
      allLoaded.push(tr)
      datasetLoadedCounts.set(tr.datasetId, (datasetLoadedCounts.get(tr.datasetId) ?? 0) + 1)
      let taskSet = datasetUniqueTasks.get(tr.datasetId)
      if (!taskSet) {
        taskSet = new Set<string>()
        datasetUniqueTasks.set(tr.datasetId, taskSet)
      }
      taskSet.add(tr.taskId)
      let dc = datasetDepthCounts.get(tr.datasetId)
      if (!dc) {
        dc = { short: 0, medium: 0, long: 0 }
        datasetDepthCounts.set(tr.datasetId, dc)
      }
      dc[tr.depthTier]++
    }

    // 1. Load synced native DSH trace datasets from disk when present & selected
    for (const meta of TRACE_DATASET_REGISTRY) {
      if (meta.id === 'builtin-starter') continue
      const summary = this.manifest?.datasets?.[meta.id]
      const dataPath = summary?.dataFile
        ? resolveContainedCatalogFile(this.catalogDir, summary.dataFile)
        : path.join(this.catalogDir, `${meta.id}.jsonl.gz`)
      const fileExists = fs.existsSync(dataPath)
      const isBuiltinExecutable = meta.id === 'sandbox-executable'
      datasetAvailable.set(
        meta.id,
        isBuiltinExecutable ? true : fileExists && (summary ? summary.ingestedCount > 0 : true),
      )

      if (!enabledDatasets.has(meta.id) || !meta.categories.some((c) => enabledCategories.has(c))) {
        continue
      }

      if (isBuiltinExecutable && (this.profile === 'stress-exec' || !fileExists)) {
        for (const tr of buildBuiltinExecutableTraces()) {
          if (!enabledCategories.has(tr.category)) continue
          recordLoaded(tr)
        }
        continue
      }

      if (!fileExists) continue
      const loaded = readTraceJsonlFile(dataPath)
      for (const tr of loaded) {
        if (!enabledCategories.has(tr.category)) continue
        recordLoaded(tr)
      }
    }

    // 2. Zero-download built-in starter native DSH traces:
    //    Explicitly included when `builtin-starter` is selected or `profile === 'starter'`.
    //    Automatically gap-fills missing categories when `--datasets` was NOT explicitly pinned.
    datasetAvailable.set('builtin-starter', true)
    const starterTraces = buildBuiltinStarterTraces()
    const categoriesWithSynced = new Set(allLoaded.map((t) => t.category))
    const includeStarterExplicit = enabledDatasets.has('builtin-starter') || this.profile === 'starter'
    const allowStarterFallback =
      options.includeBuiltinStarter === true
        ? true
        : options.includeBuiltinStarter === false
          ? false
          : !hasExplicitDatasets

    for (const tr of starterTraces) {
      if (!enabledCategories.has(tr.category)) continue
      if (includeStarterExplicit || (allowStarterFallback && !categoriesWithSynced.has(tr.category))) {
        recordLoaded(tr)
      }
    }

    if (allLoaded.length === 0) {
      throw new Error(
        `No native DSH traces loaded for selection (profile=${this.profile}, datasets=${[...enabledDatasets].join(',')}, categories=${[...enabledCategories].join(',')}). ` +
          `Run "mock-llm sync --tier=mit" first or include "builtin-starter".`,
      )
    }

    this.traces = allLoaded
    const byId = new Map<string, NativeTrace>()
    const byDatasetMut = new Map<TraceDatasetId, NativeTrace[]>()
    const byCategoryMut = new Map<ScenarioCategoryId, NativeTrace[]>()
    const byDepthMut = new Map<DepthTier, NativeTrace[]>([
      ['short', []],
      ['medium', []],
      ['long', []],
    ])
    for (const tr of allLoaded) {
      byId.set(tr.id, tr)
      const dsArr = byDatasetMut.get(tr.datasetId) ?? []
      dsArr.push(tr)
      byDatasetMut.set(tr.datasetId, dsArr)
      const catArr = byCategoryMut.get(tr.category) ?? []
      catArr.push(tr)
      byCategoryMut.set(tr.category, catArr)
      byDepthMut.get(tr.depthTier)!.push(tr)
    }
    this.byId = byId
    this.byDataset = byDatasetMut
    this.byCategory = byCategoryMut
    this.byDepth = byDepthMut

    // Runtime dataset status table for GET /v1/datasets
    this.datasetStatuses = TRACE_DATASET_REGISTRY.map((meta) => {
      const summary = this.manifest?.datasets?.[meta.id]
      const loaded = datasetLoadedCounts.get(meta.id) ?? 0
      const enabled =
        meta.id === 'builtin-starter'
          ? loaded > 0
          : enabledDatasets.has(meta.id) && meta.categories.some((c) => enabledCategories.has(c))
      const dc = datasetDepthCounts.get(meta.id) ??
        summary?.depthCounts ?? { short: 0, medium: 0, long: 0 }
      return {
        metadata: meta,
        available: datasetAvailable.get(meta.id) ?? false,
        enabled,
        loadedTraces: loaded,
        uniqueTasks:
          meta.id === 'builtin-starter'
            ? (datasetUniqueTasks.get(meta.id)?.size ?? starterTraces.length)
            : (datasetUniqueTasks.get(meta.id)?.size ?? summary?.uniqueTasks ?? 0),
        totalUpstream:
          meta.id === 'builtin-starter'
            ? starterTraces.length
            : (summary?.totalUpstream ?? meta.approxTraceCount),
        skippedCount: summary?.skippedCount ?? 0,
        depthCounts: { ...dc },
        syncError: summary?.error,
      }
    })

    // Normalize effective traffic-mix weights across active categories
    const rawWeights: Record<ScenarioCategoryId, number> = { ...DEFAULT_CATEGORY_WEIGHTS }
    if (options.categoryWeights) {
      for (const [k, v] of Object.entries(options.categoryWeights)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          rawWeights[k as ScenarioCategoryId] = v
        }
      }
    }
    const activeCats = ALL_SCENARIO_CATEGORIES.filter((c) => (this.byCategory.get(c)?.length ?? 0) > 0)
    const weightSum = activeCats.reduce((acc, c) => acc + (rawWeights[c] || 0), 0)
    const normalized = {} as Record<ScenarioCategoryId, number>
    const cum: Array<{ cat: ScenarioCategoryId; hi: number }> = []
    let acc = 0
    for (const c of ALL_SCENARIO_CATEGORIES) {
      if (!activeCats.includes(c)) {
        normalized[c] = 0
      } else if (weightSum > 0) {
        const w = (rawWeights[c] || 0) / weightSum
        normalized[c] = Math.round(w * 10000) / 10000
        if (w > 0) {
          acc += w
          cum.push({ cat: c, hi: acc })
        }
      } else {
        // Uniform fallback if caller explicitly zeroed all active weights
        const w = 1 / activeCats.length
        normalized[c] = Math.round(w * 10000) / 10000
        acc += w
        cum.push({ cat: c, hi: acc })
      }
    }
    if (cum.length > 0) {
      cum[cum.length - 1] = { cat: cum[cum.length - 1]!.cat, hi: 1.0 }
    }
    this.effectiveWeights = normalized
    this.cumulativeWeights = cum

    // Initialize rotating decks for O(1) runtime weighted draws
    const initRng = createMulberry32(20261231)
    for (const { cat } of cum) {
      const items = this.byCategory.get(cat) ?? []
      if (items.length > 0) {
        this.weightedDecks.set(cat, { items: shuffleWithRng(items, initRng), cursor: 0 })
      }
    }
  }

  getTrace(id: string): NativeTrace | undefined {
    const exact = this.byId.get(id)
    if (exact) return exact
    for (const tr of this.traces) {
      if (tr.taskId === id) return tr
    }
    return undefined
  }

  /**
   * O(1) Traffic-Mix Weighted Draw for live incoming sessions.
   * Respects `effectiveWeights` across all 7 categories and rotates shuffled decks per category.
   */
  drawWeightedTrace(
    rng: () => number,
    opts?: {
      readonly excludeTraceId?: string
      readonly requireTools?: boolean
      readonly depthTier?: DepthTier
      readonly predicate?: (tr: NativeTrace) => boolean
    },
  ): NativeTrace {
    const pickCategory = (): ScenarioCategoryId => {
      if (this.cumulativeWeights.length === 0) {
        return this.traces[0]!.category
      }
      const r = rng()
      for (const entry of this.cumulativeWeights) {
        if (r <= entry.hi) return entry.cat
      }
      return this.cumulativeWeights[this.cumulativeWeights.length - 1]!.cat
    }

    const matchesOpts = (tr: NativeTrace): boolean => {
      if (opts?.excludeTraceId && tr.id === opts.excludeTraceId && this.traces.length > 1) return false
      if (opts?.depthTier && tr.depthTier !== opts.depthTier) return false
      if (opts?.requireTools && tr.toolNames.length === 0) return false
      if (opts?.predicate && !opts.predicate(tr)) return false
      return true
    }

    for (let attempt = 0; attempt < 24; attempt++) {
      const cat = pickCategory()
      const deck = this.weightedDecks.get(cat)
      if (!deck || deck.items.length === 0) continue
      const deckLen = deck.items.length
      // Scan within chosen category deck first to preserve exact category traffic-mix weights
      for (let probe = 0; probe < Math.min(deckLen, 8); probe++) {
        if (deck.cursor >= deck.items.length) {
          deck.items = shuffleWithRng(deck.items, rng)
          deck.cursor = 0
        }
        const candidate = deck.items[deck.cursor++]!
        if (matchesOpts(candidate)) return candidate
      }
    }

    // Fallback linear scan respecting constraints
    for (const tr of this.traces) {
      if (matchesOpts(tr)) return tr
    }
    return this.traces[Math.floor(rng() * this.traces.length)]!
  }

  toDescriptor(tr: NativeTrace, timing?: TraceTimingParams): TraceDescriptor {
    const est = estimateTraceDuration(tr, timing)
    return {
      id: tr.id,
      taskId: tr.taskId,
      datasetId: tr.datasetId,
      category: tr.category,
      depthTier: tr.depthTier,
      license: tr.license,
      title: tr.title,
      sourceUrl: tr.sourceUrl,
      ...(tr.sourceModel ? { sourceModel: tr.sourceModel } : {}),
      stepCount: est.stepCount,
      toolCallCount: est.toolCallCount,
      toolNames: tr.toolNames,
      ...(tr.totalTokens !== undefined ? { totalTokens: tr.totalTokens } : {}),
      estimatedOutputTokens: est.estimatedOutputTokens,
      estimatedPureLlmSec: est.estimatedPureLlmSec,
      estimatedIdleSec: est.estimatedIdleSec,
    }
  }

  getDurationSummary(timing?: TraceTimingParams): CatalogDurationSummary {
    const { tokPerSec, ttftMs } = resolveTimingParams(timing)
    const estimates = this.traces.map((tr) => ({
      tr,
      est: estimateTraceDuration(tr, { tokPerSec, ttftMs, reasoning: timing?.reasoning }),
    }))

    const stepsArr = estimates.map((e) => e.est.stepCount)
    const toolsArr = estimates.map((e) => e.est.toolCallCount)
    const tokArr = estimates.map((e) => e.est.estimatedOutputTokens)
    const llmArr = estimates.map((e) => e.est.estimatedPureLlmSec)
    const idleArr = estimates.map((e) => e.est.estimatedIdleSec)

    const withinThresholds = DURATION_THRESHOLDS_SEC.map((maxSec) => ({
      maxSec,
      pureLlmCount: estimates.filter((e) => e.est.estimatedPureLlmSec <= maxSec).length,
      idealIdleCount: estimates.filter((e) => e.est.estimatedIdleSec <= maxSec).length,
    }))

    const byDepthTier = {} as Record<
      DepthTier,
      { readonly count: number; readonly p50IdleSec: number; readonly p95IdleSec: number; readonly maxIdleSec: number }
    >
    for (const tier of ALL_DEPTH_TIERS) {
      const sub = estimates.filter((e) => e.tr.depthTier === tier).map((e) => e.est.estimatedIdleSec)
      const p = computePercentiles(sub)
      byDepthTier[tier] = { count: sub.length, p50IdleSec: p.p50, p95IdleSec: p.p95, maxIdleSec: p.max }
    }

    const byDataset: Record<
      string,
      {
        readonly count: number
        readonly p50Steps: number
        readonly maxSteps: number
        readonly p50IdleSec: number
        readonly p95IdleSec: number
        readonly maxIdleSec: number
      }
    > = {}
    const dsGroups = new Map<string, Array<{ steps: number; idle: number }>>()
    for (const e of estimates) {
      let arr = dsGroups.get(e.tr.datasetId)
      if (!arr) {
        arr = []
        dsGroups.set(e.tr.datasetId, arr)
      }
      arr.push({ steps: e.est.stepCount, idle: e.est.estimatedIdleSec })
    }
    for (const [ds, arr] of [...dsGroups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const sp = computePercentiles(arr.map((x) => x.steps))
      const ip = computePercentiles(arr.map((x) => x.idle))
      byDataset[ds] = {
        count: arr.length,
        p50Steps: sp.p50,
        maxSteps: sp.max,
        p50IdleSec: ip.p50,
        p95IdleSec: ip.p95,
        maxIdleSec: ip.max,
      }
    }

    return {
      totalTraces: this.traces.length,
      tokPerSec,
      ttftMs,
      steps: computePercentiles(stepsArr),
      toolCalls: computePercentiles(toolsArr),
      outputTokens: computePercentiles(tokArr),
      pureLlmSec: computePercentiles(llmArr),
      idealIdleSec: computePercentiles(idleArr),
      withinThresholds,
      byDepthTier,
      byDataset,
    }
  }

  listDescriptors(filter?: {
    datasetId?: TraceDatasetId
    datasetIds?: readonly TraceDatasetId[]
    category?: ScenarioCategoryId
    categories?: readonly ScenarioCategoryId[]
    depthTier?: DepthTier
    minEstimatedIdleSec?: number
    maxEstimatedIdleSec?: number
    timing?: TraceTimingParams
    offset?: number
    limit?: number
  }): { total: number; items: TraceDescriptor[] } {
    let list = this.traces
    if (filter?.datasetIds && filter.datasetIds.length > 0) {
      const dsSet = new Set(filter.datasetIds)
      list = list.filter((t) => dsSet.has(t.datasetId))
    } else if (filter?.datasetId) {
      list = list.filter((t) => t.datasetId === filter.datasetId)
    }
    if (filter?.categories && filter.categories.length > 0) {
      const catSet = new Set(filter.categories)
      list = list.filter((t) => catSet.has(t.category))
    } else if (filter?.category) {
      list = list.filter((t) => t.category === filter.category)
    }
    if (filter?.depthTier) {
      list = list.filter((t) => t.depthTier === filter.depthTier)
    }
    if (filter?.minEstimatedIdleSec !== undefined || filter?.maxEstimatedIdleSec !== undefined) {
      const minIdle = filter.minEstimatedIdleSec ?? 0
      const maxIdle = filter.maxEstimatedIdleSec ?? Number.POSITIVE_INFINITY
      list = list.filter((t) => {
        const est = estimateTraceDuration(t, filter.timing)
        return est.estimatedIdleSec >= minIdle && est.estimatedIdleSec <= maxIdle
      })
    }
    const offset = Math.max(0, Number.isFinite(filter?.offset) ? Math.floor(filter!.offset!) : 0)
    const limit = Math.max(1, Math.min(2000, Number.isFinite(filter?.limit) ? Math.floor(filter!.limit!) : 200))
    return {
      total: list.length,
      items: list.slice(offset, offset + limit).map((t) => this.toDescriptor(t, filter?.timing)),
    }
  }

  /**
   * Deterministic traffic-mix sampler for external load drivers.
   * Supports `chainTurns` (1..500) to compose realistic multi-turn and long-horizon user sessions
   * from real DSH traces, optional `minEstimatedIdleSec` / `maxEstimatedIdleSec` duration pool
   * filters, and returns exact per-turn / per-plan baseline duration estimates for adaptive timeout scheduling.
   */
  samplePlans(params: {
    count: number
    seed?: number
    mode?: 'weighted' | 'drain-all'
    categories?: readonly ScenarioCategoryId[]
    datasets?: readonly TraceDatasetId[]
    depthTier?: DepthTier
    minEstimatedIdleSec?: number
    maxEstimatedIdleSec?: number
    timing?: TraceTimingParams
    chainTurns?: number
    multiTurnRatio?: number
    userTag?: string
  }): SampledTracePlan[] {
    const rng = createMulberry32(params.seed ?? 20261231)
    const mode = params.mode ?? 'weighted'
    const count = Math.max(1, Math.min(10_000, params.count))
    const maxChainTurns = Math.max(1, Math.min(MAX_CHAIN_TURNS, Math.floor(params.chainTurns ?? 1)))
    const multiTurnRatio =
      params.multiTurnRatio !== undefined ? Math.max(0, Math.min(1, params.multiTurnRatio)) : undefined
    const userTag = params.userTag ?? 'bench'

    const catFilter = params.categories && params.categories.length > 0 ? new Set(params.categories) : null
    const dsFilter = params.datasets && params.datasets.length > 0 ? new Set(params.datasets) : null
    const minIdle = params.minEstimatedIdleSec
    const maxIdle = params.maxEstimatedIdleSec
    if (minIdle !== undefined && maxIdle !== undefined && minIdle > maxIdle) {
      throw new Error(`Invalid duration range: minEstimatedIdleSec (${minIdle}) > maxEstimatedIdleSec (${maxIdle})`)
    }

    const pool = this.traces.filter((t) => {
      if (catFilter && !catFilter.has(t.category)) return false
      if (dsFilter && !dsFilter.has(t.datasetId)) return false
      if (params.depthTier && t.depthTier !== params.depthTier) return false
      if (minIdle !== undefined || maxIdle !== undefined) {
        const est = estimateTraceDuration(t, params.timing)
        if (minIdle !== undefined && est.estimatedIdleSec < minIdle) return false
        if (maxIdle !== undefined && est.estimatedIdleSec > maxIdle) return false
      }
      return true
    })
    if (pool.length === 0) {
      throw new Error('No enabled native DSH traces match the requested sample filter')
    }

    const drawNext = (() => {
      if (mode === 'drain-all') {
        let deck = shuffleWithRng(pool, rng)
        let cursor = 0
        return (): NativeTrace => {
          if (cursor >= deck.length) {
            deck = shuffleWithRng(pool, rng)
            cursor = 0
          }
          return deck[cursor++]!
        }
      }

      const decks = new Map<ScenarioCategoryId, { items: NativeTrace[]; cursor: number }>()
      for (const tr of pool) {
        if ((this.effectiveWeights[tr.category] ?? 0) <= 0) continue
        const cur = decks.get(tr.category)
        if (cur) cur.items.push(tr)
        else decks.set(tr.category, { items: [tr], cursor: 0 })
      }
      if (decks.size === 0) {
        throw new Error('No enabled native DSH traces have positive category weight for weighted sampling')
      }
      for (const d of decks.values()) {
        d.items = shuffleWithRng(d.items, rng)
      }
      const activeCats = [...decks.keys()]
      const rawW = activeCats.map((c) => this.effectiveWeights[c]!)
      const totalW = rawW.reduce((a, b) => a + b, 0)
      const cum: Array<{ cat: ScenarioCategoryId; hi: number }> = []
      let acc = 0
      for (let i = 0; i < activeCats.length; i++) {
        acc += rawW[i]! / totalW
        cum.push({ cat: activeCats[i]!, hi: acc })
      }
      if (cum.length > 0) cum[cum.length - 1] = { cat: cum[cum.length - 1]!.cat, hi: 1.0 }

      const drawFromCat = (cat: ScenarioCategoryId): NativeTrace => {
        const deck = decks.get(cat)!
        if (deck.cursor >= deck.items.length) {
          deck.items = shuffleWithRng(deck.items, rng)
          deck.cursor = 0
        }
        return deck.items[deck.cursor++]!
      }

      let seededCatIdx = 0
      return (): NativeTrace => {
        if (count >= activeCats.length && seededCatIdx < activeCats.length) {
          return drawFromCat(activeCats[seededCatIdx++]!)
        }
        const r = rng()
        for (const b of cum) {
          if (r <= b.hi) return drawFromCat(b.cat)
        }
        return drawFromCat(activeCats[activeCats.length - 1]!)
      }
    })()

    const plans: SampledTracePlan[] = []
    for (let idx = 0; idx < count; idx++) {
      const runId = `r${(params.seed ?? 20261231).toString(36).slice(-4)}${idx.toString(36).padStart(4, '0')}`
      const sessionId = `mock-sess-${userTag}-${runId}`
      let desiredTurns = maxChainTurns
      if (multiTurnRatio !== undefined) {
        const isMulti = rng() < multiTurnRatio
        desiredTurns = isMulti ? Math.max(2, 2 + Math.floor(rng() * Math.max(1, maxChainTurns - 1))) : 1
      }

      const turns: SampledTraceTurn[] = []
      let primary!: NativeTrace
      let totalStepCount = 0
      let totalToolCallCount = 0
      let estimatedOutputTokens = 0
      let estimatedPureLlmSec = 0
      let estimatedIdleSec = 0
      let maxTurnEstimatedIdleSec = 0

      for (let tIdx = 0; tIdx < desiredTurns; tIdx++) {
        const tr = drawNext()
        if (tIdx === 0) primary = tr
        const est = estimateTraceDuration(tr, params.timing)
        const basePrompt = tr.initialPrompt.trim() || `Execute task "${tr.title}" in the workspace.`
        const tag = `[TRACE|${tr.id}|${runId}_t${tIdx}]`
        totalStepCount += est.stepCount
        totalToolCallCount += est.toolCallCount
        estimatedOutputTokens += est.estimatedOutputTokens
        estimatedPureLlmSec += est.estimatedPureLlmSec
        estimatedIdleSec += est.estimatedIdleSec
        if (est.estimatedIdleSec > maxTurnEstimatedIdleSec) {
          maxTurnEstimatedIdleSec = est.estimatedIdleSec
        }
        turns.push({
          turnIndex: tIdx,
          traceId: tr.id,
          category: tr.category,
          depthTier: tr.depthTier,
          title: tr.title,
          stepCount: est.stepCount,
          toolCallCount: est.toolCallCount,
          estimatedOutputTokens: est.estimatedOutputTokens,
          estimatedPureLlmSec: est.estimatedPureLlmSec,
          estimatedIdleSec: est.estimatedIdleSec,
          prompt: `${tag}\n${basePrompt}`,
        })
      }

      plans.push({
        runId,
        sessionId,
        primaryTraceId: primary.id,
        datasetId: primary.datasetId,
        category: primary.category,
        depthTier: primary.depthTier,
        title: primary.title,
        turnCount: turns.length,
        totalStepCount,
        totalToolCallCount,
        estimatedOutputTokens,
        estimatedPureLlmSec: round1(estimatedPureLlmSec),
        estimatedIdleSec: round1(estimatedIdleSec),
        maxTurnEstimatedIdleSec: round1(maxTurnEstimatedIdleSec),
        turns,
      })
    }

    return mode === 'weighted' ? shuffleWithRng(plans, rng) : plans
  }
}
