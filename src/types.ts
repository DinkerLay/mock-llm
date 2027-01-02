/**
 * Single Source of Truth Contracts for `@dinkerlay/mock-llm` v2.
 *
 * Architecture: High-Concurrency Stateful Native-DSH Trace SSE Replayer.
 * Every native DeepSeek Harness (DSH) trace — whether embedded in the MIT starter pack
 * or synced from Hugging Face open-source trace corpora — normalizes into ONE canonical
 * `NativeTrace -> TraceStep -> TraceToolCall` structure with zero runtime translation walls.
 */

export type ScenarioCategoryId =
  | 'coding-terminal'
  | 'workplace-office'
  | 'writing-content'
  | 'tool-orchestration'
  | 'finance-docs'
  | 'search-swarm'
  | 'social-safety'

export const ALL_SCENARIO_CATEGORIES: readonly ScenarioCategoryId[] = [
  'coding-terminal',
  'workplace-office',
  'writing-content',
  'tool-orchestration',
  'finance-docs',
  'search-swarm',
  'social-safety',
] as const

export type DepthTier = 'short' | 'medium' | 'long'

export const ALL_DEPTH_TIERS: readonly DepthTier[] = ['short', 'medium', 'long'] as const

export type TraceDatasetId =
  | 'builtin-starter'
  | 'sandbox-executable'
  | 'wildclaw-dsh'
  | 'tb21-dsh'
  | 'widesearch-swarm-dsh'
  | 'finding-the-right-fit-dsh'
  | 'memmate-writing'
  | 'memmate-workplace'
  | 'memmate-coding'
  | 'memmate-tools'
  | 'memmate-finance'

export type ProfileId =
  | 'starter'
  | 'executable'
  | 'stress-exec'
  | 'mit'
  | 'balanced'
  | 'coding'
  | 'non-coding'
  | 'full'

export const ALL_PROFILES: readonly ProfileId[] = [
  'starter',
  'executable',
  'stress-exec',
  'mit',
  'balanced',
  'coding',
  'non-coding',
  'full',
] as const

export interface TraceToolCall {
  readonly name: string
  /** Guaranteed valid serialized JSON object string. */
  readonly arguments: string
}

export interface TraceStep {
  /** Authentic recorded reasoning/thinking text (may be empty if the source trace had none). */
  readonly reasoning: string
  /** Assistant prose emitted in this LLM round. */
  readonly content: string
  /** Zero, one, or multiple parallel tool calls emitted in this single LLM round. */
  readonly toolCalls: readonly TraceToolCall[]
  readonly finishReason: 'stop' | 'tool_calls' | 'length'
  readonly usage?: {
    readonly promptTokens?: number
    readonly completionTokens?: number
  }
}

export interface NativeTrace {
  readonly schemaVersion: 2
  readonly id: string
  readonly taskId: string
  readonly datasetId: TraceDatasetId
  readonly category: ScenarioCategoryId
  readonly depthTier: DepthTier
  readonly license: string
  readonly title: string
  readonly sourceUrl: string
  readonly sourceModel?: string
  readonly initialPrompt: string
  readonly steps: readonly TraceStep[]
  readonly toolNames: readonly string[]
  readonly totalTokens?: number
}

export interface DatasetMetadata {
  readonly id: TraceDatasetId
  readonly name: string
  readonly tier: 'starter' | 'mit' | 'extended'
  readonly primaryCategory: ScenarioCategoryId
  readonly categories: readonly ScenarioCategoryId[]
  readonly license: string
  readonly upstreamUrl: string
  readonly description: string
  readonly defaultSelected: boolean
  readonly approxTraceCount: number
  readonly approxUniqueTasks: number
}

export interface DatasetSyncSummary {
  readonly datasetId: TraceDatasetId
  readonly totalUpstream: number
  readonly ingestedCount: number
  readonly skippedCount: number
  readonly skipReasons: Record<string, number>
  readonly uniqueTasks: number
  readonly depthCounts: Record<DepthTier, number>
  readonly categoryCounts: Partial<Record<ScenarioCategoryId, number>>
  readonly topTools: Record<string, number>
  readonly dataFile: string
  readonly upstreamRef?: string
  readonly syncedAt: string
  readonly error?: string
}

export interface TraceCatalogManifest {
  readonly schemaVersion: 2
  readonly generatedAt: string
  readonly datasets: Partial<Record<TraceDatasetId, DatasetSyncSummary>>
}

export interface TraceSelectionOptions {
  /** Preset profile (`starter`, `mit`, `balanced`, `coding`, `non-coding`, `full`). Default: `balanced`. */
  readonly profile?: ProfileId
  /** Explicit allowlist of trace dataset IDs (overrides profile dataset list). */
  readonly datasets?: readonly TraceDatasetId[]
  /** Explicit allowlist of scenario categories (intersects with datasets/profile). */
  readonly categories?: readonly ScenarioCategoryId[]
  /** Optional custom traffic-mix weights per scenario category (auto-normalized). */
  readonly categoryWeights?: Partial<Record<ScenarioCategoryId, number>>
  /** Directory containing synced `manifest.json` and `<datasetId>.jsonl.gz` files. */
  readonly catalogDir?: string
  /** Include zero-download built-in starter traces (default: gap-fill missing categories when datasets not explicitly pinned). */
  readonly includeBuiltinStarter?: boolean
}

export interface DatasetRuntimeStatus {
  readonly metadata: DatasetMetadata
  readonly available: boolean
  readonly enabled: boolean
  readonly loadedTraces: number
  readonly uniqueTasks: number
  readonly totalUpstream: number
  readonly skippedCount: number
  readonly depthCounts: Record<DepthTier, number>
  readonly syncError?: string
}

export interface TraceTimingParams {
  /** Target SSE token pacing speed (tokens/sec). `0` means unpaced streaming. Default: `200`. */
  readonly tokPerSec?: number
  /** Mean simulated time-to-first-token per LLM step in milliseconds. Default: `320`. */
  readonly ttftMs?: number
  /** Optional reasoning policy included in estimated token/duration calculation. */
  readonly reasoning?: ReasoningConfig
}

export interface TraceDurationEstimate {
  readonly stepCount: number
  readonly toolCallCount: number
  readonly estimatedOutputTokens: number
  /** Absolute physical floor at configured tokPerSec + ttftMs assuming 0s tool execution overhead. */
  readonly estimatedPureLlmSec: number
  /** Realistic idle single-session E2E baseline (pure LLM + step round-trip + per-tool idle execution). */
  readonly estimatedIdleSec: number
}

export interface DurationPercentiles {
  readonly min: number
  readonly p25: number
  readonly p50: number
  readonly p75: number
  readonly p90: number
  readonly p95: number
  readonly p99: number
  readonly max: number
  readonly avg: number
}

export interface CatalogDurationSummary {
  readonly totalTraces: number
  readonly tokPerSec: number
  readonly ttftMs: number
  readonly steps: DurationPercentiles
  readonly toolCalls: DurationPercentiles
  readonly outputTokens: DurationPercentiles
  readonly pureLlmSec: DurationPercentiles
  readonly idealIdleSec: DurationPercentiles
  readonly withinThresholds: ReadonlyArray<{
    readonly maxSec: number
    readonly pureLlmCount: number
    readonly idealIdleCount: number
  }>
  readonly byDepthTier: Record<
    DepthTier,
    { readonly count: number; readonly p50IdleSec: number; readonly p95IdleSec: number; readonly maxIdleSec: number }
  >
  readonly byDataset: Record<
    string,
    {
      readonly count: number
      readonly p50Steps: number
      readonly maxSteps: number
      readonly p50IdleSec: number
      readonly p95IdleSec: number
      readonly maxIdleSec: number
    }
  >
}

export interface TraceDescriptor {
  readonly id: string
  readonly taskId: string
  readonly datasetId: TraceDatasetId
  readonly category: ScenarioCategoryId
  readonly depthTier: DepthTier
  readonly license: string
  readonly title: string
  readonly sourceUrl: string
  readonly sourceModel?: string
  readonly stepCount: number
  readonly toolCallCount: number
  readonly toolNames: readonly string[]
  readonly totalTokens?: number
  readonly estimatedOutputTokens: number
  readonly estimatedPureLlmSec: number
  readonly estimatedIdleSec: number
}

export interface SampledTraceTurn {
  readonly turnIndex: number
  readonly traceId: string
  readonly category: ScenarioCategoryId
  readonly depthTier: DepthTier
  readonly title: string
  readonly stepCount: number
  readonly toolCallCount: number
  readonly estimatedOutputTokens: number
  readonly estimatedPureLlmSec: number
  readonly estimatedIdleSec: number
  readonly prompt: string
}

export interface SampledTracePlan {
  readonly runId: string
  readonly sessionId: string
  readonly primaryTraceId: string
  readonly datasetId: TraceDatasetId
  readonly category: ScenarioCategoryId
  readonly depthTier: DepthTier
  readonly title: string
  readonly turnCount: number
  readonly totalStepCount: number
  readonly totalToolCallCount: number
  readonly estimatedOutputTokens: number
  readonly estimatedPureLlmSec: number
  readonly estimatedIdleSec: number
  readonly maxTurnEstimatedIdleSec: number
  readonly turns: readonly SampledTraceTurn[]
}

export type ToolErrorPolicy = 'aware' | 'blind'

export interface SessionStoreConfig {
  /** Maximum concurrent tracked replay sessions before LRU eviction. Default: 10,000. */
  readonly maxSessions?: number
  /** Idle TTL in milliseconds before a session cursor expires. Default: 30 minutes. */
  readonly ttlMs?: number
  /** Maximum consecutive `job_output` wait polls per step before loop-guard advances cursor. Default: 8. */
  readonly maxJobWaitPolls?: number
  /** Deterministic seed for traffic-mix session trace selection. Default: 20261231. */
  readonly seed?: number
  /** Normalize container-absolute prefixes (`/app/`, `/workspace/`, `/testbed/`) in file tool args. Default: true. */
  readonly normalizeContainerPaths?: boolean
  /** Dynamically rewrite executable trace directories/tmp/user-env paths into per-session, per-turn isolated paths. Default: true on `stress-exec` & `sandbox-executable` traces. */
  readonly isolateExecutablePaths?: boolean
  /** Emit a lightweight Rolling GC bash cleanup step every N turns inside isolated stress sessions (0 disables). Default: 10 on `stress-exec` profile. */
  readonly rollingGcIntervalTurns?: number
  /** Fraction [0..1] of new `stress-exec` sessions that automatically use incremental `stateful-project` evolution mode. Default: 0. */
  readonly statefulProjectRatio?: number
  /** Append deterministic `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]` integrity anchor to final stop step content. Default: true on `stress-exec` profile. */
  readonly sseIntegrityMarker?: boolean
  /**
   * Reaction policy when a tool result reports a sandbox infrastructure failure (429 full, queue
   * timeout, bwrap/OOM/exit 126): `'aware'` (default) retries the failed step up to
   * `maxToolInfraRetries` times and aborts honestly with `[MOCK_LLM_TOOL_INFRA_FAILURE]`;
   * `'blind'` preserves legacy unconditional cursor advancement.
   */
  readonly toolErrorPolicy?: ToolErrorPolicy
  /** Max retries for the same step on sandbox infra failure when `toolErrorPolicy === 'aware'`. Default: 1. */
  readonly maxToolInfraRetries?: number
}

export interface FaultInjectionConfig {
  readonly rate429?: number
  readonly rate503?: number
  readonly rateMidstreamAbort?: number
  readonly seed?: number
}

export interface RecordReplayConfig {
  /** Path to `.jsonl` cassette file. */
  readonly cassettePath: string
  /** If set, proxy unmatched requests to this upstream OpenAI-compatible base URL and record them. */
  readonly recordUpstreamUrl?: string
  /** Upstream Bearer API key used ONLY in record mode (never logged or written to cassette). */
  readonly recordApiKey?: string
}

export type ReasoningEffort = 'none' | 'short' | 'recorded' | 'low' | 'medium' | 'high' | 'max'

export interface ReasoningConfig {
  /** Named effort preset (`none` | `short`/`recorded` | `low` | `medium` | `high` | `max`). Default: `recorded` (`short`). */
  readonly effort?: ReasoningEffort
  /** Optional explicit minimum reasoning tokens per LLM call (overrides effort preset). */
  readonly minTokens?: number
  /** Optional explicit maximum reasoning tokens per LLM call (overrides effort preset). */
  readonly maxTokens?: number
}

export interface MockLlmServerConfig {
  readonly host: string
  readonly port: number
  readonly modelId: string
  readonly ttftMs: number
  readonly tokPerSec: number
  readonly reasoning?: ReasoningConfig
  readonly selection?: TraceSelectionOptions
  readonly sessions?: SessionStoreConfig
  readonly faults?: FaultInjectionConfig
  readonly cassette?: RecordReplayConfig
  /** Maximum JSON request payload size in bytes (supports 500K-1M token long-context payloads). Default: 64 MiB. */
  readonly maxRequestBytes?: number
  /** HTTP Keep-Alive timeout in milliseconds (>= 65_000 avoids Node default 5s race with upstream proxies). Default: 65_000. */
  readonly keepAliveTimeoutMs?: number
  /** HTTP request timeout in milliseconds (bounds receiving request headers/body; `server.timeout = 0` keeps SSE responses open indefinitely). Default: 60_000. */
  readonly requestTimeoutMs?: number
}

export interface CassetteEntry {
  readonly schemaVersion: 1
  readonly recordedAt: string
  readonly fingerprint: string
  readonly model: string
  readonly messageCount: number
  readonly lastUserPreview: string
  readonly response: {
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
}

export function classifyDepthTier(stepCount: number): DepthTier {
  if (stepCount <= 5) return 'short'
  if (stepCount <= 30) return 'medium'
  return 'long'
}
