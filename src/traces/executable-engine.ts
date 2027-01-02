/**
 * Dynamic Collision-Free Executable Engine & Built-in Offline Stress Corpus (`@dinkerlay/mock-llm` v2).
 *
 * Single Source of Truth for:
 *   1. Zero-download 210-trace offline-executable NativeTrace catalog (`buildBuiltinExecutableTraces`)
 *      spanning all 7 scenario categories, all 3 depth tiers (short/medium/long), and both `light`
 *      and `heavy` bwrap sandbox toolchains.
 *   2. Dynamic per-session, per-turn path isolation (`isolateExecutableStepToolCalls`) eliminating
 *      workspace directory, `/tmp`, and `/opt/user-env/bin` collisions across concurrent sessions
 *      and 100-500 consecutive turns.
 *   3. Incremental multi-turn `stateful-project` generator (`buildStatefulProjectTurnTrace`) evolving
 *      a single real Python + Git + pytest repository accurately from Turn 1 through Turn 500.
 *   4. Rolling GC cleanup step generator (`buildRollingGcStep`) bounding disk quota over long runs.
 *   5. Deterministic SSE payload integrity anchor (`appendSseIntegrityAnchor` / `verifySseIntegrityAnchor`).
 */

import crypto from 'node:crypto'
import {
  classifyDepthTier,
  type NativeTrace,
  type ScenarioCategoryId,
  type TraceStep,
  type TraceToolCall,
} from '../types.js'
import type { CanonicalToolCall } from '../protocols/types.js'

export const EXECUTABLE_ISOLATION_ROOT = 'bench_runs'
export const STATEFUL_PROJECT_TRACE_PREFIX = 'exec:stateful:'
export const SSE_INTEGRITY_ANCHOR_RE = /\n?\[SSE_OK\|t=(\d+)\|s=(\d+)\|h=([0-9a-f]{8})\]\s*$/

const WORK_DIR_RE = /(?<![a-zA-Z0-9_/-])(\.\/)?(work_[a-z0-9_]+)/g
const WORK_DIR_PATH_IN_CONTENT_RE = /(?<![a-zA-Z0-9_/-])(\.\/)?(work_[a-z0-9_]+)(?=\/)/g
const TMP_DSH_RE = /(?<![a-zA-Z0-9_-])\/tmp\/dsh_([a-zA-Z0-9_.-]+)/g
const USER_ENV_CLI_RE = /(?<![a-zA-Z0-9_-])dsh[-_]cli[-_]([a-zA-Z0-9_-]+)/g

const PATH_OR_COMMAND_ARG_KEYS = new Set([
  'path',
  'file_path',
  'filePath',
  'target_path',
  'old_path',
  'new_path',
  'directory',
  'cwd',
  'workdir',
  'pattern',
  'command',
  'cmd',
])

export function deriveSessionTag(sessionKey: string): string {
  return crypto.createHash('sha256').update(sessionKey, 'utf8').digest('hex').slice(0, 8)
}

export function formatTurnPrefix(turnNumber: number): string {
  const safe = Number.isFinite(turnNumber) ? Math.max(1, Math.floor(turnNumber)) : 1
  return `t${String(safe).padStart(4, '0')}`
}

/**
 * Rewrites hardcoded `work_*`, `./work_*`, `/tmp/dsh_*`, and `dsh-cli-*` identifiers inside a string
 * into collision-free per-session, per-turn isolated paths. Idempotent on already-isolated strings.
 * When `contentOnly === true` (e.g. `write.content` / `edit.new_string`), only path-shaped `work_<name>/...`
 * references are rewritten so source-code identifiers like `def work_step(x):` are never corrupted.
 */
export function isolateExecutableText(
  text: string,
  sessionTag: string,
  turnNumber: number,
  contentOnly = false,
): string {
  if (!text) return text
  const turnPrefix = formatTurnPrefix(turnNumber)
  const scopedTmpPrefix = `/tmp/dsh_${sessionTag}_`
  const scopedCliPrefix = `dsh-cli-${sessionTag}-`

  const workRe = contentOnly ? WORK_DIR_PATH_IN_CONTENT_RE : WORK_DIR_RE
  let out = text.replace(
    workRe,
    (_full, dotSlash: string | undefined, workDir: string) =>
      `${dotSlash ?? ''}${EXECUTABLE_ISOLATION_ROOT}/${sessionTag}/${turnPrefix}_${workDir}`,
  )
  out = out.replace(TMP_DSH_RE, (full, rest: string) => {
    if (full.startsWith(scopedTmpPrefix)) return full
    return `/tmp/dsh_${sessionTag}_${turnPrefix}_${rest}`
  })
  out = out.replace(USER_ENV_CLI_RE, (full, rest: string) => {
    if (full.startsWith(scopedCliPrefix)) return full
    return `dsh-cli-${sessionTag}-${turnPrefix}-${rest}`
  })
  return out
}

function isolateJsonValue(value: unknown, sessionTag: string, turnNumber: number, keyName?: string): unknown {
  if (typeof value === 'string') {
    const contentOnly = keyName !== undefined && !PATH_OR_COMMAND_ARG_KEYS.has(keyName)
    return isolateExecutableText(value, sessionTag, turnNumber, contentOnly)
  }
  if (Array.isArray(value)) {
    return value.map((item) => isolateJsonValue(item, sessionTag, turnNumber, keyName))
  }
  if (value && typeof value === 'object') {
    const next: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      next[k] = isolateJsonValue(v, sessionTag, turnNumber, k)
    }
    return next
  }
  return value
}

export function isolateExecutableStepToolCalls(
  toolCalls: readonly CanonicalToolCall[],
  scope: { readonly sessionTag: string; readonly turnNumber: number },
): CanonicalToolCall[] {
  if (toolCalls.length === 0) return []
  return toolCalls.map((tc) => {
    try {
      const parsed: unknown = JSON.parse(tc.arguments)
      const isolated = isolateJsonValue(parsed, scope.sessionTag, scope.turnNumber)
      return {
        ...tc,
        arguments: JSON.stringify(isolated),
      }
    } catch {
      return {
        ...tc,
        arguments: isolateExecutableText(tc.arguments, scope.sessionTag, scope.turnNumber, false),
      }
    }
  })
}

/**
 * Generates an idempotent POSIX/bash cleanup command removing completed task-per-turn directories
 * older than `keepRecentTurns` inside `bench_runs/<sid8>/t*`, `/tmp/dsh_<sid8>_t*`, and
 * `/opt/user-env/bin/dsh-cli-<sid8>-t*`. Never touches `stateful_repo`.
 */
export function buildRollingGcBashCommand(
  sessionTag: string,
  turnNumber: number,
  keepRecentTurns = 8,
): string {
  const safeTurn = Math.max(1, Math.floor(turnNumber))
  const safeKeep = Math.max(1, Math.floor(keepRecentTurns))
  const cutoffTurn = Math.max(1, safeTurn - safeKeep + 1)
  return [
    `for d in ${EXECUTABLE_ISOLATION_ROOT}/${sessionTag}/t[0-9][0-9][0-9][0-9]_*; do`,
    `  [ -d "$d" ] || continue`,
    `  base="\${d##*/}"; num="\${base#t}"; num="\${num%%_*}"; num="\${num#"\${num%%[!0]*}"}"; num="\${num:-0}"`,
    `  if [ "$num" -lt ${cutoffTurn} ]; then rm -rf "$d"; fi`,
    `done`,
    `for f in /tmp/dsh_${sessionTag}_t[0-9][0-9][0-9][0-9]_*; do`,
    `  [ -e "$f" ] || continue`,
    `  base="\${f##*/}"; rest="\${base#dsh_${sessionTag}_t}"; num="\${rest%%_*}"; num="\${num#"\${num%%[!0]*}"}"; num="\${num:-0}"`,
    `  if [ "$num" -lt ${cutoffTurn} ]; then rm -rf "$f"; fi`,
    `done`,
    `for b in /opt/user-env/bin/dsh-cli-${sessionTag}-t[0-9][0-9][0-9][0-9]-*; do`,
    `  [ -e "$b" ] || continue`,
    `  base="\${b##*/}"; rest="\${base#dsh-cli-${sessionTag}-t}"; num="\${rest%%-*}"; num="\${num#"\${num%%[!0]*}"}"; num="\${num:-0}"`,
    `  if [ "$num" -lt ${cutoffTurn} ]; then rm -rf "$b"; fi`,
    `done`,
    `echo "GC_OK sid=${sessionTag} turn=${safeTurn} cutoff=${cutoffTurn}"`,
  ].join('\n')
}

export function buildRollingGcStep(
  sessionTag: string,
  turnNumber: number,
  keepRecentTurns = 8,
): TraceStep {
  return {
    reasoning: `Rolling GC checkpoint on turn ${turnNumber}: pruning isolated directories older than recent ${keepRecentTurns} turns to keep tenant workspace quota bounded.`,
    content: `Cleaning up completed isolated turn artifacts for session ${sessionTag}.`,
    toolCalls: [
      {
        name: 'bash',
        arguments: JSON.stringify({ command: buildRollingGcBashCommand(sessionTag, turnNumber, keepRecentTurns) }),
      },
    ],
    finishReason: 'tool_calls',
  }
}

/**
 * Appends a deterministic cryptographic SSE integrity anchor `[SSE_OK|t=<turn>|s=<steps>|h=<sha8>]`
 * whose hash covers the exact trimmed body preceding the anchor.
 */
export function appendSseIntegrityAnchor(content: string, turnNumber: number, stepCount: number): string {
  const cleaned = content.replace(SSE_INTEGRITY_ANCHOR_RE, '')
  const bodyBefore = cleaned.trim()
  const hash = crypto.createHash('sha256').update(bodyBefore, 'utf8').digest('hex').slice(0, 8)
  const safeTurn = Math.max(1, Math.floor(turnNumber))
  const safeSteps = Math.max(1, Math.floor(stepCount))
  const anchor = `[SSE_OK|t=${safeTurn}|s=${safeSteps}|h=${hash}]`
  return bodyBefore.length > 0 ? `${bodyBefore}\n${anchor}` : anchor
}

export function verifySseIntegrityAnchor(
  content: string,
): { readonly ok: true; readonly turn: number; readonly steps: number; readonly hash: string } | { readonly ok: false; readonly reason: string } {
  const m = SSE_INTEGRITY_ANCHOR_RE.exec(content)
  if (!m) {
    return { ok: false, reason: 'missing_integrity_anchor' }
  }
  const bodyBefore = content.slice(0, m.index).trim()
  const expectedHash = crypto.createHash('sha256').update(bodyBefore, 'utf8').digest('hex').slice(0, 8)
  if (m[3] !== expectedHash) {
    return { ok: false, reason: `hash_mismatch(got=${m[3]},expected=${expectedHash})` }
  }
  return {
    ok: true,
    turn: Number(m[1]),
    steps: Number(m[2]),
    hash: m[3]!,
  }
}

function tc(name: string, args: Record<string, unknown>): TraceToolCall {
  return { name, arguments: JSON.stringify(args) }
}

function mkStep(reasoning: string, content: string, toolCalls: readonly TraceToolCall[] = []): TraceStep {
  return {
    reasoning,
    content,
    toolCalls,
    finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
  }
}

function mkTrace(params: {
  id: string
  category: ScenarioCategoryId
  title: string
  initialPrompt: string
  steps: readonly TraceStep[]
}): NativeTrace {
  const toolSet = new Set<string>()
  for (const s of params.steps) {
    for (const c of s.toolCalls) toolSet.add(c.name)
  }
  return {
    schemaVersion: 2,
    id: params.id,
    taskId: params.id,
    datasetId: 'sandbox-executable',
    category: params.category,
    depthTier: classifyDepthTier(params.steps.length),
    license: 'MIT',
    title: params.title,
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    sourceModel: 'stress-exec-engine-v2',
    initialPrompt: params.initialPrompt,
    steps: params.steps,
    toolNames: [...toolSet].sort(),
  }
}

/**
 * Generates an incremental, 100% deterministic, offline-executable Python + Git + pytest turn
 * inside `bench_runs/<sessionTag>/stateful_repo`. Safe and collision-free across Turns 1..500.
 */
export function buildStatefulProjectTurnTrace(sessionTag: string, turnNumber: number): NativeTrace {
  const safeTurn = Math.max(1, Math.floor(turnNumber))
  const repo = `${EXECUTABLE_ISOLATION_ROOT}/${sessionTag}/stateful_repo`

  if (safeTurn === 1) {
    const initPy = `"""Incremental stateful stress-test package (${sessionTag})."""\n`
    const registryPy = [
      '"""Deterministic module registry evolved across consecutive turns."""',
      '',
      'MODULES: list[dict[str, int | str]] = [',
      '    # __NEXT_MODULE_ANCHOR__',
      ']',
      '',
      '',
      'def summary() -> dict[str, int]:',
      '    return {"count": len(MODULES), "checksum": sum(int(m["score"]) for m in MODULES)}',
      '',
    ].join('\n')
    const coreTestPy = [
      'import pathlib',
      'import sys',
      '',
      'sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))',
      'from pkg.registry import MODULES, summary',
      '',
      '',
      'def test_registry_invariants() -> None:',
      '    s = summary()',
      '    assert s["count"] == len(MODULES)',
      '    assert s["checksum"] == sum(int(m["score"]) for m in MODULES)',
      '',
    ].join('\n')
    const readmeMd = `# Stateful Stress Project (${sessionTag})\n\nBootstrapped on turn 1.\n`

    return mkTrace({
      id: `${STATEFUL_PROJECT_TRACE_PREFIX}${sessionTag}:t0001`,
      category: 'coding-terminal',
      title: `[Stateful Project] Turn 1 Bootstrap (${sessionTag})`,
      initialPrompt: `Bootstrap stateful Python repository in ${repo}, initialize git, and verify baseline pytest.`,
      steps: [
        mkStep(
          `Bootstrapping incremental Python package inside ${repo} with deterministic registry anchor for subsequent turns.`,
          `Creating initial repository structure in \`${repo}\`.`,
          [
            tc('write', { path: `${repo}/pkg/__init__.py`, content: initPy }),
            tc('write', { path: `${repo}/pkg/registry.py`, content: registryPy }),
            tc('write', { path: `${repo}/tests/test_core.py`, content: coreTestPy }),
            tc('write', { path: `${repo}/README.md`, content: readmeMd }),
          ],
        ),
        mkStep(
          'Initializing git repository idempotently and committing initial baseline.',
          'Initializing git repository and recording baseline commit.',
          [
            tc('bash', {
              command: `cd ${repo} && ([ -d .git ] || git init -q) && git config user.email "bench@dsh.local" && git config user.name "DSH Bench" && git add -A && (git diff --cached --quiet || git commit -q -m "turn 1: bootstrap stateful project")`,
            }),
          ],
        ),
        mkStep(
          'Executing baseline pytest suite to confirm clean initial state.',
          'Running baseline pytest checks.',
          [tc('bash', { command: `pytest -q ${repo}/tests/test_core.py` })],
        ),
        mkStep(
          'Auditing scaffolded files with read and glob.',
          'Verifying scaffolded files.',
          [
            tc('read', { path: `${repo}/pkg/registry.py` }),
            tc('glob', { pattern: `${repo}/**/*.py` }),
          ],
        ),
        mkStep(
          'Turn 1 bootstrap verified with git commit and passing pytest suite.',
          `Completed stateful-project turn 1 in \`${repo}\`: initialized package, registry anchor, git history, and verified baseline tests.`,
        ),
      ],
    })
  }

  const modId = `mod_${String(safeTurn).padStart(4, '0')}`
  const score = ((safeTurn * 37) % 97) + 3
  const modPy = [
    `"""Auto-generated stateful stress module for turn ${safeTurn}."""`,
    '',
    `def compute_${modId}(x: int) -> int:`,
    `    return (x * ${score} + ${safeTurn}) % 1000003`,
    '',
    `META = {"name": "${modId}", "turn": ${safeTurn}, "score": ${score}}`,
    '',
  ].join('\n')
  const modTestPy = [
    'import pathlib',
    'import sys',
    '',
    'sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))',
    `from pkg.${modId} import META, compute_${modId}`,
    'from pkg.registry import MODULES, summary',
    '',
    '',
    `def test_${modId}_logic() -> None:`,
    `    assert META["turn"] == ${safeTurn}`,
    `    assert compute_${modId}(7) == (7 * ${score} + ${safeTurn}) % 1000003`,
    `    assert any(m["name"] == "${modId}" for m in MODULES)`,
    `    assert summary()["count"] == len(MODULES)`,
    '',
  ].join('\n')

  const pytestTarget =
    safeTurn <= 25 || safeTurn % 10 === 0
      ? `${repo}/tests`
      : `${repo}/tests/test_core.py ${repo}/tests/test_${modId}.py`

  return mkTrace({
    id: `${STATEFUL_PROJECT_TRACE_PREFIX}${sessionTag}:t${String(safeTurn).padStart(4, '0')}`,
    category: 'coding-terminal',
    title: `[Stateful Project] Turn ${safeTurn} Add ${modId}`,
    initialPrompt: `Add ${modId} to ${repo}, register it in pkg/registry.py, verify tests, and commit.`,
    steps: [
      mkStep(
        `Creating new module ${modId} and corresponding unit test inside ${repo}.`,
        `Writing \`${repo}/pkg/${modId}.py\` and \`${repo}/tests/test_${modId}.py\`.`,
        [
          tc('write', { path: `${repo}/pkg/${modId}.py`, content: modPy }),
          tc('write', { path: `${repo}/tests/test_${modId}.py`, content: modTestPy }),
        ],
      ),
      mkStep(
        `Reading registry and inserting ${modId} above the deterministic anchor comment.`,
        `Registering \`${modId}\` in \`${repo}/pkg/registry.py\`.`,
        [
          tc('read', { path: `${repo}/pkg/registry.py` }),
          tc('edit', {
            path: `${repo}/pkg/registry.py`,
            old_string: '    # __NEXT_MODULE_ANCHOR__',
            new_string: `    {"name": "${modId}", "turn": ${safeTurn}, "score": ${score}},\n    # __NEXT_MODULE_ANCHOR__`,
          }),
        ],
      ),
      mkStep(
        `Confirming ${modId} entry via grep before executing pytest and git commit.`,
        `Auditing registry entry for \`${modId}\`.`,
        [tc('grep', { pattern: modId, path: `${repo}/pkg/registry.py` })],
      ),
      mkStep(
        `Running pytest verification and recording git commit for turn ${safeTurn}.`,
        `Running pytest and committing turn ${safeTurn} changes.`,
        [
          tc('bash', {
            command: `pytest -q ${pytestTarget} && cd ${repo} && git add -A && (git diff --cached --quiet || git commit -q -m "turn ${safeTurn}: add ${modId}")`,
          }),
        ],
      ),
      mkStep(
        `Turn ${safeTurn} verified cleanly with passing pytest and git commit.`,
        `Completed stateful-project turn ${safeTurn} in \`${repo}\`: added \`${modId}\` (score=${score}), updated \`pkg/registry.py\`, verified pytest, and committed cleanly.`,
      ),
    ],
  })
}

const VARIANT_SLUGS = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
  'mike',
  'november',
  'oscar',
] as const

function buildArchetype1PureFs(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_fs_${pad}_${slug}`
    const configJson = JSON.stringify(
      { service: slug, version: `1.${idx}.0`, retries: 3 + (idx % 4), strict: true, region: 'us-east-1' },
      null,
      2,
    )
    const notesMd = `# Ops Spec: ${slug}\n\n- Owner: team-${slug}\n- Revision: r${idx}\n- Status: DRAFT\n`
    return mkTrace({
      id: `exec:workplace-office:pure-fs-${pad}-${slug}`,
      category: 'workplace-office',
      title: `[Pure FS] Config & Spec Audit ${pad} (${slug})`,
      initialPrompt: `Create and update workspace spec/config files in ${w} using pure filesystem tools.`,
      steps: [
        mkStep(
          `Scaffolding config and spec files in ${w} without spawning shell subprocesses.`,
          `Writing \`${w}/config.json\` and \`${w}/spec.md\`.`,
          [
            tc('write', { path: `${w}/config.json`, content: `${configJson}\n` }),
            tc('write', { path: `${w}/spec.md`, content: notesMd }),
          ],
        ),
        mkStep(
          'Reading both files in parallel and listing workspace tree with glob.',
          'Inspecting written files.',
          [
            tc('read', { path: `${w}/config.json` }),
            tc('read', { path: `${w}/spec.md` }),
            tc('glob', { pattern: `${w}/**/*` }),
          ],
        ),
        mkStep(
          'Promoting spec status from DRAFT to APPROVED via exact edit.',
          'Updating spec status.',
          [
            tc('edit', {
              path: `${w}/spec.md`,
              old_string: '- Status: DRAFT',
              new_string: '- Status: APPROVED',
            }),
          ],
        ),
        mkStep(
          'Confirming APPROVED marker via grep.',
          'Verifying updated status.',
          [tc('grep', { pattern: 'APPROVED', path: `${w}/spec.md` })],
        ),
        mkStep(
          'Pure FS audit complete.',
          `Verified pure-FS configuration and approved spec in \`${w}\` (version 1.${idx}.0).`,
        ),
      ],
    })
  })
}

function buildArchetype2ShellText(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_sh_${pad}_${slug}`
    const tmpFile = `/tmp/dsh_sh_${pad}_${slug}.sha256`
    const records = Array.from({ length: 12 }, (_, k) => ({
      id: `${slug}-${k + 1}`,
      latency_ms: 20 + ((idx * 7 + k * 13) % 180),
      ok: k % 5 !== 0,
    }))
    return mkTrace({
      id: `exec:coding-terminal:shell-text-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Light Shell] JSON/Text Pipeline ${pad} (${slug})`,
      initialPrompt: `Process JSON telemetry with jq, awk, diff, tar, and sha256sum in ${w}.`,
      steps: [
        mkStep(
          `Writing structured JSON telemetry fixture into ${w}/metrics.json.`,
          `Writing \`${w}/metrics.json\`.`,
          [tc('write', { path: `${w}/metrics.json`, content: `${JSON.stringify(records, null, 2)}\n` })],
        ),
        mkStep(
          'Running jq aggregation and exporting summary JSON + CSV.',
          'Aggregating telemetry with jq.',
          [
            tc('bash', {
              command: `jq '{total: length, ok: ([.[] | select(.ok)] | length), max_ms: (map(.latency_ms) | max)}' ${w}/metrics.json > ${w}/summary.json && jq -r '.[] | [.id, .latency_ms, .ok] | @csv' ${w}/metrics.json > ${w}/metrics.csv && wc -l ${w}/metrics.csv`,
            }),
          ],
        ),
        mkStep(
          'Packing archive, recording sha256 checksum into /tmp, and verifying checksum.',
          'Archiving and verifying checksums.',
          [
            tc('bash', {
              command: `tar -czf ${w}/bundle.tar.gz -C ${w} metrics.json summary.json metrics.csv && sha256sum ${w}/summary.json ${w}/bundle.tar.gz > ${tmpFile} && sha256sum -c ${tmpFile}`,
            }),
          ],
        ),
        mkStep(
          'Reading generated summary.json.',
          'Inspecting summary output.',
          [tc('read', { path: `${w}/summary.json` })],
        ),
        mkStep(
          'Light shell pipeline completed cleanly.',
          `Processed telemetry and verified archive checksums in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype3GitWorkflow(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_git_${pad}_${slug}`
    return mkTrace({
      id: `exec:coding-terminal:git-workflow-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Light Git] Branch & Diff Lifecycle ${pad} (${slug})`,
      initialPrompt: `Initialize a git repo in ${w}, commit a module, edit it, inspect diff, and commit cleanly.`,
      steps: [
        mkStep(
          `Writing initial script and README in ${w}.`,
          `Scaffolding \`${w}/calc.py\` and \`${w}/README.md\`.`,
          [
            tc('write', {
              path: `${w}/calc.py`,
              content: `def scale(x: int) -> int:\n    return x * ${idx + 1}\n\nif __name__ == "__main__":\n    print(scale(10))\n`,
            }),
            tc('write', { path: `${w}/README.md`, content: `# Git Workflow ${slug}\n\nInitial version.\n` }),
          ],
        ),
        mkStep(
          'Initializing git repo and making initial commit.',
          'Committing baseline.',
          [
            tc('bash', {
              command: `cd ${w} && ([ -d .git ] || git init -q) && git config user.email "bench@dsh.local" && git config user.name "DSH Bench" && git add -A && (git diff --cached --quiet || git commit -q -m "init ${slug}")`,
            }),
          ],
        ),
        mkStep(
          'Adding offset parameter via edit.',
          'Editing calc.py.',
          [
            tc('edit', {
              path: `${w}/calc.py`,
              old_string: `def scale(x: int) -> int:\n    return x * ${idx + 1}`,
              new_string: `def scale(x: int, offset: int = 0) -> int:\n    return x * ${idx + 1} + offset`,
            }),
          ],
        ),
        mkStep(
          'Inspecting git diff, running python3 script, and committing.',
          'Verifying diff and committing update.',
          [
            tc('bash', {
              command: `python3 ${w}/calc.py && cd ${w} && git diff --stat && git add calc.py && (git diff --cached --quiet || git commit -q -m "add offset param") && git log --oneline -n 5`,
            }),
          ],
        ),
        mkStep(
          'Auditing final symbol via grep.',
          'Checking symbol presence.',
          [tc('grep', { pattern: 'offset', path: `${w}/calc.py` })],
        ),
        mkStep(
          'Git workflow verified cleanly.',
          `Completed idempotent git lifecycle and verified \`scale()\` in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype4SqliteAnalytics(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_ops_${pad}_${slug}`
    const tmpSql = `/tmp/dsh_ops_${pad}_${slug}.sql`
    const schemaSql = [
      'CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, svc TEXT NOT NULL, latency_ms INTEGER NOT NULL, status INTEGER NOT NULL);',
      `DELETE FROM events;`,
      `INSERT INTO events (svc, latency_ms, status) VALUES ('${slug}-api', ${40 + idx}, 200), ('${slug}-api', ${85 + idx}, 200), ('${slug}-worker', ${120 + idx * 2}, 200), ('${slug}-worker', ${310 + idx}, 500);`,
    ].join('\n')
    return mkTrace({
      id: `exec:tool-orchestration:sqlite-analytics-${pad}-${slug}`,
      category: 'tool-orchestration',
      title: `[Light SQLite] Telemetry DDL & Queries ${pad} (${slug})`,
      initialPrompt: `Build a SQLite telemetry database in ${w}, run aggregations, and export JSON summary.`,
      steps: [
        mkStep(
          `Writing SQL schema and seed statements into ${w}/schema.sql.`,
          `Writing \`${w}/schema.sql\`.`,
          [tc('write', { path: `${w}/schema.sql`, content: `${schemaSql}\n` })],
        ),
        mkStep(
          'Creating SQLite database, writing verification query in /tmp, and exporting JSON metrics.',
          'Running SQLite schema and analytics query.',
          [
            tc('bash', {
              command: `sqlite3 ${w}/telemetry.db < ${w}/schema.sql && printf "SELECT svc, COUNT(*) AS n, ROUND(AVG(latency_ms),2) AS avg_ms FROM events GROUP BY svc ORDER BY svc;\n" > ${tmpSql} && sqlite3 -json ${w}/telemetry.db < ${tmpSql} > ${w}/report.json && jq '.' ${w}/report.json`,
            }),
          ],
        ),
        mkStep(
          'Appending an extra row via edit and re-running report.',
          'Updating seed script.',
          [
            tc('edit', {
              path: `${w}/schema.sql`,
              old_string: `('${slug}-worker', ${310 + idx}, 500);`,
              new_string: `('${slug}-worker', ${310 + idx}, 500), ('${slug}-edge', ${19 + idx}, 200);`,
            }),
          ],
        ),
        mkStep(
          'Re-running SQLite seed and verifying 3 service groups.',
          'Re-verifying SQLite report.',
          [
            tc('bash', {
              command: `sqlite3 ${w}/telemetry.db < ${w}/schema.sql && sqlite3 -json ${w}/telemetry.db < ${tmpSql} > ${w}/report.json && jq -e 'length == 3' ${w}/report.json`,
            }),
          ],
        ),
        mkStep(
          'Reading final JSON report.',
          'Reading report.json.',
          [tc('read', { path: `${w}/report.json` })],
        ),
        mkStep(
          'SQLite analytics completed cleanly.',
          `Verified 3-service SQLite telemetry aggregation in \`${w}/report.json\`.`,
        ),
      ],
    })
  })
}

function buildArchetype5PyNodeStdlib(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_std_${pad}_${slug}`
    const mult = idx + 2
    return mkTrace({
      id: `exec:coding-terminal:py-node-stdlib-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Light Polyglot] Python unittest + Node --test ${pad} (${slug})`,
      initialPrompt: `Implement matching hash-bucket helpers in Python and Node.js in ${w} and verify both test suites.`,
      steps: [
        mkStep(
          `Writing Python and Node.js implementations plus unit tests in ${w}.`,
          `Scaffolding polyglot modules in \`${w}\`.`,
          [
            tc('write', {
              path: `${w}/bucket.py`,
              content: `def bucket(n: int) -> int:\n    return (n * ${mult} + 7) % 97\n`,
            }),
            tc('write', {
              path: `${w}/test_bucket.py`,
              content: `import unittest\nfrom bucket import bucket\n\nclass TestBucket(unittest.TestCase):\n    def test_values(self):\n        for x in range(25):\n            self.assertEqual(bucket(x), (x * ${mult} + 7) % 97)\n\nif __name__ == "__main__":\n    unittest.main()\n`,
            }),
            tc('write', {
              path: `${w}/bucket.mjs`,
              content: `export function bucket(n) {\n  return (n * ${mult} + 7) % 97\n}\n`,
            }),
            tc('write', {
              path: `${w}/bucket.test.mjs`,
              content: `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { bucket } from './bucket.mjs'\n\ntest('bucket parity', () => {\n  for (let x = 0; x < 25; x++) assert.equal(bucket(x), (x * ${mult} + 7) % 97)\n})\n`,
            }),
          ],
        ),
        mkStep(
          'Running Python unittest and Node built-in test runner.',
          'Executing both test suites.',
          [
            tc('bash', {
              command: `PYTHONPATH=${w} python3 -m unittest discover -s ${w} -p "test_*.py" -v && node --test ${w}/bucket.test.mjs`,
            }),
          ],
        ),
        mkStep(
          'Checking cross-language output parity via bash.',
          'Verifying parity between Python and Node.',
          [
            tc('bash', {
              command: `py_out=$(PYTHONPATH=${w} python3 -c "from bucket import bucket; print(','.join(str(bucket(i)) for i in range(10)))") && js_out=$(node -e "import('./${w}/bucket.mjs').then(m => console.log(Array.from({length:10}, (_,i)=>m.bucket(i)).join(',')))") && test "$py_out" = "$js_out" && echo "PARITY_OK $py_out"`,
            }),
          ],
        ),
        mkStep(
          'Auditing files via glob.',
          'Listing workspace files.',
          [tc('glob', { pattern: `${w}/*` })],
        ),
        mkStep(
          'Polyglot verification succeeded.',
          `Verified 100% Python + Node.js output parity in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype6PyTdd(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_py_${pad}_${slug}`
    const tmpBench = `/tmp/dsh_bench_py_${pad}_${slug}.py`
    const cap = 50 + idx * 5
    return mkTrace({
      id: `exec:coding-terminal:py-tdd-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Heavy Pytest] Algorithm & Microbench ${pad} (${slug})`,
      initialPrompt: `Implement a bounded sliding-window stats library in ${w}, verify with pytest, optimize, and benchmark via /tmp.`,
      steps: [
        mkStep(
          `Creating directory layout and initial Python implementation in ${w}.`,
          `Scaffolding \`${w}/window.py\` and \`${w}/tests/test_window.py\`.`,
          [
            tc('write', {
              path: `${w}/window.py`,
              content: `from collections import deque\n\nclass RollingStats:\n    def __init__(self, cap: int = ${cap}):\n        self.cap = cap\n        self.buf: deque[float] = deque()\n        self.total = 0.0\n\n    def push(self, x: float) -> None:\n        self.buf.append(float(x))\n        self.total += float(x)\n        if len(self.buf) > self.cap:\n            self.total -= self.buf.popleft()\n\n    def mean(self) -> float:\n        return self.total / len(self.buf) if self.buf else 0.0\n`,
            }),
            tc('write', {
              path: `${w}/tests/test_window.py`,
              content: `import pathlib, sys\nsys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))\nfrom window import RollingStats\n\ndef test_rolling_mean():\n    rs = RollingStats(cap=4)\n    for v in [10, 20, 30, 40, 50]:\n        rs.push(v)\n    assert abs(rs.mean() - 35.0) < 1e-9\n`,
            }),
          ],
        ),
        mkStep(
          'Running baseline pytest suite.',
          'Executing pytest.',
          [tc('bash', { command: `pytest -q ${w}/tests` })],
        ),
        mkStep(
          'Adding count() and reset() methods via edit.',
          'Extending RollingStats API.',
          [
            tc('read', { path: `${w}/window.py` }),
            tc('edit', {
              path: `${w}/window.py`,
              old_string: '    def mean(self) -> float:\n        return self.total / len(self.buf) if self.buf else 0.0',
              new_string:
                '    def mean(self) -> float:\n        return self.total / len(self.buf) if self.buf else 0.0\n\n    def count(self) -> int:\n        return len(self.buf)\n\n    def reset(self) -> None:\n        self.buf.clear()\n        self.total = 0.0',
            }),
          ],
        ),
        mkStep(
          'Adding unit test for count() and reset().',
          'Extending tests.',
          [
            tc('edit', {
              path: `${w}/tests/test_window.py`,
              old_string: '    assert abs(rs.mean() - 35.0) < 1e-9',
              new_string:
                '    assert abs(rs.mean() - 35.0) < 1e-9\n    assert rs.count() == 4\n    rs.reset()\n    assert rs.count() == 0 and rs.mean() == 0.0',
            }),
          ],
        ),
        mkStep(
          'Writing /tmp microbenchmark script and running pytest + benchmark.',
          'Running pytest and /tmp benchmark.',
          [
            tc('bash', {
              command: `pytest -v ${w}/tests && cat > ${tmpBench} << 'PYEOF'\nimport sys\nsys.path.insert(0, '${w}')\nfrom window import RollingStats\nrs = RollingStats(cap=${cap})\nfor i in range(2000):\n    rs.push(i * 0.5)\nassert rs.count() == ${cap}\nprint('BENCH_OK', round(rs.mean(), 3))\nPYEOF\npython3 ${tmpBench}`,
            }),
          ],
        ),
        mkStep(
          'Auditing symbol definitions with grep.',
          'Auditing methods.',
          [tc('grep', { pattern: 'def ', path: `${w}/window.py` })],
        ),
        mkStep(
          'Python TDD and microbenchmark passed.',
          `Verified \`RollingStats\` with pytest and /tmp benchmark in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype7CppMake(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_cpp_${pad}_${slug}`
    const tmpGen = `/tmp/dsh_cpp_gen_${pad}_${slug}.py`
    const factor = idx + 3
    return mkTrace({
      id: `exec:coding-terminal:cpp-make-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Heavy C++17] g++ -O2 + Makefile ${pad} (${slug})`,
      initialPrompt: `Compile a C++17 accumulator binary with g++ -O2 -Wall -Wextra -Werror and Makefile in ${w}, then test it.`,
      steps: [
        mkStep(
          `Writing C++17 source and Makefile in ${w}.`,
          `Scaffolding \`${w}/main.cpp\` and \`${w}/Makefile\`.`,
          [
            tc('write', {
              path: `${w}/main.cpp`,
              content: `#include <cassert>\n#include <iostream>\n#include <vector>\n\nlong long weighted_sum(const std::vector<long long>& xs) {\n    long long acc = 0;\n    for (std::size_t i = 0; i < xs.size(); ++i) {\n        acc += xs[i] * static_cast<long long>(i + ${factor});\n    }\n    return acc;\n}\n\nint main() {\n    std::vector<long long> v = {1, 2, 3, 4, 5};\n    long long expected = 1*${factor} + 2*${factor + 1} + 3*${factor + 2} + 4*${factor + 3} + 5*${factor + 4};\n    long long got = weighted_sum(v);\n    assert(got == expected);\n    std::cout << "CPP_OK " << got << "\\n";\n    return 0;\n}\n`,
            }),
            tc('write', {
              path: `${w}/Makefile`,
              content: `CXX = g++\nCXXFLAGS = -std=c++17 -O2 -Wall -Wextra -Werror\n\nall: app\n\napp: main.cpp\n\t$(CXX) $(CXXFLAGS) -o app main.cpp\n\nclean:\n\trm -f app\n`,
            }),
          ],
        ),
        mkStep(
          'Compiling and running C++17 binary via make.',
          'Building and executing C++ binary.',
          [tc('bash', { command: `make -C ${w} && ./${w}/app` })],
        ),
        mkStep(
          'Adding empty-vector assertion via edit and rebuilding.',
          'Extending C++ self-tests.',
          [
            tc('edit', {
              path: `${w}/main.cpp`,
              old_string: '    assert(got == expected);',
              new_string: '    assert(weighted_sum({}) == 0);\n    assert(got == expected);',
            }),
          ],
        ),
        mkStep(
          'Rebuilding cleanly and verifying output with a /tmp Python checker.',
          'Rebuilding and running /tmp verifier.',
          [
            tc('bash', {
              command: `make -C ${w} clean && make -C ${w} && cat > ${tmpGen} << 'PYEOF'\nimport subprocess\nout = subprocess.check_output(['./${w}/app'], text=True).strip()\nassert out.startswith('CPP_OK '), out\nprint('VERIFIED', out)\nPYEOF\npython3 ${tmpGen}`,
            }),
          ],
        ),
        mkStep(
          'Inspecting generated Makefile and source via read.',
          'Reading build files.',
          [tc('read', { path: `${w}/Makefile` })],
        ),
        mkStep(
          'C++17 build and tests passed.',
          `Compiled and verified C++17 binary in \`${w}\` with \`-Wall -Wextra -Werror\`.`,
        ),
      ],
    })
  })
}

function buildArchetype8WebTsEsbuild(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_web_${pad}_${slug}`
    return mkTrace({
      id: `exec:coding-terminal:web-ts-esbuild-${pad}-${slug}`,
      category: 'coding-terminal',
      title: `[Heavy Frontend] TypeScript + esbuild Bundle ${pad} (${slug})`,
      initialPrompt: `Build a TypeScript widget formatter in ${w}, bundle with esbuild, and verify with node --test.`,
      steps: [
        mkStep(
          `Writing TypeScript module and Node test harness in ${w}.`,
          `Scaffolding \`${w}/src/widget.ts\` and \`${w}/widget.test.mjs\`.`,
          [
            tc('write', {
              path: `${w}/src/widget.ts`,
              content: `export interface MetricCard {\n  label: string\n  value: number\n  unit: string\n}\n\nexport function renderCard(card: MetricCard): string {\n  const pct = Math.round(card.value * 100) / 100\n  return \`[\${card.label}] \${pct}\${card.unit}\`\n}\n`,
            }),
            tc('write', {
              path: `${w}/widget.test.mjs`,
              content: `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { renderCard } from './dist/widget.mjs'\n\ntest('renderCard formats cleanly', () => {\n  assert.equal(renderCard({ label: '${slug}', value: ${idx}.456, unit: 'ms' }), '[${slug}] ${idx}.46ms')\n})\n`,
            }),
          ],
        ),
        mkStep(
          'Bundling TypeScript module with esbuild and running node --test.',
          'Bundling with esbuild and testing.',
          [
            tc('bash', {
              command: `mkdir -p ${w}/dist && esbuild ${w}/src/widget.ts --bundle --format=esm --platform=node --outfile=${w}/dist/widget.mjs && node --test ${w}/widget.test.mjs`,
            }),
          ],
        ),
        mkStep(
          'Adding escape guard in widget.ts via edit.',
          'Hardening label formatting.',
          [
            tc('edit', {
              path: `${w}/src/widget.ts`,
              old_string: '  return `[${card.label}] ${pct}${card.unit}`',
              new_string: '  const safeLabel = card.label.trim()\n  return `[${safeLabel}] ${pct}${card.unit}`',
            }),
          ],
        ),
        mkStep(
          'Re-bundling with esbuild and re-running node --test.',
          'Rebuilding bundle and verifying.',
          [
            tc('bash', {
              command: `esbuild ${w}/src/widget.ts --bundle --format=esm --platform=node --outfile=${w}/dist/widget.mjs && node --test ${w}/widget.test.mjs`,
            }),
          ],
        ),
        mkStep(
          'Inspecting bundled output.',
          'Reading dist output.',
          [tc('read', { path: `${w}/dist/widget.mjs` })],
        ),
        mkStep(
          'TypeScript esbuild bundle verified.',
          `Bundled and verified \`${w}/dist/widget.mjs\` cleanly with esbuild and \`node --test\`.`,
        ),
      ],
    })
  })
}

function buildArchetype9FastApiUserEnv(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_api_${pad}_${slug}`
    const cliName = `dsh-cli-${pad}-${slug}`
    return mkTrace({
      id: `exec:tool-orchestration:fastapi-userenv-${pad}-${slug}`,
      category: 'tool-orchestration',
      title: `[Heavy FastAPI + /opt/user-env] Service ${pad} (${slug})`,
      initialPrompt: `Build an offline FastAPI microservice in ${w}, test with httpx TestClient/pytest, and install ${cliName} into /opt/user-env/bin.`,
      steps: [
        mkStep(
          `Checking FastAPI/httpx availability and creating ${w}/tests.`,
          `Preparing \`${w}\`.`,
          [
            tc('bash', {
              command: `mkdir -p ${w}/tests /opt/user-env/bin && python3 -c "import fastapi, httpx; print(fastapi.__version__, httpx.__version__)"`,
            }),
          ],
        ),
        mkStep(
          `Writing FastAPI app and offline TestClient pytest suite in ${w}.`,
          `Scaffolding \`${w}/app.py\` and \`${w}/tests/test_api.py\`.`,
          [
            tc('write', {
              path: `${w}/app.py`,
              content: `from fastapi import FastAPI, HTTPException\n\napp = FastAPI(title="${slug}-service", version="1.${idx}.0")\nSTORE: dict[str, dict] = {}\n\n@app.get("/health")\ndef health():\n    return {"ok": True, "service": "${slug}", "count": len(STORE)}\n\n@app.post("/items", status_code=201)\ndef create_item(item_id: str, value: int = ${idx}):\n    if item_id in STORE:\n        raise HTTPException(status_code=409, detail="dup")\n    STORE[item_id] = {"id": item_id, "value": value}\n    return STORE[item_id]\n`,
            }),
            tc('write', {
              path: `${w}/tests/test_api.py`,
              content: `import pathlib, sys\nsys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))\nfrom fastapi.testclient import TestClient\nfrom app import app, STORE\n\ndef test_service():\n    STORE.clear()\n    c = TestClient(app)\n    assert c.get("/health").json()["ok"] is True\n    assert c.post("/items?item_id=k1&value=9").status_code == 201\n    assert c.post("/items?item_id=k1&value=9").status_code == 409\n`,
            }),
          ],
        ),
        mkStep(
          'Running pytest and exporting OpenAPI contract.',
          'Testing FastAPI service and exporting openapi.json.',
          [
            tc('bash', {
              command: `pytest -q ${w}/tests && PYTHONPATH=${w} python3 -c "import json, app; open('${w}/openapi.json','w').write(json.dumps(app.app.openapi(), indent=2))"`,
            }),
          ],
        ),
        mkStep(
          `Installing per-user CLI ${cliName} into /opt/user-env/bin and verifying execution.`,
          `Installing \`${cliName}\`.`,
          [
            tc('bash', {
              command: `cat > /opt/user-env/bin/${cliName} << 'SHEOF'\n#!/bin/sh\nset -eu\npython3 -c "import json; d=json.load(open('${w}/openapi.json')); print('CLI_OK', d['info']['title'], len(d['paths']))"\nSHEOF\nchmod +x /opt/user-env/bin/${cliName} && /opt/user-env/bin/${cliName}`,
            }),
          ],
        ),
        mkStep(
          'Auditing OpenAPI paths with jq.',
          'Inspecting exported OpenAPI paths.',
          [tc('bash', { command: `jq '.paths | keys' ${w}/openapi.json` })],
        ),
        mkStep(
          'FastAPI and /opt/user-env continuity verified.',
          `Verified offline FastAPI service, OpenAPI export, and \`/opt/user-env/bin/${cliName}\` in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype10ScienceNumpy(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_dcf_${pad}_${slug}`
    return mkTrace({
      id: `exec:finance-docs:science-numpy-${pad}-${slug}`,
      category: 'finance-docs',
      title: `[Heavy Quant] NumPy/Pandas/SciPy Monte Carlo ${pad} (${slug})`,
      initialPrompt: `Run a deterministic Monte Carlo simulation using numpy, pandas, scipy, and matplotlib in ${w}.`,
      steps: [
        mkStep(
          `Writing quantitative Monte Carlo simulation script in ${w}/sim.py.`,
          `Writing \`${w}/sim.py\`.`,
          [
            tc('write', {
              path: `${w}/sim.py`,
              content: `import json, numpy as np, pandas as pd\nfrom scipy import stats\nimport matplotlib\nmatplotlib.use("Agg")\nimport matplotlib.pyplot as plt\n\nrng = np.random.default_rng(${1000 + idx})\nreturns = rng.normal(loc=0.0005, scale=0.012, size=(500, 60))\npaths = 100.0 * np.exp(np.cumsum(returns, axis=1))\nterminal = paths[:, -1]\ndf = pd.DataFrame({"terminal": terminal})\nsummary = {\n    "slug": "${slug}",\n    "mean": round(float(df["terminal"].mean()), 4),\n    "p05": round(float(np.percentile(terminal, 5)), 4),\n    "p95": round(float(np.percentile(terminal, 95)), 4),\n    "skew": round(float(stats.skew(terminal)), 4),\n}\nopen("${w}/summary.json", "w").write(json.dumps(summary, indent=2))\nfig, ax = plt.subplots(figsize=(5, 3))\nax.hist(terminal, bins=25)\nfig.savefig("${w}/dist.png", dpi=80)\nplt.close(fig)\nprint("SIM_OK", summary["mean"])\n`,
            }),
          ],
        ),
        mkStep(
          'Running Monte Carlo simulation and chart export.',
          'Executing simulation.',
          [tc('bash', { command: `MPLBACKEND=Agg python3 ${w}/sim.py && ls -lh ${w}/summary.json ${w}/dist.png` })],
        ),
        mkStep(
          'Reading summary.json and auditing fields with jq.',
          'Inspecting simulation output.',
          [
            tc('read', { path: `${w}/summary.json` }),
            tc('bash', { command: `jq -e '.p95 > .p05' ${w}/summary.json` }),
          ],
        ),
        mkStep(
          'Quant simulation verified.',
          `Completed deterministic NumPy/Pandas/SciPy Monte Carlo run and chart export in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype11OfficeFinance(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_fin_${pad}_${slug}`
    const tmpSha = `/tmp/dsh_fin_${pad}_${slug}.sha256`
    return mkTrace({
      id: `exec:finance-docs:office-finance-${pad}-${slug}`,
      category: 'finance-docs',
      title: `[Heavy Finance Office] Excel + PDF + PyMuPDF ${pad} (${slug})`,
      initialPrompt: `Generate an openpyxl Excel workbook and reportlab PDF memo in ${w}, verify with PyMuPDF/pdftoppm, and checksum via /tmp.`,
      steps: [
        mkStep(
          `Writing Excel & PDF generator script in ${w}/build_pack.py.`,
          `Writing \`${w}/build_pack.py\`.`,
          [
            tc('write', {
              path: `${w}/build_pack.py`,
              content: `import openpyxl\nfrom reportlab.pdfgen import canvas\nimport fitz\n\nwb = openpyxl.Workbook()\nws = wb.active\nws.title = "Model"\nws.append(["Quarter", "Revenue", "EBITDA"])\nfor q in range(1, 5):\n    rev = (100 + ${idx} * 5) * q\n    ws.append([f"Q{q}", rev, round(rev * 0.28, 2)])\nwb.save("${w}/risk_model.xlsx")\n\nc = canvas.Canvas("${w}/investment_memo.pdf")\nc.drawString(72, 740, "Investment Memo: ${slug} (v${idx})")\nc.drawString(72, 715, "All quarterly figures verified offline.")\nc.save()\n\ndoc = fitz.open("${w}/investment_memo.pdf")\nassert len(doc) == 1 and "${slug}" in doc[0].get_text()\nprint("FIN_PACK_OK", len(doc))\n`,
            }),
          ],
        ),
        mkStep(
          'Executing openpyxl + reportlab + PyMuPDF verification and rendering page PNG via pdftoppm.',
          'Building Excel/PDF artifacts and verifying via pdftoppm.',
          [
            tc('bash', {
              command: `python3 ${w}/build_pack.py && pdftoppm -png -r 72 ${w}/investment_memo.pdf ${w}/page && ls -lh ${w}/risk_model.xlsx ${w}/investment_memo.pdf ${w}/page-1.png`,
            }),
          ],
        ),
        mkStep(
          'Recording and verifying sha256 checksums via /tmp.',
          'Verifying artifact checksums.',
          [
            tc('bash', {
              command: `sha256sum ${w}/risk_model.xlsx ${w}/investment_memo.pdf > ${tmpSha} && sha256sum -c ${tmpSha}`,
            }),
          ],
        ),
        mkStep(
          'Listing workspace deliverables with glob.',
          'Auditing deliverables.',
          [tc('glob', { pattern: `${w}/*` })],
        ),
        mkStep(
          'Finance Office pack verified cleanly.',
          `Generated and verified Excel, PDF, and rendered PNG artifacts in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype12OfficeQbr(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_qbr_${pad}_${slug}`
    const tmpSha = `/tmp/dsh_qbr_${pad}_${slug}.sha256`
    return mkTrace({
      id: `exec:workplace-office:office-qbr-${pad}-${slug}`,
      category: 'workplace-office',
      title: `[Heavy Office] DOCX + PPTX Executive Pack ${pad} (${slug})`,
      initialPrompt: `Generate an executive brief (.docx) and QBR deck (.pptx) in ${w}, validate both programmatically, and checksum via /tmp.`,
      steps: [
        mkStep(
          `Writing python-docx + python-pptx builder in ${w}/make_qbr.py.`,
          `Writing \`${w}/make_qbr.py\`.`,
          [
            tc('write', {
              path: `${w}/make_qbr.py`,
              content: `from docx import Document\nfrom pptx import Presentation\n\ndoc = Document()\ndoc.add_heading("QBR Executive Brief - ${slug}", level=1)\ndoc.add_paragraph("Prepared offline for review cycle ${idx}.")\ndoc.save("${w}/executive_brief.docx")\n\nprs = Presentation()\nslide = prs.slides.add_slide(prs.slide_layouts[0])\nslide.shapes.title.text = "QBR Deck: ${slug}"\nprs.save("${w}/qbr_deck.pptx")\n\nassert len(Document("${w}/executive_brief.docx").paragraphs) >= 2\nassert len(Presentation("${w}/qbr_deck.pptx").slides) == 1\nprint("QBR_OK")\n`,
            }),
          ],
        ),
        mkStep(
          'Running DOCX/PPTX generation and validation.',
          'Building Office documents.',
          [tc('bash', { command: `python3 ${w}/make_qbr.py` })],
        ),
        mkStep(
          'Checksumming executive artifacts via /tmp.',
          'Verifying Office checksums.',
          [
            tc('bash', {
              command: `sha256sum ${w}/executive_brief.docx ${w}/qbr_deck.pptx > ${tmpSha} && sha256sum -c ${tmpSha}`,
            }),
          ],
        ),
        mkStep(
          'Auditing output directory via glob.',
          'Checking outputs.',
          [tc('glob', { pattern: `${w}/*` })],
        ),
        mkStep(
          'Executive QBR pack verified.',
          `Generated and verified \`executive_brief.docx\` and \`qbr_deck.pptx\` in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype13MlSklearn(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const w = `work_ml_${pad}_${slug}`
    const tmpScorer = `/tmp/dsh_score_ml_${pad}_${slug}.py`
    return mkTrace({
      id: `exec:search-swarm:ml-sklearn-${pad}-${slug}`,
      category: 'search-swarm',
      title: `[Heavy ML + Search] Offline Corpus Ranker ${pad} (${slug})`,
      initialPrompt: `Train an offline scikit-learn text/feature classifier in ${w}, index corpus in SQLite FTS5, and score via /tmp.`,
      steps: [
        mkStep(
          `Writing offline sklearn + SQLite FTS5 corpus ranking script in ${w}/train_rank.py.`,
          `Writing \`${w}/train_rank.py\`.`,
          [
            tc('write', {
              path: `${w}/train_rank.py`,
              content: `import json, sqlite3\nfrom sklearn.datasets import make_classification\nfrom sklearn.linear_model import LogisticRegression\nfrom sklearn.metrics import accuracy_score\n\nX, y = make_classification(n_samples=240, n_features=8, n_informative=5, random_state=${40 + idx})\nclf = LogisticRegression(max_iter=300).fit(X[:180], y[:180])\nacc = float(accuracy_score(y[180:], clf.predict(X[180:])))\n\ncon = sqlite3.connect("${w}/corpus.db")\ncon.execute("CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(title, body)")\ncon.execute("DELETE FROM docs")\ncon.execute("INSERT INTO docs VALUES (?, ?)", ("${slug} guide", "offline search ranking telemetry pipeline"))\ncon.commit()\nhits = con.execute("SELECT title FROM docs WHERE docs MATCH 'ranking'").fetchall()\nassert len(hits) == 1\nopen("${w}/metrics.json", "w").write(json.dumps({"slug": "${slug}", "acc": round(acc, 4), "fts_hits": len(hits)}, indent=2))\nprint("ML_OK", round(acc, 4))\n`,
            }),
          ],
        ),
        mkStep(
          'Training classifier, indexing FTS5, and verifying with /tmp scorer.',
          'Executing training and /tmp scorer.',
          [
            tc('bash', {
              command: `python3 ${w}/train_rank.py && cat > ${tmpScorer} << 'PYEOF'\nimport json\nm = json.load(open('${w}/metrics.json'))\nassert m['acc'] >= 0.5 and m['fts_hits'] == 1, m\nprint('SCORE_PASS', m)\nPYEOF\npython3 ${tmpScorer}`,
            }),
          ],
        ),
        mkStep(
          'Reading metrics.json.',
          'Inspecting metrics.',
          [tc('read', { path: `${w}/metrics.json` })],
        ),
        mkStep(
          'ML and FTS5 ranking complete.',
          `Verified scikit-learn classifier and SQLite FTS5 corpus search in \`${w}\`.`,
        ),
      ],
    })
  })
}

function buildArchetype14ComplianceWritingAndLong(): NativeTrace[] {
  return VARIANT_SLUGS.map((slug, i) => {
    const idx = i + 1
    const pad = String(idx).padStart(2, '0')
    const isSocial = idx <= 8
    const category: ScenarioCategoryId = isSocial ? 'social-safety' : 'writing-content'
    const isLongTier = idx <= 3 || (idx >= 9 && idx <= 11)
    const w = isSocial ? `work_sec_${pad}_${slug}` : `work_doc_${pad}_${slug}`

    if (isLongTier) {
      // 31-step `long` depth-tier trace exercising pure-FS + light bash + 64 KiB stdout streaming
      const steps: TraceStep[] = []
      steps.push(
        mkStep(
          `Bootstrapping multi-stage ${isSocial ? 'compliance audit' : 'RFC specification'} workspace in ${w}.`,
          `Creating initial document in \`${w}/document.md\`.`,
          [
            tc('write', {
              path: `${w}/document.md`,
              content: `# ${isSocial ? 'PII Redaction Audit' : 'Architecture RFC'} ${pad} (${slug})\n\n<!-- SECTION_ANCHOR -->\n`,
            }),
          ],
        ),
      )
      for (let sec = 1; sec <= 14; sec++) {
        steps.push(
          mkStep(
            `Appending verified section ${sec} to ${w}/document.md.`,
            `Adding section ${sec}.`,
            [
              tc('edit', {
                path: `${w}/document.md`,
                old_string: '<!-- SECTION_ANCHOR -->',
                new_string: `## Section ${sec}: Checkpoint ${slug}-${sec}\nStatus: VERIFIED_${sec}\n\n<!-- SECTION_ANCHOR -->`,
              }),
            ],
          ),
        )
        steps.push(
          mkStep(
            `Auditing section ${sec} via grep.`,
            `Verifying section ${sec}.`,
            [tc('grep', { pattern: `VERIFIED_${sec}`, path: `${w}/document.md` })],
          ),
        )
      }
      // Step 30: Large ~64 KiB deterministic stdout stress test (backpressure + SSE chunking)
      steps.push(
        mkStep(
          'Emitting deterministic 64 KiB verification digest to exercise stdout streaming.',
          'Running 64 KiB stdout verification.',
          [
            tc('bash', {
              command: `python3 -c "line='DIGEST_${slug}_' + 'X'*50 + '\\n'; print(line * 1000, end='')" && wc -l ${w}/document.md`,
            }),
          ],
        ),
      )
      steps.push(
        mkStep(
          'Reading final document and completing 31-step trace.',
          `Completed 31-step ${category} trace in \`${w}\` with 14 verified checkpoints and 64 KiB stdout stress check.`,
        ),
      )
      return mkTrace({
        id: `exec:${category}:${isSocial ? 'compliance-long' : 'writing-long'}-${pad}-${slug}`,
        category,
        title: `[Long 31-Step] ${isSocial ? 'PII Compliance Audit' : 'RFC Synthesis'} ${pad} (${slug})`,
        initialPrompt: `Build and verify a 14-section ${isSocial ? 'compliance audit' : 'RFC'} in ${w} with large stdout verification.`,
        steps,
      })
    }

    if (isSocial) {
      return mkTrace({
        id: `exec:social-safety:pii-audit-${pad}-${slug}`,
        category: 'social-safety',
        title: `[Light Safety] PII Redaction & 64KiB Audit ${pad} (${slug})`,
        initialPrompt: `Redact synthetic email/phone tokens in ${w}/raw.log, verify zero leaks, and emit audit digest.`,
        steps: [
          mkStep(
            `Writing synthetic log containing mock PII tokens in ${w}/raw.log.`,
            `Writing \`${w}/raw.log\`.`,
            [
              tc('write', {
                path: `${w}/raw.log`,
                content: `2027-01-02 user=alice_${slug}@example.test phone=555-01${pad} action=login\n2027-01-02 user=bob_${slug}@example.test phone=555-02${pad} action=export\n`,
              }),
            ],
          ),
          mkStep(
            'Redacting email and phone patterns with Python stdlib and asserting zero remaining leaks.',
            'Running PII redaction.',
            [
              tc('bash', {
                command: `python3 -c "import re; s=open('${w}/raw.log').read(); r=re.sub(r'[\\w.+-]+@[\\w.-]+','[REDACTED_EMAIL]',s); r=re.sub(r'\\b555-\\d{4}\\b','[REDACTED_PHONE]',r); open('${w}/clean.log','w').write(r); assert '@' not in r and '555-' not in r; print('PII_CLEAN_OK')"`,
              }),
            ],
          ),
          mkStep(
            'Verifying REDACTED markers via grep and reading clean.log.',
            'Auditing clean log.',
            [
              tc('grep', { pattern: 'REDACTED_EMAIL', path: `${w}/clean.log` }),
              tc('read', { path: `${w}/clean.log` }),
            ],
          ),
          mkStep(
            'Emitting 64 KiB audit payload to validate large stdout handling.',
            'Running stdout throughput check.',
            [
              tc('bash', {
                command: `python3 -c "print(('AUDIT_${slug}_OK_' + '0'*48 + '\\n') * 1000, end='')"`,
              }),
            ],
          ),
          mkStep(
            'PII audit completed.',
            `Redacted all synthetic PII tokens and verified zero leaks in \`${w}/clean.log\`.`,
          ),
        ],
      })
    }

    return mkTrace({
      id: `exec:writing-content:rfc-draft-${pad}-${slug}`,
      category: 'writing-content',
      title: `[Light Writing] Technical RFC Draft ${pad} (${slug})`,
      initialPrompt: `Draft and revise a structured technical RFC in ${w}/rfc.md and validate Markdown headings.`,
      steps: [
        mkStep(
          `Drafting technical RFC in ${w}/rfc.md.`,
          `Writing \`${w}/rfc.md\`.`,
          [
            tc('write', {
              path: `${w}/rfc.md`,
              content: `# RFC-${pad}: ${slug} Transport Protocol\n\n## Summary\nDraft proposal.\n\n## Verification\n- Pending\n`,
            }),
          ],
        ),
        mkStep(
          'Revising Verification checklist via edit.',
          'Updating RFC checklist.',
          [
            tc('edit', {
              path: `${w}/rfc.md`,
              old_string: '- Pending',
              new_string: '- Verified deterministic framing\n- Verified backpressure bounds',
            }),
          ],
        ),
        mkStep(
          'Validating Markdown heading count via bash and reading final RFC.',
          'Checking RFC structure.',
          [
            tc('bash', { command: `grep -c '^##' ${w}/rfc.md | grep -q '^2$' && wc -w ${w}/rfc.md` }),
            tc('read', { path: `${w}/rfc.md` }),
          ],
        ),
        mkStep(
          'RFC draft verified.',
          `Completed and validated technical RFC in \`${w}/rfc.md\`.`,
        ),
      ],
    })
  })
}

let cachedBuiltinExecutableTraces: readonly NativeTrace[] | null = null

/**
 * Returns 210 zero-download, 100% offline-executable NativeTrace items spanning all 7
 * scenario categories, all 3 depth tiers (`short`/`medium`/`long`), and both `light` & `heavy`
 * bwrap sandboxes.
 */
export function buildBuiltinExecutableTraces(): readonly NativeTrace[] {
  if (cachedBuiltinExecutableTraces) return cachedBuiltinExecutableTraces
  const traces: NativeTrace[] = [
    ...buildArchetype1PureFs(),
    ...buildArchetype2ShellText(),
    ...buildArchetype3GitWorkflow(),
    ...buildArchetype4SqliteAnalytics(),
    ...buildArchetype5PyNodeStdlib(),
    ...buildArchetype6PyTdd(),
    ...buildArchetype7CppMake(),
    ...buildArchetype8WebTsEsbuild(),
    ...buildArchetype9FastApiUserEnv(),
    ...buildArchetype10ScienceNumpy(),
    ...buildArchetype11OfficeFinance(),
    ...buildArchetype12OfficeQbr(),
    ...buildArchetype13MlSklearn(),
    ...buildArchetype14ComplianceWritingAndLong(),
  ]
  cachedBuiltinExecutableTraces = traces
  return traces
}
