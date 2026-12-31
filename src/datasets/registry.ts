/**
 * Selectable Public Dataset Registry & Catalog Loader for `@dinkerlay/mock-llm`.
 *
 * Users select ANY subset of datasets, categories, profiles, or custom weights via
 * CLI flags, environment variables, or HTTP API (`GET /v1/datasets`, `POST /v1/scenarios/sample`).
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  ALL_CATEGORIES,
  ALL_PROFILES,
  type CatalogManifest,
  type CategoryId,
  type DatasetId,
  type DatasetMetadata,
  type DatasetRuntimeStatus,
  type DatasetSelectionOptions,
  type GoldScenario,
  type ProfileId,
  type SampledScenarioPlan,
  type ScenarioDescriptor,
  type SyncedTaskRecord,
} from '../types.js'
import { buildBuiltinStarterScenarios } from './builtin-starter.js'
import { compileSyncedRecord } from '../trace-compiler.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
function findPackageRoot(startDir: string): string {
  let cur = startDir
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return path.resolve(startDir, '../..')
}
export const DEFAULT_CATALOG_DIR = path.join(findPackageRoot(__dirname), 'data', 'catalog')

export const DATASET_REGISTRY: readonly DatasetMetadata[] = [
  {
    id: 'builtin-starter',
    name: 'Built-In 8-Category Starter',
    category: 'coding',
    domain: 'coding',
    license: 'MIT',
    upstreamUrl: 'https://github.com/DinkerLay/mock-llm',
    description: 'Zero-download multi-turn starter pack spanning all 8 categories (SWE, Terminal, Frontend, Data Science, Coding, Finance 10-K, Search Synthesis, Long-Context).',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 8,
  },
  {
    id: 'swe-bench-verified',
    name: 'SWE-bench Verified (Pure-Python Mirrors)',
    category: 'swe-repo',
    domain: 'coding',
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified',
    description: 'Real open-source GitHub bug-fix tasks across pure-Python repositories (django, sympy, sphinx, xarray, pytest, pylint, requests, seaborn, flask) with real FAIL->patch->PASS verification.',
    requiresHeavySandbox: true,
    requiresSweRepos: true,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 412,
  },
  {
    id: 'terminal-bench-4.1',
    name: 'Terminal-Bench 4.1 (Artificial Analysis)',
    category: 'terminal',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/harbor-framework/terminal-bench',
    description: 'Harbor Terminal-Bench 4.x hard terminal engineering tasks featured in Artificial Analysis Coding Agent Index v2.1.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 66,
  },
  {
    id: 'terminal-bench-2.1',
    name: 'Terminal-Bench 2.1 (Verified Refresh)',
    category: 'terminal',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/harbor-framework/terminal-bench-2-1',
    description: 'Verified refresh of Terminal-Bench 2.0 (89 curated tasks across SWE, data processing, security, and CLI workflows).',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 89,
  },
  {
    id: 'terminal-bench-science',
    name: 'Terminal-Bench Science 0.1 (Artificial Analysis)',
    category: 'terminal',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/harbor-framework/terminal-bench-science',
    description: '70 scientific research terminal workflows across physics, biology, earth science, math, and engineering.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 70,
  },
  {
    id: 'terminal-bench-3.0',
    name: 'Terminal-Bench 3.0',
    category: 'terminal',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/harbor-framework/terminal-bench',
    description: 'Harbor Terminal-Bench v3.0.0 terminal engineering tasks with official solve.sh & pytest verifiers.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 74,
  },
  {
    id: 'terminal-bench-pro',
    name: 'Alibaba Terminal-Bench Pro',
    category: 'terminal',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/alibaba/terminal-bench-pro',
    description: 'Alibaba Terminal-Bench Pro 200 public multi-step terminal engineering tasks.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 200,
  },
  {
    id: 'scicode',
    name: 'SciCode (Artificial Analysis Native Multi-Turn)',
    category: 'data-science',
    domain: 'coding',
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/SciCode1/SciCode',
    description: 'Scientist-curated research coding benchmark with 80 lab problems split into 288 sequential dependent subproblem turns (NumPy/SciPy).',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 80,
  },
  {
    id: 'bigcodebench',
    name: 'BigCodeBench v0.1.4',
    category: 'data-science',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://huggingface.co/datasets/bigcode/bigcodebench',
    description: '1,140 practical Python library tasks spanning pandas, matplotlib, scipy, scikit-learn, requests, cryptography, and stdlib.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 1140,
  },
  {
    id: 'ds-1000',
    name: 'DS-1000 (Data Science 5-Library Core)',
    category: 'data-science',
    domain: 'coding',
    license: 'CC-BY-SA-4.0',
    upstreamUrl: 'https://huggingface.co/datasets/xlangai/DS-1000',
    description: 'Real-world StackOverflow-derived Python data science problems across NumPy, Pandas, Matplotlib, SciPy, and Scikit-learn.',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 887,
  },
  {
    id: 'design2code',
    name: 'Design2Code (Real Webpages HTML/CSS)',
    category: 'frontend',
    domain: 'coding',
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/SALT-NLP/Design2Code-hf',
    description: '484 real-world standalone HTML/CSS webpage implementations adapted into 2-turn frontend authoring + DOM validation + iterative editing.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 484,
  },
  {
    id: 'humaneval-plus',
    name: 'EvalPlus HumanEval+ v0.1.10',
    category: 'coding',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/evalplus/humanevalplus_release',
    description: '164 Python algorithmic coding tasks hardened with 80x expanded EvalPlus edge-case test suites.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 164,
  },
  {
    id: 'mbpp-plus',
    name: 'EvalPlus MBPP+ v0.2.0',
    category: 'coding',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/evalplus/mbppplus_release',
    description: '378 Python programming tasks with expanded EvalPlus edge-case unit tests.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 378,
  },
  {
    id: 'aider-polyglot',
    name: 'Aider Polyglot (Python + JS + C++)',
    category: 'coding',
    domain: 'coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://github.com/Aider-AI/polyglot-benchmark',
    description: 'Multi-language Exercism engineering tasks across Python (pytest), JavaScript (Node), and C++ (g++ + Catch2).',
    requiresHeavySandbox: true,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 100,
  },
  {
    id: 'convfinqa',
    name: 'ConvFinQA (Native Multi-Turn SEC 10-K Finance)',
    category: 'finance',
    domain: 'non-coding',
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/sharick008/convfinqa',
    description: 'Native 2-5 turn conversational financial reasoning over S&P 500 SEC 10-K filings with official DSL calculation paths (`turn_program`) and exact numerical answers.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 421,
  },
  {
    id: 'docfinqa',
    name: 'DocFinQA (Long SEC 10-K Filings)',
    category: 'finance',
    domain: 'non-coding',
    license: 'MIT',
    upstreamUrl: 'https://huggingface.co/datasets/kensho/DocFinQA',
    description: 'Long-document SEC financial filings requiring table/text extraction, Python numerical verification, and analyst memo drafting.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 300,
  },
  {
    id: 'deepresearch-9k',
    name: 'DeepResearch-9K (Multi-Hop Search Traces)',
    category: 'search-synthesis',
    domain: 'non-coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://huggingface.co/datasets/artillerywu/DeepResearch-9K',
    description: 'Multi-hop deep research search trajectories with verifiable answers adapted to offline corpus search + cited Markdown synthesis.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: true,
    defaultSelected: true,
    approxFullCount: 300,
  },
  {
    id: 'hotpotqa',
    name: 'HotpotQA (Multi-Hop Noisy Search Synthesis)',
    category: 'search-synthesis',
    domain: 'non-coding',
    license: 'CC-BY-SA-4.0',
    upstreamUrl: 'https://huggingface.co/datasets/hotpotqa/hotpot_qa',
    description: 'Multi-hop QA with bundled gold supporting paragraphs + distractor search results -> offline search retrieval -> cited Markdown research report.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 400,
  },
  {
    id: 'aa-lcr',
    name: 'AA-LCR (Artificial Analysis Long-Context Synthesis)',
    category: 'long-context',
    domain: 'non-coding',
    license: 'Apache-2.0',
    upstreamUrl: 'https://huggingface.co/datasets/ArtificialAnalysis/AA-LCR',
    description: 'Long-context document reasoning (zero heavy sandbox) stressing Worker context RAM, SSE streaming throughput, and session DB persistence.',
    requiresHeavySandbox: false,
    requiresSweRepos: false,
    nativeMultiTurn: false,
    defaultSelected: true,
    approxFullCount: 100,
  },
] as const

export const DATASET_BY_ID: ReadonlyMap<DatasetId, DatasetMetadata> = new Map(
  DATASET_REGISTRY.map((d) => [d.id, d]),
)

export const ALL_DATASET_IDS: readonly DatasetId[] = DATASET_REGISTRY.map((d) => d.id)

export { ALL_PROFILES }

/** Default realistic C-end traffic weights: 65% Coding + 35% Non-Coding. */
export const DEFAULT_CATEGORY_WEIGHTS: Readonly<Record<CategoryId, number>> = {
  'swe-repo': 0.15,
  terminal: 0.12,
  frontend: 0.13,
  'data-science': 0.15,
  coding: 0.10,
  finance: 0.15,
  'search-synthesis': 0.12,
  'long-context': 0.08,
}

export function validateProfile(raw: string): ProfileId {
  const val = raw.trim() as ProfileId
  if (!ALL_PROFILES.includes(val)) {
    throw new Error(`Invalid profile "${raw}". Valid profiles: ${ALL_PROFILES.join(', ')}`)
  }
  return val
}

export function parseDatasetList(raw: string): DatasetId[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return []
  if (parts.includes('all')) return [...ALL_DATASET_IDS]
  const out: DatasetId[] = []
  const invalid: string[] = []
  for (const p of parts) {
    if (DATASET_BY_ID.has(p as DatasetId)) {
      out.push(p as DatasetId)
    } else {
      invalid.push(p)
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Unknown dataset ID(s): ${invalid.join(', ')}. Valid dataset IDs: ${ALL_DATASET_IDS.join(', ')}`,
    )
  }
  return [...new Set(out)]
}

export function parseCategoryList(raw: string): CategoryId[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return []
  if (parts.includes('all')) return [...ALL_CATEGORIES]
  const out: CategoryId[] = []
  const invalid: string[] = []
  for (const p of parts) {
    if ((ALL_CATEGORIES as readonly string[]).includes(p)) {
      out.push(p as CategoryId)
    } else {
      invalid.push(p)
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Unknown category ID(s): ${invalid.join(', ')}. Valid categories: ${ALL_CATEGORIES.join(', ')}`,
    )
  }
  return [...new Set(out)]
}

export function parseCategoryWeights(raw: string): Partial<Record<CategoryId, number>> {
  const weights: Partial<Record<CategoryId, number>> = {}
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf('=')
    if (eq === -1) {
      throw new Error(`Invalid weight entry "${pair}". Expected format: category=number (e.g. finance=0.3,swe-repo=0.2)`)
    }
    const cat = pair.slice(0, eq).trim() as CategoryId
    const valRaw = pair.slice(eq + 1).trim()
    if (valRaw.length === 0) {
      throw new Error(`Invalid empty weight value for category "${cat}" in "${pair}"`)
    }
    const num = Number(valRaw)
    if (!(ALL_CATEGORIES as readonly string[]).includes(cat)) {
      throw new Error(`Unknown category "${cat}" in weights. Valid categories: ${ALL_CATEGORIES.join(', ')}`)
    }
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`Invalid non-negative weight for category "${cat}": "${valRaw}"`)
    }
    weights[cat] = num
  }
  return weights
}

function createMulberry32(seed: number): () => number {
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

export class ScenarioCatalog {
  readonly profile: ProfileId
  readonly catalogDir: string
  readonly manifest: CatalogManifest | null
  readonly scenarios: readonly GoldScenario[]
  readonly byId: ReadonlyMap<string, GoldScenario>
  readonly byDataset: ReadonlyMap<DatasetId, readonly GoldScenario[]>
  readonly byCategory: ReadonlyMap<CategoryId, readonly GoldScenario[]>
  readonly datasetStatuses: readonly DatasetRuntimeStatus[]
  readonly effectiveWeights: Readonly<Record<CategoryId, number>>

  constructor(options: DatasetSelectionOptions = {}) {
    this.profile = options.profile ?? 'balanced'
    this.catalogDir = options.catalogDir ?? DEFAULT_CATALOG_DIR
    this.manifest = loadManifest(this.catalogDir)

    const hasExplicitDatasets = Boolean(options.datasets && options.datasets.length > 0)
    const enabledDatasets = resolveEnabledDatasets(this.profile, options.datasets, options.categories)
    const enabledCategories = resolveEnabledCategories(this.profile, options.datasets, options.categories)

    const allLoaded: GoldScenario[] = []
    const datasetLoadedCounts = new Map<DatasetId, number>()
    const datasetAvailable = new Map<DatasetId, boolean>()

    // 1. Load synced public datasets from disk when present & selected
    for (const meta of DATASET_REGISTRY) {
      if (meta.id === 'builtin-starter') continue
      const summary = this.manifest?.datasets?.[meta.id]
      const dataPath = summary?.dataFile
        ? resolveContainedCatalogFile(this.catalogDir, summary.dataFile)
        : path.join(this.catalogDir, `${meta.id}.json.gz`)
      const fileExists = fs.existsSync(dataPath)
      datasetAvailable.set(meta.id, fileExists && (summary ? summary.verifiedCount > 0 : true))

      if (!enabledDatasets.has(meta.id) || !enabledCategories.has(meta.category) || !fileExists) {
        datasetLoadedCounts.set(meta.id, 0)
        continue
      }
      const records = readSyncedDatasetFile(dataPath)
      let count = 0
      for (const rec of records) {
        if (!enabledCategories.has(rec.category)) continue
        const compiled = compileSyncedRecord(rec)
        if (compiled.turns.length > 0) {
          allLoaded.push(compiled)
          count++
        }
      }
      datasetLoadedCounts.set(meta.id, count)
    }

    // 2. Built-in starter scenarios: always available zero-download!
    //    - Explicitly included when `builtin-starter` is selected or `profile === 'starter'`.
    //    - Auto gap-fills missing categories ONLY when `--datasets` was NOT explicitly restricted
    //      (unless caller explicitly opted in with `includeBuiltinStarter: true`).
    datasetAvailable.set('builtin-starter', true)
    const starterScenarios = buildBuiltinStarterScenarios()
    const categoriesWithSynced = new Set(allLoaded.map((s) => s.category))
    const includeStarterExplicit = enabledDatasets.has('builtin-starter') || this.profile === 'starter'
    const allowStarterFallback =
      options.includeBuiltinStarter === true
        ? true
        : options.includeBuiltinStarter === false
          ? false
          : !hasExplicitDatasets

    let starterAdded = 0
    for (const s of starterScenarios) {
      if (!enabledCategories.has(s.category)) continue
      const shouldAdd =
        includeStarterExplicit || (allowStarterFallback && !categoriesWithSynced.has(s.category))
      if (shouldAdd) {
        allLoaded.push(s)
        starterAdded++
      }
    }
    datasetLoadedCounts.set('builtin-starter', starterAdded)

    if (allLoaded.length === 0) {
      throw new Error(
        `No scenarios loaded for selection (profile=${this.profile}, datasets=${[...enabledDatasets].join(',')}, categories=${[...enabledCategories].join(',')}). ` +
          `Run "mock-llm sync" first or include "builtin-starter".`,
      )
    }

    this.scenarios = allLoaded
    const byId = new Map<string, GoldScenario>()
    const byDatasetMut = new Map<DatasetId, GoldScenario[]>()
    const byCategoryMut = new Map<CategoryId, GoldScenario[]>()
    for (const sc of allLoaded) {
      byId.set(sc.id, sc)
      const dsArr = byDatasetMut.get(sc.datasetId) ?? []
      dsArr.push(sc)
      byDatasetMut.set(sc.datasetId, dsArr)
      const catArr = byCategoryMut.get(sc.category) ?? []
      catArr.push(sc)
      byCategoryMut.set(sc.category, catArr)
    }
    this.byId = byId
    this.byDataset = byDatasetMut
    this.byCategory = byCategoryMut

    // Build status table for GET /v1/datasets
    this.datasetStatuses = DATASET_REGISTRY.map((meta) => {
      const summary = this.manifest?.datasets?.[meta.id]
      const loaded = datasetLoadedCounts.get(meta.id) ?? 0
      const enabled =
        meta.id === 'builtin-starter'
          ? loaded > 0
          : enabledDatasets.has(meta.id) && enabledCategories.has(meta.category)
      return {
        metadata: meta,
        available: datasetAvailable.get(meta.id) ?? false,
        enabled,
        loadedScenarios: loaded,
        totalUpstream: meta.id === 'builtin-starter' ? starterScenarios.length : (summary?.totalUpstream ?? meta.approxFullCount),
        skippedCount: summary?.skippedCount ?? 0,
        c5Falsified: meta.id === 'builtin-starter' ? true : Boolean(summary?.c5Falsification?.falsificationPassed),
        syncError: summary?.error,
      }
    })

    // Normalize effective weights across active categories
    const rawWeights: Record<CategoryId, number> = { ...DEFAULT_CATEGORY_WEIGHTS }
    if (options.categoryWeights) {
      for (const [k, v] of Object.entries(options.categoryWeights)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          rawWeights[k as CategoryId] = v
        }
      }
    }
    const activeCats = ALL_CATEGORIES.filter((c) => (this.byCategory.get(c)?.length ?? 0) > 0)
    const weightSum = activeCats.reduce((acc, c) => acc + (rawWeights[c] || 0), 0)
    const normalized = {} as Record<CategoryId, number>
    for (const c of ALL_CATEGORIES) {
      if (!activeCats.includes(c)) {
        normalized[c] = 0
      } else if (weightSum > 0) {
        normalized[c] = Math.round(((rawWeights[c] || 0) / weightSum) * 10000) / 10000
      } else {
        normalized[c] = 0
      }
    }
    this.effectiveWeights = normalized
  }

  getScenario(id: string): GoldScenario | undefined {
    const exact = this.byId.get(id)
    if (exact) return exact
    // Fallback lookup by officialId for ergonomics
    for (const sc of this.scenarios) {
      if (sc.officialId === id) return sc
    }
    return undefined
  }

  toDescriptor(sc: GoldScenario): ScenarioDescriptor {
    return {
      id: sc.id,
      officialId: sc.officialId,
      datasetId: sc.datasetId,
      category: sc.category,
      domain: sc.domain,
      title: sc.title,
      language: sc.language,
      difficulty: sc.difficulty,
      sourceUrl: sc.sourceUrl,
      turnCount: sc.turns.length,
      turnTitles: sc.turns.map((t) => t.title),
    }
  }

  listDescriptors(filter?: {
    datasetId?: DatasetId
    datasetIds?: readonly DatasetId[]
    category?: CategoryId
    categories?: readonly CategoryId[]
    domain?: 'coding' | 'non-coding'
    offset?: number
    limit?: number
  }): { total: number; items: ScenarioDescriptor[] } {
    let list = this.scenarios
    if (filter?.datasetIds && filter.datasetIds.length > 0) {
      const dsSet = new Set(filter.datasetIds)
      list = list.filter((s) => dsSet.has(s.datasetId))
    } else if (filter?.datasetId) {
      list = list.filter((s) => s.datasetId === filter.datasetId)
    }
    if (filter?.categories && filter.categories.length > 0) {
      const catSet = new Set(filter.categories)
      list = list.filter((s) => catSet.has(s.category))
    } else if (filter?.category) {
      list = list.filter((s) => s.category === filter.category)
    }
    if (filter?.domain) list = list.filter((s) => s.domain === filter.domain)
    const offset = Math.max(0, Number.isFinite(filter?.offset) ? Math.floor(filter!.offset!) : 0)
    const limit = Math.max(1, Math.min(2000, Number.isFinite(filter?.limit) ? Math.floor(filter!.limit!) : 200))
    return {
      total: list.length,
      items: list.slice(offset, offset + limit).map((s) => this.toDescriptor(s)),
    }
  }

  samplePlans(params: {
    count: number
    seed?: number
    mode?: 'weighted' | 'drain-all'
    categories?: readonly CategoryId[]
    datasets?: readonly DatasetId[]
    userTag?: string
  }): SampledScenarioPlan[] {
    const rng = createMulberry32(params.seed ?? 20261231)
    const mode = params.mode ?? 'weighted'
    const count = Math.max(1, Math.min(10_000, params.count))
    const userTag = params.userTag ?? 'bench'

    const catFilter = params.categories && params.categories.length > 0 ? new Set(params.categories) : null
    const dsFilter = params.datasets && params.datasets.length > 0 ? new Set(params.datasets) : null

    const pool = this.scenarios.filter(
      (s) => (!catFilter || catFilter.has(s.category)) && (!dsFilter || dsFilter.has(s.datasetId)),
    )
    if (pool.length === 0) {
      throw new Error('No enabled scenarios match the requested sample filter')
    }

    const picked: GoldScenario[] = []
    if (mode === 'drain-all') {
      while (picked.length < count) {
        for (const item of shuffleWithRng(pool, rng)) {
          picked.push(item)
          if (picked.length >= count) break
        }
      }
    } else {
      // Weighted by category while rotating through shuffled decks per category so duplicates are minimized.
      // Strictly exclude any category with effective weight <= 0!
      const decks = new Map<CategoryId, { items: GoldScenario[]; cursor: number }>()
      for (const sc of pool) {
        if ((this.effectiveWeights[sc.category] ?? 0) <= 0) continue
        const cur = decks.get(sc.category)
        if (cur) cur.items.push(sc)
        else decks.set(sc.category, { items: [sc], cursor: 0 })
      }
      if (decks.size === 0) {
        throw new Error('No enabled scenarios have positive category weight for weighted sampling')
      }
      for (const d of decks.values()) {
        d.items = shuffleWithRng(d.items, rng)
      }
      const activeCats = [...decks.keys()]
      const rawW = activeCats.map((c) => this.effectiveWeights[c]!)
      const totalW = rawW.reduce((a, b) => a + b, 0)
      const cum: Array<{ cat: CategoryId; hi: number }> = []
      let acc = 0
      for (let i = 0; i < activeCats.length; i++) {
        acc += rawW[i]! / totalW
        cum.push({ cat: activeCats[i]!, hi: acc })
      }

      // Guarantee every positive-weight active category appears at least once when count >= activeCats.length
      const drawFromCat = (cat: CategoryId): GoldScenario => {
        const deck = decks.get(cat)!
        if (deck.cursor >= deck.items.length) {
          deck.items = shuffleWithRng(deck.items, rng)
          deck.cursor = 0
        }
        return deck.items[deck.cursor++]!
      }
      if (count >= activeCats.length) {
        for (const c of activeCats) picked.push(drawFromCat(c))
      }
      while (picked.length < count) {
        const r = rng()
        let chosen = activeCats[activeCats.length - 1]!
        for (const b of cum) {
          if (r <= b.hi) {
            chosen = b.cat
            break
          }
        }
        picked.push(drawFromCat(chosen))
      }
      const shuffled = shuffleWithRng(picked, rng)
      picked.length = 0
      picked.push(...shuffled)
    }

    return picked.map((sc, idx) => {
      const runId = `r${(params.seed ?? 20261231).toString(36).slice(-4)}${idx.toString(36).padStart(4, '0')}`
      return {
        ...this.toDescriptor(sc),
        runId,
        turns: sc.turns.map((t) => ({
          turnIndex: t.turnIndex,
          title: t.title,
          prompt: t.buildPrompt(runId, userTag),
          expectedMarker: t.expectedMarker(runId),
        })),
      }
    })
  }
}

function resolveEnabledDatasets(
  profile: ProfileId,
  explicitDatasets?: readonly DatasetId[],
  explicitCategories?: readonly CategoryId[],
): Set<DatasetId> {
  if (explicitDatasets && explicitDatasets.length > 0) {
    return new Set(explicitDatasets)
  }
  if (profile === 'starter') {
    return new Set<DatasetId>(['builtin-starter'])
  }
  const allowedCats = resolveProfileCategories(profile, explicitCategories)
  const out = new Set<DatasetId>()
  for (const d of DATASET_REGISTRY) {
    if (d.id === 'builtin-starter') continue
    if (allowedCats.has(d.category) && (profile === 'full' || d.defaultSelected)) {
      out.add(d.id)
    }
  }
  return out
}

function resolveProfileCategories(
  profile: ProfileId,
  explicitCategories?: readonly CategoryId[],
): Set<CategoryId> {
  if (explicitCategories && explicitCategories.length > 0) {
    return new Set(explicitCategories)
  }
  if (profile === 'coding') {
    return new Set<CategoryId>(['swe-repo', 'terminal', 'frontend', 'data-science', 'coding'])
  }
  if (profile === 'non-coding') {
    return new Set<CategoryId>(['finance', 'search-synthesis', 'long-context'])
  }
  return new Set<CategoryId>(ALL_CATEGORIES)
}

function resolveEnabledCategories(
  profile: ProfileId,
  explicitDatasets?: readonly DatasetId[],
  explicitCategories?: readonly CategoryId[],
): Set<CategoryId> {
  const baseCats = resolveProfileCategories(profile, explicitCategories)
  if (!explicitDatasets || explicitDatasets.length === 0) {
    return baseCats
  }
  // When explicit datasets are requested, restrict categories strictly to those datasets' categories
  // intersected with the profile/category filter (never leaking unselected categories!).
  const dsCats = new Set<CategoryId>()
  for (const id of explicitDatasets) {
    if (id === 'builtin-starter') {
      for (const c of ALL_CATEGORIES) dsCats.add(c)
    } else {
      const meta = DATASET_BY_ID.get(id)
      if (meta) dsCats.add(meta.category)
    }
  }
  const intersected = new Set<CategoryId>()
  for (const c of dsCats) {
    if (baseCats.has(c)) intersected.add(c)
  }
  return intersected
}

function loadManifest(catalogDir: string): CatalogManifest | null {
  const manifestPath = path.join(catalogDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return null
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CatalogManifest
  } catch (err) {
    throw new Error(
      `Failed to parse catalog manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function readSyncedDatasetFile(filePath: string): SyncedTaskRecord[] {
  const rawBuf = fs.readFileSync(filePath)
  const text = filePath.endsWith('.gz') ? zlib.gunzipSync(rawBuf).toString('utf8') : rawBuf.toString('utf8')
  const parsed = JSON.parse(text) as { tasks?: SyncedTaskRecord[] } | SyncedTaskRecord[]
  if (Array.isArray(parsed)) return parsed
  if (parsed && Array.isArray(parsed.tasks)) return parsed.tasks
  throw new Error(`Invalid synced dataset format in ${filePath}: expected array or { tasks: [...] }`)
}
