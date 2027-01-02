/**
 * Verified Native DeepSeek Harness (DSH) Open-Source Trace Registry & Traffic-Mix Defaults.
 *
 * Every registered dataset was empirically verified on Hugging Face to contain genuine
 * native DSH execution traces (excluding embodied robotics and desktop GUI datasets).
 */

import {
  ALL_PROFILES,
  ALL_SCENARIO_CATEGORIES,
  type DatasetMetadata,
  type ProfileId,
  type ScenarioCategoryId,
  type TraceDatasetId,
} from '../types.js'

export const TRACE_DATASET_REGISTRY: readonly DatasetMetadata[] = [
  {
    id: 'builtin-starter',
    name: 'Built-In Native DSH 7-Category Starter',
    tier: 'starter',
    primaryCategory: 'coding-terminal',
    categories: ALL_SCENARIO_CATEGORIES,
    license: 'MIT',
    upstreamUrl: 'https://github.com/DinkerLay/mock-llm',
    description:
      'Zero-download native DSH starter pack spanning all 7 scenario categories and short/medium/long step depths.',
    defaultSelected: true,
    approxTraceCount: 10,
    approxUniqueTasks: 10,
  },
  {
    id: 'sandbox-executable',
    name: 'Self-Bootstrapping Air-Gapped Sandbox-Executable DSH Benchmark',
    tier: 'mit',
    primaryCategory: 'coding-terminal',
    categories: ALL_SCENARIO_CATEGORIES,
    license: 'MIT',
    upstreamUrl: 'https://github.com/DinkerLay/mock-llm',
    description:
      '210 bwrap-verified, 100% offline self-bootstrapping native DSH trajectories spanning compilers (C++/g++/esbuild/pytest), frontend HTML/TS apps, quant finance (Monte Carlo/Excel/PDF), Office (.docx/.pptx/.xlsx/pdfplumber), scikit-learn ML, SQLite/DevOps, persistent /tmp & /opt/user-env, corpus synthesis, and compliance audits.',
    defaultSelected: false,
    approxTraceCount: 210,
    approxUniqueTasks: 210,
  },
  {
    id: 'wildclaw-dsh',
    name: 'WildClawBench Native DSH Traces (Valen-Team/Roller)',
    tier: 'mit',
    primaryCategory: 'coding-terminal',
    categories: [
      'coding-terminal',
      'social-safety',
      'writing-content',
      'workplace-office',
    ],
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/Valen-Team/Roller-WildClawBench-Trajectories',
    description:
      '223 verified non-empty native DSH runs (cleaned from 336 raw) across Code Intelligence, Social Interaction, Safety Alignment, Creative Synthesis, and Productivity Flow.',
    defaultSelected: true,
    approxTraceCount: 223,
    approxUniqueTasks: 81,
  },
  {
    id: 'tb21-dsh',
    name: 'Terminal-Bench 2.1 Native DSH v3 Sessions (OpenGuardrails)',
    tier: 'mit',
    primaryCategory: 'coding-terminal',
    categories: ['coding-terminal'],
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/openguardrails/tb21-dsv41-flash-dsh',
    description:
      '224 pure dsh-session.jsonl v3 runs (dsv41-flash + dsv4-flash-0731) across ~88 Linux engineering, compilation, DevOps, and security tasks.',
    defaultSelected: true,
    approxTraceCount: 224,
    approxUniqueTasks: 88,
  },
  {
    id: 'widesearch-swarm-dsh',
    name: 'WideSearch DSH Agent-Teams Swarm Traces',
    tier: 'mit',
    primaryCategory: 'search-swarm',
    categories: ['search-swarm'],
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/StevenKaseiyo/widesearch-dsh-swarm-trajectories',
    description:
      '92 native DSH v4 swarm sessions (lead + teammate sessions across 10 wide-search research tasks) featuring web_search, web_fetch, and Agent-Teams tools.',
    defaultSelected: true,
    approxTraceCount: 92,
    approxUniqueTasks: 10,
  },
  {
    id: 'finding-the-right-fit-dsh',
    name: 'Finding the Right Fit — Native DSH Runs (TUA-Bench / ALE-CLI / TB4)',
    tier: 'extended',
    primaryCategory: 'coding-terminal',
    categories: ['coding-terminal', 'tool-orchestration'],
    license: 'CC-BY-NC-4.0',
    upstreamUrl: 'https://huggingface.co/datasets/yixuanli97/finding-the-right-fit',
    description:
      '1,301 available native DeepSeek Harness runs across TUA-Bench (592), ALE-CLI (412), and Terminal-Bench 4 (297) with deep multi-step loops, job_output, and subagents.',
    defaultSelected: true,
    approxTraceCount: 1301,
    approxUniqueTasks: 282,
  },
  {
    id: 'memmate-coding',
    name: 'MemMate Native DSH — DeepSWE + ALE 1.1 + Terminal-Bench 4',
    tier: 'extended',
    primaryCategory: 'coding-terminal',
    categories: ['coding-terminal'],
    license: 'Research-Open',
    upstreamUrl: 'https://huggingface.co/datasets/MemTensor/MemMate-Auto-Harness-Dataset',
    description:
      '1,565 heavy native DSH engineering runs across DeepSWE (678), ALE 1.1 scientific/quant coding (515), and Terminal-Bench 4 (372).',
    defaultSelected: true,
    approxTraceCount: 1565,
    approxUniqueTasks: 261,
  },
  {
    id: 'memmate-workplace',
    name: 'MemMate Native DSH — WorkBuddyBench + JobBench',
    tier: 'extended',
    primaryCategory: 'workplace-office',
    categories: ['workplace-office'],
    license: 'Research-Open',
    upstreamUrl: 'https://huggingface.co/datasets/MemTensor/MemMate-Auto-Harness-Dataset',
    description:
      '2,327 enterprise workplace & real-occupation native DSH runs spanning WorkBuddyBench (1,560) and JobBench (767).',
    defaultSelected: true,
    approxTraceCount: 2327,
    approxUniqueTasks: 388,
  },
  {
    id: 'memmate-writing',
    name: 'MemMate Native DSH — WritingBench (ZH/EN Authoring)',
    tier: 'extended',
    primaryCategory: 'writing-content',
    categories: ['writing-content'],
    license: 'Research-Open',
    upstreamUrl: 'https://huggingface.co/datasets/MemTensor/MemMate-Auto-Harness-Dataset',
    description:
      '6,000 short-loop (2-4 step) native DSH Chinese/English document drafting, academic outlines, and business report trajectories.',
    defaultSelected: true,
    approxTraceCount: 6000,
    approxUniqueTasks: 1000,
  },
  {
    id: 'memmate-tools',
    name: 'MemMate Native DSH — Toolathon Multi-Tool Orchestration',
    tier: 'extended',
    primaryCategory: 'tool-orchestration',
    categories: ['tool-orchestration'],
    license: 'Research-Open',
    upstreamUrl: 'https://huggingface.co/datasets/MemTensor/MemMate-Auto-Harness-Dataset',
    description:
      '647 multi-tool workflow native DSH runs (A/B test analysis, academic PDF reports, email/calendar/workspace automation).',
    defaultSelected: true,
    approxTraceCount: 647,
    approxUniqueTasks: 108,
  },
  {
    id: 'memmate-finance',
    name: 'MemMate Native DSH — OfficeQA Pro v2 (Treasury & Finance)',
    tier: 'extended',
    primaryCategory: 'finance-docs',
    categories: ['finance-docs'],
    license: 'Research-Open',
    upstreamUrl: 'https://huggingface.co/datasets/MemTensor/MemMate-Auto-Harness-Dataset',
    description:
      '540 deep multi-step US Treasury & financial report analysis native DSH trajectories (p50 ~1.22M tokens, heavy bash/Python verification).',
    defaultSelected: true,
    approxTraceCount: 540,
    approxUniqueTasks: 90,
  },
] as const

export const TRACE_DATASET_BY_ID: ReadonlyMap<TraceDatasetId, DatasetMetadata> = new Map(
  TRACE_DATASET_REGISTRY.map((d) => [d.id, d]),
)

export const ALL_TRACE_DATASET_IDS: readonly TraceDatasetId[] = TRACE_DATASET_REGISTRY.map((d) => d.id)

export const MIT_TIER_DATASET_IDS: readonly TraceDatasetId[] = TRACE_DATASET_REGISTRY
  .filter((d) => d.tier === 'mit' && d.defaultSelected)
  .map((d) => d.id)

/**
 * Default realistic production platform traffic mix across all 7 native DSH categories.
 * Prevents raw row-count skew (e.g., 6,000 writingbench runs) from monopolizing load tests.
 */
export const DEFAULT_CATEGORY_WEIGHTS: Readonly<Record<ScenarioCategoryId, number>> = {
  'coding-terminal': 0.30,
  'workplace-office': 0.25,
  'writing-content': 0.15,
  'tool-orchestration': 0.12,
  'finance-docs': 0.10,
  'search-swarm': 0.05,
  'social-safety': 0.03,
}

export function validateProfile(raw: string): ProfileId {
  const val = raw.trim() as ProfileId
  if (!ALL_PROFILES.includes(val)) {
    throw new Error(`Invalid profile "${raw}". Valid profiles: ${ALL_PROFILES.join(', ')}`)
  }
  return val
}

export function parseDatasetList(raw: string): TraceDatasetId[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return []
  if (parts.includes('all')) return [...ALL_TRACE_DATASET_IDS]
  if (parts.includes('mit')) return [...MIT_TIER_DATASET_IDS]
  const out: TraceDatasetId[] = []
  const invalid: string[] = []
  for (const p of parts) {
    if (TRACE_DATASET_BY_ID.has(p as TraceDatasetId)) {
      out.push(p as TraceDatasetId)
    } else {
      invalid.push(p)
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Unknown dataset ID(s): ${invalid.join(', ')}. Valid dataset IDs: ${ALL_TRACE_DATASET_IDS.join(', ')}`,
    )
  }
  return [...new Set(out)]
}

export function parseCategoryList(raw: string): ScenarioCategoryId[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return []
  if (parts.includes('all')) return [...ALL_SCENARIO_CATEGORIES]
  const out: ScenarioCategoryId[] = []
  const invalid: string[] = []
  for (const p of parts) {
    if ((ALL_SCENARIO_CATEGORIES as readonly string[]).includes(p)) {
      out.push(p as ScenarioCategoryId)
    } else {
      invalid.push(p)
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Unknown category ID(s): ${invalid.join(', ')}. Valid categories: ${ALL_SCENARIO_CATEGORIES.join(', ')}`,
    )
  }
  return [...new Set(out)]
}

export function parseCategoryWeights(raw: string): Partial<Record<ScenarioCategoryId, number>> {
  const weights: Partial<Record<ScenarioCategoryId, number>> = {}
  for (const pair of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const eq = pair.indexOf('=')
    if (eq === -1) {
      throw new Error(
        `Invalid weight entry "${pair}". Expected format: category=number (e.g. coding-terminal=0.35,finance-docs=0.15)`,
      )
    }
    const cat = pair.slice(0, eq).trim() as ScenarioCategoryId
    const valRaw = pair.slice(eq + 1).trim()
    if (valRaw.length === 0) {
      throw new Error(`Invalid empty weight value for category "${cat}" in "${pair}"`)
    }
    const num = Number(valRaw)
    if (!(ALL_SCENARIO_CATEGORIES as readonly string[]).includes(cat)) {
      throw new Error(
        `Unknown category "${cat}" in weights. Valid categories: ${ALL_SCENARIO_CATEGORIES.join(', ')}`,
      )
    }
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Invalid non-negative weight for category "${cat}": "${valRaw}"`)
    }
    weights[cat] = num
  }
  return weights
}
