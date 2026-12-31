import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import {
  ALL_CATEGORIES,
  CassetteStore,
  compileSyncedRecord,
  computeRequestFingerprint,
  parseCategoryList,
  parseCategoryWeights,
  parseDatasetList,
  ScenarioCatalog,
  startMockLlmServer,
  validateProfile,
  type SampledScenarioPlan,
} from '../src/index.js'
import { assertSafeRelPath } from '../src/trace-compiler.js'
import { adaptToolCallArgs } from '../src/server.js'

interface ParsedSseResult {
  reasoning: string
  content: string
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  finishReason: string | null
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null
  frameCount: number
}

async function consumeChatSse(res: Response): Promise<ParsedSseResult> {
  assert.equal(res.status, 200)
  const text = await res.text()
  let reasoning = ''
  let content = ''
  const tcMap = new Map<number, { id: string; name: string; arguments: string }>()
  let finishReason: string | null = null
  let usage: ParsedSseResult['usage'] = null
  let frameCount = 0

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.startsWith('data: ')) continue
    const data = rawLine.slice(6).trim()
    if (data === '[DONE]') break
    const chunk = JSON.parse(data) as {
      choices?: Array<{
        delta?: {
          reasoning_content?: string
          content?: string
          tool_calls?: Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
        finish_reason?: string | null
      }>
      usage?: ParsedSseResult['usage']
    }
    frameCount++
    const choice = chunk.choices?.[0]
    if (choice?.delta?.reasoning_content) reasoning += choice.delta.reasoning_content
    if (choice?.delta?.content) content += choice.delta.content
    if (choice?.delta?.tool_calls) {
      for (const tc of choice.delta.tool_calls) {
        const idx = tc.index ?? 0
        const cur = tcMap.get(idx) ?? { id: '', name: '', arguments: '' }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.arguments += tc.function.arguments
        tcMap.set(idx, cur)
      }
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason
    if (chunk.usage) usage = chunk.usage
  }

  return {
    reasoning,
    content,
    toolCalls: [...tcMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    finishReason,
    usage,
    frameCount,
  }
}

/** Minimal real sandbox tool executor matching DSH / coding-agent tool schemas. */
function executeToolLocally(workDir: string, toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'bash') {
    const cmd = String(args.command ?? '')
    const res = spawnSync('bash', ['-lc', cmd], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', MPLBACKEND: 'Agg' },
    })
    return `exit_code=${res.status ?? -1}\nSTDOUT:\n${res.stdout ?? ''}\nSTDERR:\n${res.stderr ?? ''}`
  }
  if (toolName === 'write') {
    assert.ok(typeof args.file_path === 'string' && args.file_path.length > 0, 'write requires file_path')
    const rel = args.file_path.replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, String(args.content ?? ''), 'utf8')
    return `Wrote ${rel} (${Buffer.byteLength(String(args.content ?? ''), 'utf8')} bytes)`
  }
  if (toolName === 'read') {
    assert.ok(typeof args.file_path === 'string' && args.file_path.length > 0, 'read requires file_path')
    const rel = args.file_path.replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    return fs.readFileSync(full, 'utf8')
  }
  if (toolName === 'edit') {
    assert.ok(typeof args.file_path === 'string' && args.file_path.length > 0, 'edit requires file_path')
    const rel = args.file_path.replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    const oldStr = String(args.old_string ?? '')
    const newStr = String(args.new_string ?? '')
    assert.ok(oldStr.length > 0, 'edit requires old_string')
    const cur = fs.readFileSync(full, 'utf8')
    assert.ok(cur.includes(oldStr), `edit target missing in ${rel}`)
    fs.writeFileSync(full, cur.replace(oldStr, newStr), 'utf8')
    return `Edited ${rel}`
  }
  if (toolName === 'grep') {
    const pattern = new RegExp(String(args.pattern ?? ''), 'i')
    const rel = String(args.path ?? '').replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
    const matches = lines.filter((l) => pattern.test(l)).slice(0, 30)
    return matches.length > 0 ? matches.join('\n') : '(no matches)'
  }
  throw new Error(`Unsupported tool in test harness: ${toolName}`)
}

test('1. Selectable dataset validation rejects invalid IDs loudly (B5) and filters profiles/categories accurately', () => {
  assert.throws(() => parseDatasetList('convfinqa,does-not-exist'), /Unknown dataset ID/)
  assert.throws(() => parseCategoryList('finance,bogus-cat'), /Unknown category ID/)
  assert.throws(() => validateProfile('magic-profile'), /Invalid profile/)
  assert.throws(() => parseCategoryWeights('finance=-1'), /Invalid non-negative weight/)
  assert.throws(() => parseCategoryWeights('finance'), /Expected format/)

  const codingOnly = new ScenarioCatalog({
    profile: 'coding',
    catalogDir: path.join(os.tmpdir(), 'nonexistent-mock-llm-dir'),
  })
  assert.ok(codingOnly.scenarios.length >= 5)
  assert.ok(codingOnly.scenarios.every((s) => s.domain === 'coding'))

  const nonCodingOnly = new ScenarioCatalog({
    profile: 'non-coding',
    catalogDir: path.join(os.tmpdir(), 'nonexistent-mock-llm-dir'),
  })
  assert.ok(nonCodingOnly.scenarios.length >= 3)
  assert.ok(nonCodingOnly.scenarios.every((s) => s.domain === 'non-coding'))

  const financeOnly = new ScenarioCatalog({
    categories: ['finance'],
    catalogDir: path.join(os.tmpdir(), 'nonexistent-mock-llm-dir'),
  })
  assert.ok(financeOnly.scenarios.every((s) => s.category === 'finance'))
})

test('2. Discovery endpoints (/health, /metrics, /v1/models, /v1/datasets, /v1/scenarios/sample) & monotonic 200 tok/s pacing', async () => {
  const inst = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-test-v1',
    ttftMs: 40,
    tokPerSec: 200,
    selection: { profile: 'starter' },
  })
  const baseUrl = `http://127.0.0.1:${inst.port}`
  try {
    const dsRes = await fetch(`${baseUrl}/v1/datasets`)
    assert.equal(dsRes.status, 200)
    const dsJson = (await dsRes.json()) as { datasets: Array<{ id: string }>; totalLoadedScenarios: number }
    assert.equal(dsJson.datasets.length, 19)
    assert.equal(dsJson.totalLoadedScenarios, 8)

    const sampleRes = await fetch(`${baseUrl}/v1/scenarios/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 8, seed: 42, mode: 'weighted', userTag: 'u0' }),
    })
    assert.equal(sampleRes.status, 200)
    const sampled = (await sampleRes.json()) as { count: number; items: SampledScenarioPlan[] }
    assert.equal(sampled.count, 8)
    const cats = new Set(sampled.items.map((x) => x.category))
    for (const c of ALL_CATEGORIES) {
      assert.ok(cats.has(c), `Expected weighted sample of 8 to cover category "${c}"`)
    }

    // Auxiliary title prompt stays fast text-only even if it quotes a [MOCK|...] tag
    const titleRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-test-v1',
        stream: false,
        max_tokens: 40,
        messages: [
          { role: 'system', content: 'Create a concise title for an AI coding-assistant session.' },
          { role: 'user', content: sampled.items[0]!.turns[0]!.prompt },
        ],
      }),
    })
    assert.equal(titleRes.status, 200)
    const titleJson = (await titleRes.json()) as { choices: Array<{ finish_reason: string; message: { content: string } }> }
    assert.equal(titleJson.choices[0]?.finish_reason, 'stop')
    assert.ok(titleJson.choices[0]?.message.content.includes('Mock LLM'))

    // Measure monotonic pacing on a streamed interactive prompt
    const t0 = performance.now()
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-test-v1',
        stream: true,
        messages: [{ role: 'user', content: 'Summarize the loaded datasets cleanly.' }],
      }),
    })
    const parsed = await consumeChatSse(streamRes)
    const elapsedSec = (performance.now() - t0) / 1000
    assert.equal(parsed.finishReason, 'stop')
    assert.ok(parsed.reasoning.length > 30)
    assert.ok(parsed.content.includes('@dinkerlay/mock-llm'))
    assert.ok(parsed.usage && parsed.usage.completion_tokens > 40)
    // Verify realistic monotonic pacing (not instant 5000 tok/s, not stalled)
    const observedRate = parsed.usage!.completion_tokens / elapsedSec
    assert.ok(observedRate > 80 && observedRate < 420, `Observed rate ${observedRate.toFixed(1)} tok/s out of bounds`)

    const metricsRes = await fetch(`${baseUrl}/metrics`)
    assert.equal(metricsRes.status, 200)
    const metricsTxt = await metricsRes.text()
    assert.ok(metricsTxt.includes('mock_llm_requests_total'))
  } finally {
    await inst.close()
  }
})

test('3. End-to-End Real Multi-Turn Sandbox Round-Trip Across ALL 8 Categories + C5 Negative-Control Falsification', async () => {
  const inst = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-e2e-v1',
    ttftMs: 5,
    tokPerSec: 12000, // Fast pacing for CI test speed (pacing accuracy verified in test 2)
    selection: { profile: 'starter' },
  })
  const baseUrl = `http://127.0.0.1:${inst.port}`
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-e2e-'))

  try {
    const sampleRes = await fetch(`${baseUrl}/v1/scenarios/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 8, seed: 2026, mode: 'drain-all', userTag: 'ci' }),
    })
    const { items } = (await sampleRes.json()) as { items: SampledScenarioPlan[] }
    assert.equal(items.length, 8)

    for (const plan of items) {
      const messages: Array<Record<string, unknown>> = []
      for (const turn of plan.turns) {
        messages.push({ role: 'user', content: turn.prompt })
        let finalContent = ''
        for (let iter = 0; iter < 12; iter++) {
          const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'mock-e2e-v1', stream: true, messages }),
          })
          const parsed = await consumeChatSse(res)
          if (parsed.finishReason === 'tool_calls') {
            assert.ok(parsed.toolCalls.length > 0)
            messages.push({
              role: 'assistant',
              content: parsed.content,
              tool_calls: parsed.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: tc.arguments },
              })),
            })
            for (const tc of parsed.toolCalls) {
              const args = JSON.parse(tc.arguments) as Record<string, unknown>
              const out = executeToolLocally(tmpWork, tc.name, args)
              messages.push({ role: 'tool', tool_call_id: tc.id, content: out })
            }
          } else {
            finalContent = parsed.content
            messages.push({ role: 'assistant', content: finalContent })
            break
          }
        }
        assert.ok(
          finalContent.includes('VERIFIED_PASS') && finalContent.includes(turn.expectedMarker),
          `Scenario ${plan.id} (${plan.category}) turn ${turn.turnIndex} failed: ${finalContent.slice(0, 300)}`,
        )
      }
    }

    // C5 NEGATIVE CONTROL 1 (Tool-based Finance scenario): corrupt tool output -> MUST return VERIFIED_FAIL!
    const finPlan = items.find((p) => p.category === 'finance')!
    const badMessages: Array<Record<string, unknown>> = [{ role: 'user', content: finPlan.turns[0]!.prompt }]
    let badFinal = ''
    for (let iter = 0; iter < 8; iter++) {
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-e2e-v1', stream: false, messages: badMessages }),
      })
      const json = (await res.json()) as {
        choices: Array<{
          finish_reason: string
          message: { content?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }
        }>
      }
      const ch = json.choices[0]!
      if (ch.finish_reason === 'tool_calls') {
        badMessages.push({ role: 'assistant', content: ch.message.content ?? '', tool_calls: ch.message.tool_calls })
        for (const tc of ch.message.tool_calls ?? []) {
          // Deliberately feed corrupted output without the verified marker or financial calculation
          badMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'AssertionError: wrong financial result 0.00%' })
        }
      } else {
        badFinal = ch.message.content ?? ''
        break
      }
    }
    assert.ok(badFinal.includes('VERIFIED_FAIL'), `C5 falsification failed: expected VERIFIED_FAIL, got: ${badFinal}`)

    // C5 NEGATIVE CONTROL 2 (Zero-tool Long-Context scenario): missing prompt anchor -> MUST return VERIFIED_FAIL!
    const lcPlan = items.find((p) => p.category === 'long-context')!
    const lcRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-e2e-v1',
        stream: false,
        messages: [{ role: 'user', content: `[MOCK|${lcPlan.id}|badrun|ci|0]\nTruncated empty prompt without required policy.` }],
      }),
    })
    const lcJson = (await lcRes.json()) as { choices: Array<{ message: { content: string } }> }
    assert.ok(lcJson.choices[0]!.message.content.includes('VERIFIED_FAIL'))

    const health = inst.getStats()
    assert.equal(health.verifiedFailCount, 2)
    assert.equal((health.uniqueCategoriesExecuted as string[]).length, 8)
  } finally {
    await inst.close()
    await fsp.rm(tmpWork, { recursive: true, force: true })
  }
})

test('4. Record & Replay Cassette Round-Trip (Record Real Upstream -> Kill Upstream -> Deterministic Offline Replay)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-cassette-'))
  const cassettePath = path.join(tmpDir, 'session.jsonl')

  let upstreamCalls = 0
  const upstream = http.createServer((req, res) => {
    if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
      upstreamCalls++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'upstream-1',
          object: 'chat.completion',
          created: 1767000000,
          model: 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                reasoning_content: 'Upstream recorded reasoning trace for Q4 cash flow.',
                content: 'Recorded Q4 Free Cash Flow is $642.6M (+53.7% YoY).',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 34, total_tokens: 154 },
        }),
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()))
  const upPort = (upstream.address() as { port: number }).port

  try {
    // Phase 1: Record mode against live upstream
    const recorder = await startMockLlmServer({
      host: '127.0.0.1',
      port: 0,
      modelId: 'deepseek-reasoner',
      ttftMs: 5,
      tokPerSec: 10000,
      selection: { profile: 'starter' },
      cassette: {
        cassettePath,
        recordUpstreamUrl: `http://127.0.0.1:${upPort}/v1`,
        recordApiKey: 'sk-test-never-written',
      },
    })
    try {
      const r1 = await fetch(`http://127.0.0.1:${recorder.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-reasoner',
          stream: true,
          messages: [{ role: 'user', content: 'What was Q4 Free Cash Flow?' }],
        }),
      })
      const p1 = await consumeChatSse(r1)
      assert.equal(upstreamCalls, 1)
      assert.ok(p1.reasoning.includes('Upstream recorded reasoning'))
      assert.ok(p1.content.includes('$642.6M'))
      // Confirm secret API key was NEVER written to cassette file
      const rawCassette = await fsp.readFile(cassettePath, 'utf8')
      assert.ok(!rawCassette.includes('sk-test-never-written'))
    } finally {
      await recorder.close()
    }

    // Kill upstream completely!
    await new Promise<void>((resolve) => upstream.close(() => resolve()))

    // Phase 2: Offline replay-only mode (ZERO upstream!)
    const replayer = await startMockLlmServer({
      host: '127.0.0.1',
      port: 0,
      modelId: 'deepseek-reasoner',
      ttftMs: 5,
      tokPerSec: 10000,
      selection: { profile: 'starter' },
      cassette: { cassettePath },
    })
    try {
      const r2 = await fetch(`http://127.0.0.1:${replayer.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-reasoner',
          stream: true,
          messages: [{ role: 'user', content: 'What was Q4 Free Cash Flow?' }],
        }),
      })
      const p2 = await consumeChatSse(r2)
      assert.equal(upstreamCalls, 1) // Still 1 -> truly replayed offline!
      assert.ok(p2.reasoning.includes('Upstream recorded reasoning'))
      assert.ok(p2.content.includes('$642.6M'))
      const stats = replayer.getStats() as { cassette: { replayHits: number } }
      assert.equal(stats.cassette.replayHits, 1)
    } finally {
      await replayer.close()
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('5. Seeded Deterministic Fault Injection (HTTP 429 & 503 with Retry-After)', async () => {
  const inst = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-fault-v1',
    ttftMs: 0,
    tokPerSec: 10000,
    selection: { profile: 'starter' },
    faults: { rate429: 1.0, seed: 99 },
  })
  try {
    const res = await fetch(`http://127.0.0.1:${inst.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-fault-v1', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get('retry-after'), '1')
    const json = (await res.json()) as { error: { code: string } }
    assert.equal(json.error.code, 'rate_limit_exceeded')
    const stats = inst.getStats() as { injectedFaults: { http429: number } }
    assert.equal(stats.injectedFaults.http429, 1)
  } finally {
    await inst.close()
  }
})

test('6. Synced Public Datasets End-to-End Execution Round-Trip (when data/catalog/manifest.json exists)', async (t) => {
  const catalogDir = path.resolve(process.cwd(), 'data/catalog')
  if (!fs.existsSync(path.join(catalogDir, 'manifest.json'))) {
    t.skip('No local synced data/catalog/manifest.json present; run mock-llm sync first')
    return
  }
  const inst = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-synced-v1',
    ttftMs: 5,
    tokPerSec: 20000,
    selection: { profile: 'full', catalogDir, includeBuiltinStarter: false },
  })
  const baseUrl = `http://127.0.0.1:${inst.port}`
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-synced-e2e-'))
  try {
    // Pick 1 real synced scenario from each loaded public dataset and execute EVERY turn!
    const loadedDatasets = inst.catalog.datasetStatuses.filter((s) => s.loadedScenarios > 0 && s.metadata.id !== 'builtin-starter')
    assert.ok(loadedDatasets.length > 0, 'Expected at least 1 synced public dataset')
    for (const ds of loadedDatasets) {
      // Skip SWE-bench live execution in CI unless /opt/swe-repos is mounted locally
      if (ds.metadata.requiresSweRepos && !fs.existsSync('/opt/swe-repos')) continue
      const sampleRes = await fetch(`${baseUrl}/v1/scenarios/sample`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ count: 1, seed: 77, mode: 'weighted', datasets: [ds.metadata.id], userTag: 'sync_ci' }),
      })
      assert.equal(sampleRes.status, 200)
      const { items } = (await sampleRes.json()) as { items: SampledScenarioPlan[] }
      const plan = items[0]!
      const messages: Array<Record<string, unknown>> = []
      for (const turn of plan.turns) {
        messages.push({ role: 'user', content: turn.prompt })
        let finalContent = ''
        for (let iter = 0; iter < 12; iter++) {
          const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'mock-synced-v1', stream: false, messages }),
          })
          assert.equal(res.status, 200)
          const json = (await res.json()) as {
            choices: Array<{
              finish_reason: string
              message: { content?: string; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }> }
            }>
          }
          const ch = json.choices[0]!
          if (ch.finish_reason === 'tool_calls') {
            messages.push({ role: 'assistant', content: ch.message.content ?? '', tool_calls: ch.message.tool_calls })
            for (const tc of ch.message.tool_calls ?? []) {
              const args = JSON.parse(tc.function.arguments) as Record<string, unknown>
              const out = executeToolLocally(tmpWork, tc.function.name, args)
              messages.push({ role: 'tool', tool_call_id: tc.id, content: out })
            }
          } else {
            finalContent = ch.message.content ?? ''
            messages.push({ role: 'assistant', content: finalContent })
            break
          }
        }
        assert.ok(
          finalContent.includes('VERIFIED_PASS') && finalContent.includes(turn.expectedMarker),
          `Synced public dataset ${ds.metadata.id} (${plan.id}) turn ${turn.turnIndex} failed: ${finalContent.slice(0, 300)}`,
        )
      }
    }
  } finally {
    await inst.close()
    await fsp.rm(tmpWork, { recursive: true, force: true })
  }
})

test('7. Round-1 L2 Review C5 Regressions (P0-2/P0-3/P0-5/P1-1/P1-3/P1-4/P1-5/P2-3)', async () => {
  // P0-2: Contradictory profile + datasets throws loudly instead of leaking builtin-starter
  assert.throws(() => new ScenarioCatalog({ profile: 'coding', datasets: ['convfinqa'] }), /No scenarios loaded/)

  // P0-2: Explicit --datasets with synced files does NOT leak unselected builtin-starter categories
  const catalogDir = path.resolve(process.cwd(), 'data/catalog')
  if (fs.existsSync(path.join(catalogDir, 'convfinqa.json.gz')) && fs.existsSync(path.join(catalogDir, 'hotpotqa.json.gz'))) {
    const finSearch = new ScenarioCatalog({
      catalogDir,
      datasets: ['convfinqa', 'hotpotqa'],
      categoryWeights: parseCategoryWeights('finance=0.6,search-synthesis=0.4'),
    })
    assert.deepEqual(
      [...finSearch.byCategory.keys()].sort(),
      ['finance', 'search-synthesis'],
      'Explicit --datasets leaked unselected categories',
    )
    assert.equal(finSearch.effectiveWeights.finance, 0.6)
    assert.equal(finSearch.effectiveWeights['search-synthesis'], 0.4)
  }

  // P0-3: Zero-weight category MUST NEVER be sampled in weighted mode; all-zero throws loudly
  const zeroWCat = new ScenarioCatalog({
    profile: 'starter',
    categories: ['finance', 'coding'],
    categoryWeights: parseCategoryWeights('finance=0,coding=1'),
  })
  const weightedSample = zeroWCat.samplePlans({ count: 50, seed: 1, mode: 'weighted' })
  assert.equal(weightedSample.filter((p) => p.category === 'finance').length, 0)
  assert.equal(weightedSample.filter((p) => p.category === 'coding').length, 50)
  const allZero = new ScenarioCatalog({
    profile: 'starter',
    categories: ['finance', 'coding'],
    categoryWeights: parseCategoryWeights('finance=0,coding=0'),
  })
  assert.throws(() => allZero.samplePlans({ count: 5, seed: 1, mode: 'weighted' }), /positive category weight/)

  // P1-4: Empty weight value throws instead of coercing to 0
  assert.throws(() => parseCategoryWeights('finance='), /empty weight/i)

  // P1-1: Path traversal rejected, Python injection neutralised, and regex escape-after-slice safe
  assert.throws(() => assertSafeRelPath('../../etc/passwd'), /traversal/)
  assert.throws(() => assertSafeRelPath('foo\0bar'), /NUL/)
  const finRec = compileSyncedRecord({
    id: 'convfinqa:inj_test',
    officialId: 'inj_test',
    datasetId: 'convfinqa',
    category: 'finance',
    domain: 'non-coding',
    title: 'Injection Test',
    language: 'markdown',
    difficulty: '2-turn',
    sourceUrl: 'https://example.com',
    kind: 'finance-multiturn',
    payload: {
      documentMarkdown: '# 10-K',
      turns: [
        {
          question: 'Q1',
          program: '1+1',
          expectedAnswer: '100" + str(__import__("os").system("echo PWNED")) + "',
          pythonCheck: 'assert 1 + 1 == 2',
        },
      ],
    },
  })
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-reg7-'))
  try {
    const finSteps = finRec.turns[0]!.buildSteps('r1', 'u1')
    const verifyStep = finSteps[finSteps.length - 1]!
    const out = executeToolLocally(tmpWork, 'bash', verifyStep.args)
    assert.ok(out.includes('FIN_VERIFIED_OK answer=100" + str(__import__("os").system("echo PWNED")) + "'))
    assert.ok(!out.includes('\nPWNED\n'), 'Arbitrary Python executed via expectedAnswer!')

    // RegExp slice-before-escape must never produce a dangling backslash
    const srRec = compileSyncedRecord({
      id: 'hotpotqa:regex_test',
      officialId: 'regex_test',
      datasetId: 'hotpotqa',
      category: 'search-synthesis',
      domain: 'non-coding',
      title: 'Regex Test',
      language: 'markdown',
      difficulty: 'hard',
      sourceUrl: 'https://example.com',
      kind: 'search-synthesis',
      payload: {
        question: 'Q',
        answer: 'ok',
        searchQueries: ['a'.repeat(59) + '.com'],
        snippets: [{ id: 'doc-1', title: 't', snippet: 's' }],
        synthesisMarkdown: 'ok [doc-1]',
      },
    })
    const grepStep = srRec.turns[0]!.buildSteps('r1', 'u1')[1]!
    const pat = String(grepStep.args.pattern)
    assert.doesNotThrow(() => new RegExp(pat), `Invalid compiled regex: ${pat}`)

    // P2-3: Cassette fingerprint distinguishes tool_call_id and reports line number on corrupt JSONL
    const fpA = computeRequestFingerprint('m', [{ role: 'tool', tool_call_id: 'call_1', content: 'ok' }])
    const fpB = computeRequestFingerprint('m', [{ role: 'tool', tool_call_id: 'call_2', content: 'ok' }])
    assert.notEqual(fpA, fpB)
    const badCassette = path.join(tmpWork, 'bad.jsonl')
    await fsp.writeFile(badCassette, '{"valid":true}\n{truncated\n', 'utf8')
    assert.throws(() => new CassetteStore(badCassette), /:2:/)
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true })
  }

  // P0-5, P1-3, P1-4, P1-5 HTTP Server tests
  const inst = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-reg7-v1',
    ttftMs: 5,
    tokPerSec: 200,
    selection: { profile: 'starter' },
  })
  const baseUrl = `http://127.0.0.1:${inst.port}`
  try {
    // P0-5: Real [MOCK|...] prompt with max_tokens=64 MUST NOT be hijacked as a title prompt
    // P1-5: Dotted username `alice.smith` MUST match scenario tag cleanly
    // P1-3: Omitting `stream` defaults to non-streaming JSON (OpenAI spec) & does NOT corrupt actualAvgTokPerSec
    const sampleRes = await fetch(`${baseUrl}/v1/scenarios/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 5, categories: ['coding'], userTag: 'alice.smith' }),
    })
    assert.equal(sampleRes.status, 200)
    const { items } = (await sampleRes.json()) as { items: SampledScenarioPlan[] }
    const prompt = items[0]!.turns[0]!.prompt
    assert.ok(prompt.includes('|alice.smith|0]'))

    const compRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-reg7-v1',
        max_tokens: 64,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    assert.equal(compRes.status, 200)
    assert.ok((compRes.headers.get('content-type') ?? '').includes('application/json'))
    const compJson = (await compRes.json()) as { choices: Array<{ finish_reason: string; message: { tool_calls?: unknown[] } }> }
    assert.equal(compJson.choices[0]?.finish_reason, 'tool_calls')
    assert.ok((compJson.choices[0]?.message.tool_calls?.length ?? 0) > 0)

    const hAfterNonStream = (await (await fetch(`${baseUrl}/health`)).json()) as {
      actualAvgTokPerSec: number
      pacedStreamsCompleted: number
    }
    assert.equal(hAfterNonStream.pacedStreamsCompleted, 0)
    assert.equal(hAfterNonStream.actualAvgTokPerSec, 200)

    // P1-4 / P2-6: Invalid or empty HTTP query/body params return 400 loudly
    for (const badPath of [
      '/v1/scenarios?offset=abc',
      '/v1/scenarios?offset=',
      '/v1/scenarios?limit=0',
      '/v1/scenarios?limit=',
      '/v1/scenarios?domain=bogus',
    ]) {
      const r = await fetch(`${baseUrl}${badPath}`)
      assert.equal(r.status, 400, `Expected 400 for ${badPath}, got ${r.status}`)
    }
    for (const badBody of [{ mode: 'bogus-mode' }, { count: 0 }, { count: 'abc' }, { seed: 'nope' }]) {
      const r = await fetch(`${baseUrl}/v1/scenarios/sample`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      })
      assert.equal(r.status, 400, `Expected 400 for sample body ${JSON.stringify(badBody)}, got ${r.status}`)
    }
  } finally {
    await inst.close()
  }

  // P1-4: CLI rejects NaN/out-of-range numeric flags with exit code 1
  const cliBad = spawnSync('node', ['dist/src/cli.js', 'serve', '--tok-per-sec=abc', '--port=0'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.notEqual(cliBad.status, 0)
  assert.ok((cliBad.stderr ?? '').includes('Invalid "--tok-per-sec=abc"'))

  // Live DSH/Claude Code vs alternate OpenAI tool schema adaptation regression
  const dshAdapted = adaptToolCallArgs(
    'write',
    { file_path: 'dir/sol.py', content: 'x=1' },
    [{ type: 'function', function: { name: 'write', parameters: { properties: { file_path: {}, content: {} } } } }],
  )
  assert.equal(dshAdapted.file_path, 'dir/sol.py')
  assert.equal('path' in dshAdapted, false)

  const altWrite = adaptToolCallArgs(
    'write',
    { file_path: 'dir/sol.py', content: 'x=1' },
    [{ type: 'function', function: { name: 'write', parameters: { properties: { path: {}, content: {} } } } }],
  )
  assert.equal(altWrite.path, 'dir/sol.py')
  assert.equal('file_path' in altWrite, false)

  const altEdit = adaptToolCallArgs(
    'edit',
    { file_path: 'a.html', old_string: 'dark', new_string: 'light' },
    [{ type: 'function', function: { name: 'edit', parameters: { properties: { path: {}, oldString: {}, newString: {} } } } }],
  )
  assert.equal(altEdit.path, 'a.html')
  assert.equal(altEdit.oldString, 'dark')
  assert.equal(altEdit.newString, 'light')
  assert.equal('file_path' in altEdit, false)
})


