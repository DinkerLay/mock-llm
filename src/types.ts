/**
 * Single Source of Truth Contracts for `@dinkerlay/mock-llm`.
 *
 * Every public dataset (coding & non-coding) and built-in scenario compiles into
 * one canonical `GoldScenario -> GoldTurn -> GoldStep` model (no dual-track split).
 */

export type DomainId = 'coding' | 'non-coding'

export type CategoryId =
  | 'swe-repo'
  | 'terminal'
  | 'frontend'
  | 'data-science'
  | 'coding'
  | 'finance'
  | 'search-synthesis'
  | 'long-context'

export const ALL_CATEGORIES: readonly CategoryId[] = [
  'swe-repo',
  'terminal',
  'frontend',
  'data-science',
  'coding',
  'finance',
  'search-synthesis',
  'long-context',
] as const

export type DatasetId =
  | 'builtin-starter'
  | 'swe-bench-verified'
  | 'terminal-bench-4.1'
  | 'terminal-bench-2.1'
  | 'terminal-bench-science'
  | 'terminal-bench-3.0'
  | 'terminal-bench-pro'
  | 'scicode'
  | 'bigcodebench'
  | 'ds-1000'
  | 'design2code'
  | 'humaneval-plus'
  | 'mbpp-plus'
  | 'aider-polyglot'
  | 'convfinqa'
  | 'docfinqa'
  | 'deepresearch-9k'
  | 'hotpotqa'
  | 'aa-lcr'

export type ProfileId = 'starter' | 'coding' | 'non-coding' | 'balanced' | 'full'

export const ALL_PROFILES: readonly ProfileId[] = ['starter', 'coding', 'non-coding', 'balanced', 'full'] as const

export type ToolName = 'bash' | 'write' | 'read' | 'edit' | 'grep' | 'glob'

export interface DatasetMetadata {
  readonly id: DatasetId
  readonly name: string
  readonly category: CategoryId
  readonly domain: DomainId
  readonly license: string
  readonly upstreamUrl: string
  readonly description: string
  readonly requiresHeavySandbox: boolean
  readonly requiresSweRepos: boolean
  readonly nativeMultiTurn: boolean
  readonly defaultSelected: boolean
  readonly approxFullCount: number
}

export interface DatasetSyncC5Record {
  readonly taskId: string
  readonly corruptedExitCode: number
  readonly falsificationPassed: boolean
  readonly detail?: string
}

export interface DatasetSyncSummary {
  readonly datasetId: DatasetId
  readonly totalUpstream: number
  readonly verifiedCount: number
  readonly skippedCount: number
  readonly skipReasons: Record<string, number>
  readonly dataFile: string
  readonly upstreamRef?: string
  readonly c5Falsification?: DatasetSyncC5Record
  readonly syncedAt: string
  readonly error?: string
}

export interface CatalogManifest {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly datasets: Partial<Record<DatasetId, DatasetSyncSummary>>
}

/**
 * Serialized on-disk record produced by `scripts/sync_datasets.py` for any public dataset.
 * Compiled deterministically into `GoldScenario` by `src/trace-compiler.ts`.
 */
export interface SyncedTaskRecord {
  readonly id: string
  readonly officialId: string
  readonly datasetId: DatasetId
  readonly category: CategoryId
  readonly domain: DomainId
  readonly title: string
  readonly language: string
  readonly difficulty: string
  readonly sourceUrl: string
  /** Task-family discriminator for the trace compiler. */
  readonly kind:
    | 'code-verify'
    | 'terminal-script'
    | 'swe-patch'
    | 'scicode-multiturn'
    | 'design2code-html'
    | 'finance-multiturn'
    | 'search-synthesis'
    | 'long-context-qa'
  /** Structured payload specific to `kind`. */
  readonly payload: Record<string, unknown>
}

export interface GoldStep {
  readonly reasoning: string
  readonly assistantLead: string
  readonly toolName: ToolName
  readonly args: Record<string, unknown>
  /**
   * Default `true`: streamed strictly at configured `tokPerSec`.
   * Only large upstream fixture unpacking steps (e.g., base64 tar/test arrays) may set `false`.
   */
  readonly paceArgs?: boolean
}

export interface TurnVerificationResult {
  readonly passed: boolean
  readonly reason: string
  readonly observedTail: string
}

export interface GoldTurn {
  readonly turnIndex: number
  readonly title: string
  readonly buildPrompt: (runId: string, userTag: string) => string
  readonly buildSteps: (runId: string, userTag: string) => readonly GoldStep[]
  readonly expectedMarker: (runId: string) => string
  readonly verifyToolOutputs: (runId: string, allToolText: string, promptText: string) => TurnVerificationResult
  readonly buildFinalResponse: (
    runId: string,
    verification: TurnVerificationResult,
  ) => { readonly reasoning: string; readonly content: string }
}

export interface GoldScenario {
  readonly id: string
  readonly officialId: string
  readonly datasetId: DatasetId
  readonly category: CategoryId
  readonly domain: DomainId
  readonly title: string
  readonly language: string
  readonly difficulty: string
  readonly sourceUrl: string
  readonly turns: readonly GoldTurn[]
}

export interface DatasetSelectionOptions {
  /** Explicit profile preset (`balanced`, `coding`, `non-coding`, `starter`, `full`). */
  readonly profile?: ProfileId
  /** Explicit allowlist of dataset IDs (overrides profile dataset list). */
  readonly datasets?: readonly DatasetId[]
  /** Explicit allowlist of categories (intersects with datasets/profile). */
  readonly categories?: readonly CategoryId[]
  /** Optional custom category weights for weighted sampling (normalized automatically). */
  readonly categoryWeights?: Partial<Record<CategoryId, number>>
  /** Directory containing synced `manifest.json` + `<datasetId>.json.gz` files. */
  readonly catalogDir?: string
  /** Include zero-download built-in starter scenarios alongside synced datasets (default: true when no synced scenarios exist for a selected category, or always if `builtin-starter` is selected). */
  readonly includeBuiltinStarter?: boolean
}

export interface DatasetRuntimeStatus {
  readonly metadata: DatasetMetadata
  readonly available: boolean
  readonly enabled: boolean
  readonly loadedScenarios: number
  readonly totalUpstream: number
  readonly skippedCount: number
  readonly c5Falsified: boolean
  readonly syncError?: string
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
  /** If set, proxy unmatched requests to this upstream OpenAI-compatible base URL (e.g. `https://api.deepseek.com/v1`) and record them. */
  readonly recordUpstreamUrl?: string
  /** Upstream Bearer API key used ONLY in record mode (never logged or written to cassette). */
  readonly recordApiKey?: string
}

export type ReasoningEffort = 'none' | 'short' | 'low' | 'medium' | 'high' | 'max'

export interface ReasoningConfig {
  /** Named effort preset (`none` | `short` | `low` | `medium` | `high` | `max`). Default: `short`. */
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
  readonly selection?: DatasetSelectionOptions
  readonly faults?: FaultInjectionConfig
  readonly cassette?: RecordReplayConfig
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

export interface ScenarioDescriptor {
  readonly id: string
  readonly officialId: string
  readonly datasetId: DatasetId
  readonly category: CategoryId
  readonly domain: DomainId
  readonly title: string
  readonly language: string
  readonly difficulty: string
  readonly sourceUrl: string
  readonly turnCount: number
  readonly turnTitles: readonly string[]
}

export interface SampledScenarioPlan extends ScenarioDescriptor {
  readonly runId: string
  readonly turns: ReadonlyArray<{
    readonly turnIndex: number
    readonly title: string
    readonly prompt: string
    readonly expectedMarker: string
  }>
}
