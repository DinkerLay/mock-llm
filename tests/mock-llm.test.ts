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
  ALL_SCENARIO_CATEGORIES,
  CassetteStore,
  computeRequestFingerprint,
  normalizeWorkspacePath,
  parseCategoryList,
  parseCategoryWeights,
  parseDatasetList,
  startMockLlmServer,
  TraceCatalog,
  validateProfile,
  type SampledTracePlan,
} from '../src/index.js'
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

function executeToolLocally(workDir: string, toolName: string, args: Record<string, unknown>): string {
  const name = toolName.toLowerCase()
  if (name === 'bash') {
    const cmd = String(args.command ?? args.cmd ?? '')
    const res = spawnSync('bash', ['-lc', cmd], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', MPLBACKEND: 'Agg' },
    })
    return `exit_code=${res.status ?? -1}\nSTDOUT:\n${res.stdout ?? ''}\nSTDERR:\n${res.stderr ?? ''}`
  }
  if (name === 'write') {
    const rel = String(args.file_path ?? args.path ?? '')
    assert.ok(rel.length > 0 && !path.isAbsolute(rel) && !rel.startsWith('..'), `unsafe write path: ${rel}`)
    const full = path.join(workDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, String(args.content ?? ''), 'utf8')
    return `Wrote ${rel} (${Buffer.byteLength(String(args.content ?? ''), 'utf8')} bytes)`
  }
  if (name === 'read') {
    const rel = String(args.file_path ?? args.path ?? '')
    assert.ok(rel.length > 0 && !path.isAbsolute(rel), `unsafe read path: ${rel}`)
    return fs.readFileSync(path.join(workDir, rel), 'utf8')
  }
  if (name === 'edit') {
    const rel = String(args.file_path ?? args.path ?? '')
    const full = path.join(workDir, rel)
    const oldStr = String(args.old_string ?? args.oldString ?? '')
    const newStr = String(args.new_string ?? args.newString ?? '')
    const cur = fs.readFileSync(full, 'utf8')
    assert.ok(cur.includes(oldStr), `edit old_string not found in ${rel}`)
    fs.writeFileSync(full, cur.replace(oldStr, newStr), 'utf8')
    return `Edited ${rel}`
  }
  if (name === 'grep') {
    const pattern = String(args.pattern ?? '')
    const target = String(args.path ?? args.file_path ?? '.')
    const res = spawnSync('grep', ['-rn', pattern, target], { cwd: workDir, encoding: 'utf8' })
    return res.stdout || res.stderr || ''
  }
  if (name === 'glob') {
    const res = spawnSync('find', ['.', '-maxdepth', '3'], { cwd: workDir, encoding: 'utf8' })
    return res.stdout || ''
  }
  throw new Error(`Unsupported tool: ${toolName}`)
}

const STANDARD_TOOLS = [
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } } },
  { type: 'function', function: { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } } },
]

test('1. Selectable native DSH dataset validation fails loudly (B5) and filters profiles/categories accurately', () => {
  assert.throws(() => validateProfile('nonexistent'), /Invalid profile/)
  assert.throws(() => parseDatasetList('wildclaw-dsh,fake-ds'), /Unknown dataset ID/)
  assert.throws(() => parseCategoryList('coding-terminal,fake-cat'), /Unknown category ID/)
  assert.throws(() => parseCategoryWeights('finance-docs=-1'), /Invalid non-negative weight/)
  assert.throws(() => parseCategoryWeights('finance-docs='), /Invalid empty weight value/)

  assert.deepEqual(parseDatasetList('wildclaw-dsh,tb21-dsh,wildclaw-dsh'), ['wildclaw-dsh', 'tb21-dsh'])
  assert.deepEqual(parseCategoryWeights('finance-docs=0.4,coding-terminal=0.6'), {
    'finance-docs': 0.4,
    'coding-terminal': 0.6,
  })

  const nonCodingCat = new TraceCatalog({ profile: 'non-coding', includeBuiltinStarter: true })
  assert.ok(nonCodingCat.traces.length > 0)
  assert.ok(nonCodingCat.traces.every((t) => t.category !== 'coding-terminal' && t.category !== 'tool-orchestration'))

  const codingCat = new TraceCatalog({ profile: 'coding', includeBuiltinStarter: true })
  assert.ok(codingCat.traces.length > 0)
  assert.ok(codingCat.traces.every((t) => t.category === 'coding-terminal' || t.category === 'tool-orchestration'))

  const finOnly = new TraceCatalog({
    profile: 'starter',
    categories: ['finance-docs'],
    includeBuiltinStarter: true,
  })
  assert.ok(finOnly.traces.length >= 1)
  assert.ok(finOnly.traces.every((t) => t.category === 'finance-docs'))

  const execCat = new TraceCatalog({ profile: 'executable', includeBuiltinStarter: false })
  assert.equal(execCat.traces.length, 210)
  assert.equal(execCat.byCategory.size, ALL_SCENARIO_CATEGORIES.length)
  assert.ok(execCat.traces.every((t) => t.datasetId === 'sandbox-executable'))
})

test('2. Discovery endpoints (/health, /metrics, /v1/models, /v1/datasets, /v1/traces/sample) & monotonic 200 tok/s pacing', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2-test',
    ttftMs: 40,
    tokPerSec: 200,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`

    const modelsRes = await fetch(`${base}/v1/models`)
    assert.equal(modelsRes.status, 200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    assert.equal(modelsJson.data[0]?.id, 'mock-llm-v2-test')

    const dsRes = await fetch(`${base}/v1/datasets`)
    assert.equal(dsRes.status, 200)
    const dsJson = (await dsRes.json()) as {
      totalLoadedTraces: number
      availableCategories: string[]
      datasets: Array<{ id: string; available: boolean; loadedTraces: number }>
    }
    assert.equal(dsJson.availableCategories.length, ALL_SCENARIO_CATEGORIES.length)
    assert.ok(dsJson.totalLoadedTraces >= 10)
    assert.equal(dsJson.datasets.length, 11)

    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 14, seed: 2026, chainTurns: 2, userTag: 'u1' }),
    })
    assert.equal(sampleRes.status, 200)
    const sampleJson = (await sampleRes.json()) as { count: number; items: SampledTracePlan[] }
    assert.equal(sampleJson.count, 14)
    assert.ok(sampleJson.items.every((p) => p.turns.length === 2))
    const seenCats = new Set(sampleJson.items.map((p) => p.category))
    assert.equal(seenCats.size, ALL_SCENARIO_CATEGORIES.length, 'Weighted sampling must cover all 7 categories')

    // Verify monotonic streaming pacing near 200 tok/s
    const t0 = performance.now()
    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-reasoning-tokens': '140' },
      body: JSON.stringify({
        model: 'mock-llm-v2-test',
        stream: true,
        messages: [{ role: 'user', content: 'Summarize recent findings cleanly.' }],
      }),
    })
    const parsed = await consumeChatSse(streamRes)
    const elapsedSec = (performance.now() - t0) / 1000
    assert.equal(parsed.finishReason, 'stop')
    assert.ok(parsed.frameCount >= 10)
    assert.ok(parsed.usage && parsed.usage.completion_tokens >= 100)
    const observedRate = (parsed.usage?.completion_tokens ?? 0) / elapsedSec
    assert.ok(
      observedRate >= 100 && observedRate <= 340,
      `Expected observed pacing near 200 tok/s, got ${observedRate.toFixed(1)} tok/s`,
    )

    const metricsRes = await fetch(`${base}/metrics`)
    assert.equal(metricsRes.status, 200)
    const metricsText = await metricsRes.text()
    assert.ok(metricsText.includes('mock_llm_requests_total 1'))
    assert.ok(metricsText.includes('mock_llm_traces_loaded'))
  } finally {
    await srv.close()
  }
})

test('3. End-to-End Real Sandbox Execution Round-Trip Across ALL 7 Built-In Native DSH Categories', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-v2-e2e-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 7, seed: 42, mode: 'weighted', userTag: 'e2e' }),
    })
    const sampled = (await sampleRes.json()) as { items: SampledTracePlan[] }
    assert.equal(sampled.items.length, 7)

    for (const plan of sampled.items) {
      const turnDir = path.join(workDir, plan.runId)
      await fsp.mkdir(turnDir, { recursive: true })
      const messages: Array<Record<string, unknown>> = [{ role: 'user', content: plan.turns[0]!.prompt }]
      let completed = false
      let steps = 0

      for (let guard = 0; guard < 25; guard++) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': plan.sessionId },
          body: JSON.stringify({
            model: 'mock-llm-v2',
            stream: true,
            tools: STANDARD_TOOLS,
            messages,
          }),
        })
        const parsed = await consumeChatSse(res)
        steps++
        if (parsed.toolCalls.length === 0) {
          assert.equal(parsed.finishReason, 'stop')
          assert.ok(parsed.content.trim().length > 0, `Trace ${plan.primaryTraceId} final stop must have content`)
          completed = true
          break
        }
        assert.equal(parsed.finishReason, 'tool_calls')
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
          const output = executeToolLocally(turnDir, tc.name, args)
          messages.push({ role: 'tool', tool_call_id: tc.id, content: output })
        }
      }
      assert.equal(completed, true, `Trace ${plan.primaryTraceId} did not finish cleanly`)
      assert.ok(steps >= 2, `Trace ${plan.primaryTraceId} should run >= 2 steps`)
    }

    const health = (await (await fetch(`${base}/health`)).json()) as {
      uniqueCategoriesExecuted: string[]
      toolCallsEmitted: number
    }
    assert.equal(health.uniqueCategoriesExecuted.length, 7)
    assert.ok(health.toolCallsEmitted >= 15)
  } finally {
    await srv.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

test('4. Record & Replay Cassette Round-Trip (Record Upstream -> Kill Upstream -> Deterministic Offline Replay)', async () => {
  let upstreamCalls = 0
  const upstreamSrv = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      upstreamCalls++
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-real-1',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  reasoning_content: 'Upstream model reasoned about the query.',
                  content: 'Deterministic answer captured from real upstream API.',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
          }),
        )
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => upstreamSrv.listen(0, '127.0.0.1', () => r()))
  const upstreamPort = (upstreamSrv.address() as { port: number }).port

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-cassette-'))
  const cassettePath = path.join(tmpDir, 'recorded.jsonl')

  const recSrv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'deepseek-chat',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
    cassette: {
      cassettePath,
      recordUpstreamUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      recordApiKey: 'sk-test-secret-must-not-leak',
    },
  })

  try {
    const r1 = await fetch(`http://127.0.0.1:${recSrv.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Explain Raft leader election in one sentence.' }],
      }),
    })
    const p1 = await consumeChatSse(r1)
    assert.equal(upstreamCalls, 1)
    assert.equal(p1.content, 'Deterministic answer captured from real upstream API.')

    const rawCassette = await fsp.readFile(cassettePath, 'utf8')
    assert.ok(!rawCassette.includes('sk-test-secret-must-not-leak'), 'API key must NEVER be written to cassette')
  } finally {
    await recSrv.close()
    await new Promise<void>((r) => upstreamSrv.close(() => r()))
  }

  const replaySrv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'deepseek-chat',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
    cassette: { cassettePath },
  })
  try {
    const r2 = await fetch(`http://127.0.0.1:${replaySrv.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Explain Raft leader election in one sentence.' }],
      }),
    })
    const p2 = await consumeChatSse(r2)
    assert.equal(p2.content, 'Deterministic answer captured from real upstream API.')
    assert.equal(p2.reasoning, 'Upstream model reasoned about the query.')
    const stats = replaySrv.getStats() as { cassette: { replayHits: number; entriesLoaded: number } }
    assert.equal(stats.cassette.entriesLoaded, 1)
    assert.equal(stats.cassette.replayHits, 1)
  } finally {
    await replaySrv.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('5. Seeded Deterministic Fault Injection (HTTP 429 & 503 with Retry-After) & Bounded Session LRU Eviction', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
    faults: { rate429: 0.5, rate503: 0.5, seed: 7 },
  })
  try {
    let saw429 = 0
    let saw503 = 0
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`http://127.0.0.1:${srv.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v2', stream: false, messages: [{ role: 'user', content: `q-${i}` }] }),
      })
      if (r.status === 429) {
        saw429++
        assert.equal(r.headers.get('retry-after'), '1')
      } else if (r.status === 503) {
        saw503++
        assert.equal(r.headers.get('retry-after'), '1')
      }
    }
    assert.ok(saw429 > 0 && saw503 > 0)
  } finally {
    await srv.close()
  }

  // Bounded LRU eviction under > maxSessions concurrent session IDs (INV-7)
  const srvLru = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
    sessions: { maxSessions: 16, ttlMs: 60_000 },
  })
  try {
    for (let i = 0; i < 24; i++) {
      const r = await fetch(`http://127.0.0.1:${srvLru.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': `lru-sess-${i}` },
        body: JSON.stringify({
          model: 'mock-llm-v2',
          stream: false,
          tools: STANDARD_TOOLS,
          messages: [{ role: 'user', content: `task ${i}` }],
        }),
      })
      assert.equal(r.status, 200)
    }
    const h = (await (await fetch(`http://127.0.0.1:${srvLru.port}/health`)).json()) as {
      activeSessions: number
      sessionsEvicted: number
    }
    assert.equal(h.activeSessions, 16)
    assert.equal(h.sessionsEvicted, 8)
  } finally {
    await srvLru.close()
  }
})

test('6. Security & Path Hygiene: workspace path normalization, tool argument adaptation, and CassetteStore fingerprint', () => {
  assert.equal(normalizeWorkspacePath('/app/src/resolver.py'), 'src/resolver.py')
  assert.equal(normalizeWorkspacePath('/workspace/reports/out.md'), 'reports/out.md')
  assert.equal(normalizeWorkspacePath('/tmp_workspace/results/a.csv'), 'results/a.csv')
  assert.equal(normalizeWorkspacePath('/testbed/pkg/mod.go'), 'pkg/mod.go')
  assert.equal(normalizeWorkspacePath('/app/../../etc/passwd'), 'etc/passwd')
  assert.equal(normalizeWorkspacePath('relative/ok.py'), 'relative/ok.py')

  assert.deepEqual(
    adaptToolCallArgs('edit', { path: 'a.py', old_string: 'x', new_string: 'y' }, [
      { name: 'edit', properties: { file_path: {}, oldString: {}, newString: {} } },
    ]),
    { file_path: 'a.py', oldString: 'x', newString: 'y' },
  )

  const fp1 = computeRequestFingerprint('m', [{ role: 'user', content: 'hi' }])
  const fp2 = computeRequestFingerprint('m', [{ role: 'user', content: 'hi' }])
  assert.equal(fp1, fp2)
  assert.ok(typeof CassetteStore === 'function')
})
