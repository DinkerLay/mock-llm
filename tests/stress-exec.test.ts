import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  ALL_PROFILES,
  ALL_SCENARIO_CATEGORIES,
  estimateTraceDuration,
  isSystemInjectedUserMessage,
  startMockLlmServer,
  TraceCatalog,
  validateProfile,
  type ProfileId,
  type SampledTracePlan,
} from '../src/index.js'

const STANDARD_TOOLS = [
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
  { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } },
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } } },
  { type: 'function', function: { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } } },
  { type: 'function', function: { name: 'job_output', parameters: { type: 'object', properties: { job_id: { type: 'string' }, wait: { type: 'boolean' }, timeout_ms: { type: 'number' } } } } },
]

interface ChatCompletionResult {
  content: string
  reasoning: string
  toolCalls: Array<{ id: string; name: string; arguments: string }>
  finishReason: string | null
}

async function consumeOpenAiSse(res: Response): Promise<ChatCompletionResult> {
  assert.equal(res.status, 200)
  const text = await res.text()
  let content = ''
  let reasoning = ''
  let finishReason: string | null = null
  const tcMap = new Map<number, { id: string; name: string; arguments: string }>()

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.startsWith('data: ')) continue
    const data = rawLine.slice(6).trim()
    if (data === '[DONE]') break
    const chunk = JSON.parse(data) as {
      choices?: Array<{
        delta?: {
          content?: string
          reasoning_content?: string
          tool_calls?: Array<{
            index?: number
            id?: string
            function?: { name?: string; arguments?: string }
          }>
        }
        finish_reason?: string | null
      }>
    }
    const ch = chunk.choices?.[0]
    if (ch?.delta?.content) content += ch.delta.content
    if (ch?.delta?.reasoning_content) reasoning += ch.delta.reasoning_content
    if (ch?.delta?.tool_calls) {
      for (const tc of ch.delta.tool_calls) {
        const idx = tc.index ?? 0
        const cur = tcMap.get(idx) ?? { id: '', name: '', arguments: '' }
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name += tc.function.name
        if (tc.function?.arguments) cur.arguments += tc.function.arguments
        tcMap.set(idx, cur)
      }
    }
    if (ch?.finish_reason) finishReason = ch.finish_reason
  }

  return {
    content,
    reasoning,
    toolCalls: [...tcMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    finishReason,
  }
}

function verifySseIntegrityAnchor(content: string): {
  turn: number
  steps: number
  hash: string
} {
  const re = /\n?\[SSE_OK\|t=(\d+)\|s=(\d+)\|h=([0-9a-f]{8})\]\s*$/
  const m = re.exec(content)
  assert.ok(m, `Expected trailing [SSE_OK|t=...|s=...|h=...] integrity anchor, got tail=${JSON.stringify(content.slice(-120))}`)
  const bodyBefore = content.slice(0, m.index).trim()
  const expectedHash = crypto.createHash('sha256').update(bodyBefore, 'utf8').digest('hex').slice(0, 8)
  assert.equal(m[3], expectedHash, `SSE integrity hash mismatch: anchor=${m[3]} expected=${expectedHash}`)
  return { turn: Number(m[1]), steps: Number(m[2]), hash: m[3]! }
}

function executeToolInTempWorkspace(
  wsDir: string,
  tmpDir: string,
  toolName: string,
  rawArgs: string,
): { ok: boolean; output: string; exitCode: number } {
  const args = JSON.parse(rawArgs) as Record<string, unknown>
  const name = toolName.toLowerCase()
  if (name === 'write') {
    const rel = String(args.path ?? args.file_path ?? '')
    assert.ok(rel && !path.isAbsolute(rel) && !rel.startsWith('..'), `unsafe write path: ${rel}`)
    const full = path.join(wsDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, String(args.content ?? ''), 'utf8')
    return { ok: true, output: `Wrote ${rel}`, exitCode: 0 }
  }
  if (name === 'read') {
    const rel = String(args.path ?? args.file_path ?? '')
    const full = path.join(wsDir, rel)
    if (!fs.existsSync(full)) return { ok: false, output: `ENOENT: ${rel}`, exitCode: 1 }
    return { ok: true, output: fs.readFileSync(full, 'utf8'), exitCode: 0 }
  }
  if (name === 'edit') {
    const rel = String(args.path ?? args.file_path ?? '')
    const full = path.join(wsDir, rel)
    const oldStr = String(args.old_string ?? args.oldString ?? '')
    const newStr = String(args.new_string ?? args.newString ?? '')
    if (!fs.existsSync(full)) return { ok: false, output: `ENOENT: ${rel}`, exitCode: 1 }
    const txt = fs.readFileSync(full, 'utf8')
    if (!txt.includes(oldStr)) return { ok: false, output: `old_string not found in ${rel}`, exitCode: 1 }
    fs.writeFileSync(full, txt.replace(oldStr, newStr), 'utf8')
    return { ok: true, output: `Edited ${rel}`, exitCode: 0 }
  }
  if (name === 'glob') {
    const pattern = String(args.pattern ?? '')
    assert.ok(pattern.length > 0, 'glob pattern must be non-empty')
    const res = spawnSync(
      'python3',
      ['-c', 'import glob, sys; m = sorted(glob.glob(sys.argv[1], recursive=True)); print("\\n".join(m)); sys.exit(0 if m else 1)', pattern],
      { cwd: wsDir, encoding: 'utf8' },
    )
    return { ok: res.status === 0, output: res.stdout || res.stderr || '', exitCode: res.status ?? 1 }
  }
  if (name === 'grep') {
    const pattern = String(args.pattern ?? '')
    const target = String(args.path ?? '.')
    const res = spawnSync('grep', ['-rn', pattern, target], { cwd: wsDir, encoding: 'utf8' })
    return { ok: res.status === 0, output: res.stdout || res.stderr || '', exitCode: res.status ?? 1 }
  }
  if (name === 'bash') {
    const cmd = String(args.command ?? '').replaceAll('/tmp/', `${tmpDir}/`)
    const res = spawnSync('bash', ['-lc', cmd], {
      cwd: wsDir,
      encoding: 'utf8',
      timeout: 25_000,
      env: { ...process.env, TMPDIR: tmpDir, PYTHONDONTWRITEBYTECODE: '1', MPLBACKEND: 'Agg' },
    })
    return {
      ok: res.status === 0,
      output: `${res.stdout ?? ''}${res.stderr ?? ''}`,
      exitCode: res.status ?? -1,
    }
  }
  return { ok: false, output: `Unsupported tool ${toolName}`, exitCode: 1 }
}

test('INV-S1: Clean-clone zero-download executable & stress-exec profiles load 210 all-category traces', () => {
  assert.ok((ALL_PROFILES as readonly string[]).includes('stress-exec'), 'stress-exec profile must be registered')
  assert.equal(validateProfile('stress-exec'), 'stress-exec')

  const emptyCatalogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-empty-cat-'))
  try {
    const execCat = new TraceCatalog({
      profile: 'executable',
      catalogDir: emptyCatalogDir,
      includeBuiltinStarter: false,
    })
    assert.equal(execCat.traces.length, 210)
    assert.equal(execCat.byCategory.size, ALL_SCENARIO_CATEGORIES.length)
    assert.ok(execCat.traces.every((t) => t.datasetId === 'sandbox-executable'))

    const stressCat = new TraceCatalog({
      profile: 'stress-exec' as ProfileId,
      catalogDir: emptyCatalogDir,
      includeBuiltinStarter: false,
    })
    assert.equal(stressCat.traces.length, 210)
    assert.equal(stressCat.byCategory.size, ALL_SCENARIO_CATEGORIES.length)
  } finally {
    fs.rmSync(emptyCatalogDir, { recursive: true, force: true })
  }
})

test('INV-S3: /v1/traces/sample supports chainTurns up to 500 (e.g. 200 turns) with exact turn count', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'stress-exec' as ProfileId },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`
    const res = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 2, seed: 2027, chainTurns: 200, userTag: 'lh' }),
    })
    assert.equal(res.status, 200, 'chainTurns=200 must be accepted')
    const body = (await res.json()) as { count: number; items: SampledTracePlan[] }
    assert.equal(body.count, 2)
    assert.equal(body.items[0]?.turns.length, 200)
    assert.equal(body.items[1]?.turns.length, 200)
  } finally {
    await srv.close()
  }
})

test('INV-S2 & INV-S5: Dynamic per-session/per-turn path isolation, 200-turn stateful-project real exec, Rolling GC & SSE integrity anchor', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'stress-exec' as ProfileId },
  })
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-exec-ws-'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-exec-tmp-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // 1. Two concurrent sessions requesting the EXACT SAME trace ID must get disjoint bench_runs/<sid8>/... paths
    const firstTraceId = srv.catalog.traces[0]!.id
    const reqFor = (sid: string) =>
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': sid },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: true,
          tools: STANDARD_TOOLS,
          messages: [{ role: 'user', content: `[TRACE|${firstTraceId}|r_${sid}]\nRun task.` }],
        }),
      }).then(consumeOpenAiSse)

    const [a0, b0] = await Promise.all([reqFor('sess-alpha'), reqFor('sess-beta')])
    assert.ok(a0.toolCalls.length > 0 && b0.toolCalls.length > 0)
    assert.ok(a0.toolCalls[0]!.arguments.includes('bench_runs/'), `Expected isolated bench_runs/ path, got ${a0.toolCalls[0]!.arguments}`)
    assert.notEqual(
      a0.toolCalls[0]!.arguments,
      b0.toolCalls[0]!.arguments,
      'Concurrent sessions running identical trace MUST receive disjoint isolated paths',
    )

    // 2. Real local tool execution over 12 consecutive turns in stateful-project mode (verifies real git/edit/pytest/integrity anchor)
    const projSid = 'sess-stateful-real'
    const messages: Array<Record<string, unknown>> = []
    let turnsCompleted = 0
    for (let turn = 1; turn <= 12; turn++) {
      messages.push({ role: 'user', content: `Continue incremental project evolution turn ${turn}.` })
      let finishedTurn = false
      for (let guard = 0; guard < 15; guard++) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-session-id': projSid,
            'x-mock-stress-mode': 'stateful-project',
          },
          body: JSON.stringify({ model: 'mock-llm-v1', stream: true, tools: STANDARD_TOOLS, messages }),
        })
        const out = await consumeOpenAiSse(res)
        messages.push({
          role: 'assistant',
          content: out.content || null,
          ...(out.toolCalls.length > 0
            ? {
                tool_calls: out.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              }
            : {}),
        })
        if (out.toolCalls.length === 0) {
          const anchor = verifySseIntegrityAnchor(out.content)
          assert.equal(anchor.turn, turn)
          assert.ok(anchor.steps >= 1)
          finishedTurn = true
          break
        }
        for (const tc of out.toolCalls) {
          const exec = executeToolInTempWorkspace(wsDir, tmpDir, tc.name, tc.arguments)
          assert.equal(
            exec.ok,
            true,
            `Turn ${turn} tool ${tc.name} failed (exit=${exec.exitCode}): args=${tc.arguments.slice(0, 160)} out=${exec.output.slice(0, 240)}`,
          )
          messages.push({ role: 'tool', tool_call_id: tc.id, content: exec.output })
        }
      }
      assert.equal(finishedTurn, true, `Turn ${turn} did not reach clean stop`)
      turnsCompleted++
    }
    assert.equal(turnsCompleted, 12)

    // 3. Fast 200-turn protocol endurance loop on ONE persistent x-session-id (verifies cursor, Rolling GC, maxTurnDepthObserved, integrity anchor)
    const longSid = 'sess-200-turns'
    let gcEmitted = 0
    for (let turn = 1; turn <= 200; turn++) {
      const turnMsgs: Array<Record<string, unknown>> = [{ role: 'user', content: `Turn ${turn}: execute next workload.` }]
      let stopped = false
      for (let guard = 0; guard < 64; guard++) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': longSid },
          body: JSON.stringify({ model: 'mock-llm-v1', stream: true, tools: STANDARD_TOOLS, messages: turnMsgs }),
        })
        const out = await consumeOpenAiSse(res)
        turnMsgs.push({
          role: 'assistant',
          content: out.content || null,
          ...(out.toolCalls.length > 0
            ? {
                tool_calls: out.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: tc.arguments },
                })),
              }
            : {}),
        })
        if (out.toolCalls.length === 0) {
          const anchor = verifySseIntegrityAnchor(out.content)
          assert.equal(anchor.turn, turn)
          stopped = true
          break
        }
        for (const tc of out.toolCalls) {
          if (tc.name === 'bash' && tc.arguments.includes('rm -rf')) gcEmitted++
          turnMsgs.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' })
        }
      }
      assert.equal(stopped, true, `200-turn loop failed to finish turn ${turn}`)
    }
    assert.ok(gcEmitted >= 10, `Expected Rolling GC cleanup commands over 200 turns, got ${gcEmitted}`)

    const health = (await (await fetch(`${base}/health`)).json()) as {
      maxTurnDepthObserved?: number
      rollingGcStepsEmitted?: number
      sseBackpressureEvents?: number
    }
    assert.ok((health.maxTurnDepthObserved ?? 0) >= 200, `Expected maxTurnDepthObserved >= 200, got ${health.maxTurnDepthObserved}`)
    assert.ok((health.rollingGcStepsEmitted ?? 0) >= 10)
    assert.equal(typeof health.sseBackpressureEvents, 'number')
  } finally {
    await srv.close()
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('INV-S4: HTTP long-stream timeouts (keepAlive>=65s, requestTimeout=0) & midstream abort cursor rollback', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'starter' },
    faults: { rateMidstreamAbort: 0.5, seed: 42 },
  })
  try {
    assert.ok(
      srv.server.keepAliveTimeout >= 65_000,
      `Expected server.keepAliveTimeout >= 65000ms, got ${srv.server.keepAliveTimeout}`,
    )
    assert.equal(
      srv.server.requestTimeout,
      0,
      `Expected server.requestTimeout === 0 for long SSE streams, got ${srv.server.requestTimeout}`,
    )

    // Verify that after an injected midstream abort on step 0, retrying immediately replays step 0 (not step 1!)
    const base = `http://127.0.0.1:${srv.port}`
    const targetTrace = srv.catalog.traces.find((t) => t.steps.length >= 3 && t.steps[0]!.toolCalls.length > 0)!
    let sawAbort = false
    let replayedStep0Args: string | null = null

    for (let attempt = 0; attempt < 20; attempt++) {
      const sid = `rollback-test-${attempt}`
      try {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': sid },
          body: JSON.stringify({
            model: 'mock-llm-v1',
            stream: true,
            tools: STANDARD_TOOLS,
            messages: [{ role: 'user', content: `[TRACE|${targetTrace.id}|rb_${attempt}]\nStart` }],
          }),
        })
        await consumeOpenAiSse(res)
      } catch {
        // First call aborted midstream! Retry the EXACT same request until one succeeds and verify step 0 was NOT skipped.
        sawAbort = true
        for (let retry = 0; retry < 15; retry++) {
          try {
            const retryRes = await fetch(`${base}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-session-id': sid },
              body: JSON.stringify({
                model: 'mock-llm-v1',
                stream: true,
                tools: STANDARD_TOOLS,
                messages: [{ role: 'user', content: `[TRACE|${targetTrace.id}|rb_${attempt}]\nStart` }],
              }),
            })
            const retryOut = await consumeOpenAiSse(retryRes)
            replayedStep0Args = retryOut.toolCalls[0]?.arguments ?? null
            break
          } catch {
            // keep retrying until non-aborted draw
          }
        }
        break
      }
    }
    assert.equal(sawAbort, true, 'Expected at least one midstream abort with rateMidstreamAbort=0.5')
    assert.ok(replayedStep0Args !== null, 'Retry after abort must succeed and replay step 0')
    assert.equal(
      replayedStep0Args,
      targetTrace.steps[0]!.toolCalls[0]!.arguments,
      'Retry after midstream abort MUST replay step 0 (cursor rolled back), not skip to step 1',
    )

    const health = (await (await fetch(`${base}/health`)).json()) as { stepRollbacksTotal?: number }
    assert.ok((health.stepRollbacksTotal ?? 0) >= 1, 'Expected stepRollbacksTotal >= 1')
  } finally {
    await srv.close()
  }
})

test('INV-S5: DSH 0.4.0 injected user message immunity & reasoning-aware estimateTraceDuration', () => {
  assert.equal(isSystemInjectedUserMessage('<environment-context>\ncwd=/workspace\n</environment-context>'), true)
  assert.equal(isSystemInjectedUserMessage('<workspace-context>root=/workspace</workspace-context>'), true)
  assert.equal(isSystemInjectedUserMessage('<turn-context>turn=42</turn-context>'), true)
  assert.equal(isSystemInjectedUserMessage('The conversation was compacted to save context window.'), true)
  assert.equal(isSystemInjectedUserMessage('Please add a new unit test for parseArgs.'), false)

  const cat = new TraceCatalog({ profile: 'starter', includeBuiltinStarter: true })
  const tr = cat.traces[0]!
  const estNone = estimateTraceDuration(tr, { tokPerSec: 200, ttftMs: 320, reasoning: { effort: 'none' } })
  const estHigh = estimateTraceDuration(tr, { tokPerSec: 200, ttftMs: 320, reasoning: { effort: 'high' } })
  assert.ok(
    estHigh.estimatedOutputTokens > estNone.estimatedOutputTokens + tr.steps.length * 1000,
    `Expected high reasoning estimate (${estHigh.estimatedOutputTokens}) >> none (${estNone.estimatedOutputTokens})`,
  )
  assert.ok(estHigh.estimatedPureLlmSec > estNone.estimatedPureLlmSec + 5)
})

test('C5 Real Execution: all host-compatible built-in stress-exec archetypes + Rolling GC execute with exit=0', async () => {
  const { buildRollingGcBashCommand, deriveSessionTag, isolateExecutableStepToolCalls } = await import('../src/index.js')
  const cat = new TraceCatalog({ profile: 'stress-exec', includeBuiltinStarter: false })
  const hostArchetypePrefixes = [
    'exec:workplace-office:pure-fs-01-',
    'exec:coding-terminal:shell-text-01-',
    'exec:coding-terminal:git-workflow-01-',
    'exec:tool-orchestration:sqlite-analytics-01-',
    'exec:coding-terminal:py-node-stdlib-01-',
    'exec:coding-terminal:py-tdd-01-',
    'exec:coding-terminal:cpp-make-01-',
    'exec:social-safety:compliance-long-01-',
    'exec:social-safety:pii-audit-04-',
    'exec:writing-content:writing-long-09-',
    'exec:writing-content:rfc-draft-12-',
  ]

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-real-arch-ws-'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-real-arch-tmp-'))
  const sidTag = deriveSessionTag('sid:real-arch-verify')
  try {
    // Also create a stateful_repo marker to verify Rolling GC NEVER deletes stateful_repo
    const statefulMarker = path.join(wsDir, 'bench_runs', sidTag, 'stateful_repo', 'keep.txt')
    fs.mkdirSync(path.dirname(statefulMarker), { recursive: true })
    fs.writeFileSync(statefulMarker, 'must-survive-gc\n', 'utf8')

    let turnNumber = 0
    for (const prefix of hostArchetypePrefixes) {
      turnNumber++
      const tr = cat.traces.find((t) => t.id.startsWith(prefix))
      assert.ok(tr, `Missing archetype trace with prefix ${prefix}`)
      for (let sIdx = 0; sIdx < tr.steps.length; sIdx++) {
        const st = tr.steps[sIdx]!
        const isolated = isolateExecutableStepToolCalls(
          st.toolCalls.map((c, ci) => ({ id: `c_${sIdx}_${ci}`, name: c.name, arguments: c.arguments })),
          { sessionTag: sidTag, turnNumber },
        )
        for (const tc of isolated) {
          const exec = executeToolInTempWorkspace(wsDir, tmpDir, tc.name, tc.arguments)
          assert.equal(
            exec.ok,
            true,
            `Archetype ${tr.id} step ${sIdx} tool ${tc.name} failed (exit=${exec.exitCode}): args=${tc.arguments.slice(0, 180)} out=${exec.output.slice(0, 260)}`,
          )
        }
      }
    }

    // Execute real Rolling GC command on turn 11 (keepRecent=8 -> deletes t0001..t0003, preserves t0004..t0011 & stateful_repo)
    const gcCmd = buildRollingGcBashCommand(sidTag, 11, 8)
    const gcRes = executeToolInTempWorkspace(wsDir, tmpDir, 'bash', JSON.stringify({ command: gcCmd }))
    assert.equal(gcRes.ok, true, `Rolling GC command failed: ${gcRes.output}`)
    assert.ok(gcRes.output.includes(`GC_OK sid=${sidTag} turn=11 cutoff=4`))
    const remainingDirs = fs.readdirSync(path.join(wsDir, 'bench_runs', sidTag))
    assert.ok(!remainingDirs.some((d) => d.startsWith('t0001_') || d.startsWith('t0002_') || d.startsWith('t0003_')))
    assert.ok(remainingDirs.some((d) => d.startsWith('t0004_')))
    assert.ok(fs.existsSync(statefulMarker), 'Rolling GC MUST preserve stateful_repo')
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('C5 Backpressure: writeWithBackpressure pauses until drain and records wait metrics without leaking listeners', async () => {
  const { EventEmitter } = await import('node:events')
  const { createBackpressureTracker, writeSseDataAsync } = await import('../src/protocols/pacer.js')
  const res = new EventEmitter() as unknown as import('node:http').ServerResponse & InstanceType<typeof EventEmitter> & {
    writableEnded: boolean
    destroyed: boolean
  }
  res.writableEnded = false
  res.destroyed = false
  let writes = 0
  res.write = (() => {
    writes++
    return writes !== 1
  }) as never

  const tracker = createBackpressureTracker()
  let firstResolved = false
  const p1 = writeSseDataAsync(res, { seq: 1 }, tracker).then((ok) => {
    firstResolved = true
    return ok
  })
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(firstResolved, false, 'writeSseDataAsync must wait for drain when res.write returns false')
  assert.equal(tracker.events, 1)

  res.emit('drain')
  const ok1 = await p1
  assert.equal(ok1, true)
  assert.ok(tracker.waitMs >= 15)
  assert.equal(res.listenerCount('drain'), 0)
  assert.equal(res.listenerCount('close'), 0)
  assert.equal(res.listenerCount('error'), 0)
  assert.equal(res.listenerCount('finish'), 0)
})

test('C5 Regression (P1-1): Client disconnect during TTFT or token pacing immediately rolls back cursor for back-to-back retry', async () => {
  const http = await import('node:http')
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 1200,
    tokPerSec: 12,
    selection: { profile: 'starter' },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`
    const targetTrace = srv.catalog.traces.find((t) => t.steps.length >= 3 && t.steps[0]!.toolCalls.length > 0)!
    const payload = JSON.stringify({
      model: 'mock-llm-v1',
      stream: true,
      tools: STANDARD_TOOLS,
      messages: [{ role: 'user', content: `[TRACE|${targetTrace.id}|p1_1_ttft]\nStart` }],
    })

    // 1. Disconnect during TTFT sleep (after 50ms of 1200ms TTFT)
    const sidTtft = 'sess-p1-1-ttft'
    const dropStarted = Date.now()
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: srv.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': sidTtft },
        },
        () => {},
      )
      req.on('error', () => {})
      req.end(payload)
      setTimeout(() => {
        req.destroy()
        resolve()
      }, 60)
    })
    // Wait a brief moment for server-side socket close event, well BEFORE 1200ms TTFT would expire
    await new Promise((r) => setTimeout(r, 40))
    const healthMid = (await (await fetch(`${base}/health`)).json()) as {
      stepRollbacksTotal?: number
      activeStreams?: number
    }
    assert.ok(Date.now() - dropStarted < 800, 'TTFT disconnect rollback must NOT wait for full TTFT timer')
    assert.equal(healthMid.stepRollbacksTotal, 1, 'Synchronous close listener must roll back immediately during TTFT')
    assert.equal(healthMid.activeStreams, 0, 'sleepOrClose must wake stream and decrement activeStreams immediately')

    // Immediate retry (non-streaming for quick verification, or streaming) must replay step 0
    const retryRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': sidTtft },
      body: JSON.stringify({
        model: 'mock-llm-v1',
        stream: false,
        tools: STANDARD_TOOLS,
        messages: [{ role: 'user', content: `[TRACE|${targetTrace.id}|p1_1_ttft]\nStart` }],
      }),
    })
    assert.equal(retryRes.status, 200)
    const retryJson = (await retryRes.json()) as {
      choices: Array<{ message: { tool_calls?: Array<{ function: { arguments: string } }> } }>
    }
    assert.equal(
      retryJson.choices[0]?.message.tool_calls?.[0]?.function.arguments,
      targetTrace.steps[0]!.toolCalls[0]!.arguments,
      'Retry after TTFT disconnect must replay step 0 verbatim',
    )

    // 2. Disconnect during token pacing after first SSE chunk arrives
    const sidPace = 'sess-p1-1-pace'
    const pacePayload = JSON.stringify({
      model: 'mock-llm-v1',
      stream: true,
      tools: STANDARD_TOOLS,
      messages: [{ role: 'user', content: `[TRACE|${targetTrace.id}|p1_1_pace]\nStart` }],
    })
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: srv.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': sidPace },
        },
        (res) => {
          res.once('data', () => {
            req.destroy()
            resolve()
          })
        },
      )
      req.on('error', () => {})
      req.end(pacePayload)
    })
    await new Promise((r) => setTimeout(r, 40))
    const healthAfterPace = (await (await fetch(`${base}/health`)).json()) as {
      stepRollbacksTotal?: number
      activeStreams?: number
    }
    assert.equal(healthAfterPace.stepRollbacksTotal, 2, 'Disconnect during pacing must roll back immediately')
    assert.equal(healthAfterPace.activeStreams, 0, 'Pacing disconnect must release activeStreams immediately')
  } finally {
    await srv.close()
  }
})

test('C5 Regression (P1-4): /health exposes sseIntegrityMarker and CLI honors MOCK_LLM_SSE_INTEGRITY_MARKER env var', async () => {
  const { spawn } = await import('node:child_process')
  const srvStress = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'stress-exec' as ProfileId },
  })
  const srvBalanced = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'starter' },
  })
  try {
    const hStress = (await (await fetch(`http://127.0.0.1:${srvStress.port}/health`)).json()) as {
      sseIntegrityMarker?: boolean
    }
    const hBal = (await (await fetch(`http://127.0.0.1:${srvBalanced.port}/health`)).json()) as {
      sseIntegrityMarker?: boolean
    }
    assert.equal(hStress.sseIntegrityMarker, true)
    assert.equal(hBal.sseIntegrityMarker, false)
  } finally {
    await srvStress.close()
    await srvBalanced.close()
  }

  // Spawn compiled CLI with MOCK_LLM_SSE_INTEGRITY_MARKER=true on starter profile (default false) and check /health
  const cliPath = path.resolve(process.cwd(), 'dist/src/cli.js')
  const child = spawn(
    process.execPath,
    [cliPath, 'serve', '--host=127.0.0.1', '--port=0', '--profile=starter', '--ttft-ms=0', '--tok-per-sec=0'],
    {
      env: { ...process.env, MOCK_LLM_SSE_INTEGRITY_MARKER: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  try {
    const listenUrl = await new Promise<string>((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error(`CLI failed to start; output=${buf}`)), 8_000)
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        const m = /listening on (http:\/\/[^\s]+)/.exec(buf)
        if (m) {
          clearTimeout(timer)
          resolve(m[1]!)
        }
      })
      child.stderr.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`CLI exited early with code ${code}: ${buf}`))
      })
    })
    const hCli = (await (await fetch(`${listenUrl}/health`)).json()) as { sseIntegrityMarker?: boolean }
    assert.equal(hCli.sseIntegrityMarker, true, 'MOCK_LLM_SSE_INTEGRITY_MARKER=true must enable sseIntegrityMarker')
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  }
})

test('C5 Regression (P1-6): Gemini JSON-array bracket backpressure/disconnect & write-error classification before maybeAbort across codecs', async () => {
  const { EventEmitter } = await import('node:events')
  const {
    sendAnthropicCompletion,
    sendGeminiCompletion,
    sendOpenAiResponsesCompletion,
  } = await import('../src/protocols/index.js')

  type FakeRes = import('node:http').ServerResponse &
    InstanceType<typeof EventEmitter> & {
      writableEnded: boolean
      destroyed: boolean
      closed: boolean
      chunks: string[]
    }

  const makeFakeRes = (onWrite: (chunk: string, idx: number, res: FakeRes) => boolean): FakeRes => {
    const res = new EventEmitter() as unknown as FakeRes
    res.writableEnded = false
    res.destroyed = false
    res.closed = false
    res.chunks = []
    let idx = 0
    res.writeHead = (() => res) as never
    res.write = ((chunk: string) => {
      res.chunks.push(String(chunk))
      return onWrite(String(chunk), idx++, res)
    }) as never
    res.end = (() => {
      res.writableEnded = true
      return res
    }) as never
    res.destroy = (() => {
      res.destroyed = true
      return res
    }) as never
    return res
  }

  // 1. Gemini JSON-array: opening `[\n` triggers backpressure wait and closing `\n]` disconnect returns clientDisconnected=true
  let openDrainFired = false
  const gemRes = makeFakeRes((chunk, idx, res) => {
    if (idx === 0) {
      assert.equal(chunk, '[\n')
      setTimeout(() => {
        openDrainFired = true
        res.emit('drain')
      }, 15)
      return false
    }
    if (chunk === '\n]') {
      res.destroyed = true
      return false
    }
    return true
  })
  const gemStats = await sendGeminiCompletion(gemRes, {
    id: 'gem_bp_1',
    created: 1,
    model: 'gemini-2.5-pro',
    stream: true,
    reasoning: '',
    content: 'hello',
    paceArgs: false,
    promptTokens: 10,
    ttftMs: 0,
    tokPerSec: 0,
    abortMidstream: false,
    meta: { geminiSse: false },
  })
  assert.equal(openDrainFired, true, 'Gemini JSON-array must await drain on opening "[\\n"')
  assert.equal(gemStats.clientDisconnected, true, 'Disconnect on closing "\\n]" must set clientDisconnected=true')
  assert.equal(gemStats.aborted, false)
  assert.ok((gemStats.backpressureEvents ?? 0) >= 1)

  // 2. Anthropic, Responses, and Gemini must return clientDisconnected=true (NOT aborted=true) when write fails even with abortMidstream=true
  const codecs = [
    { name: 'anthropic', fn: sendAnthropicCompletion, failAt: 1 },
    { name: 'responses', fn: sendOpenAiResponsesCompletion, failAt: 1 },
    { name: 'gemini-sse', fn: sendGeminiCompletion, failAt: 1 },
  ] as const
  for (const c of codecs) {
    let destroyCalled = false
    const res = makeFakeRes((_chunk, idx, r) => {
      if (idx >= c.failAt) {
        r.destroyed = true
        return false
      }
      return true
    })
    res.destroy = (() => {
      destroyCalled = true
      res.destroyed = true
      return res
    }) as never
    const stats = await c.fn(res, {
      id: `test_${c.name}`,
      created: 1,
      model: 'mock-llm-v1',
      stream: true,
      reasoning: 'thinking content here for multiple chunks to test abort order',
      content: 'assistant text content here for multiple chunks',
      paceArgs: false,
      promptTokens: 10,
      ttftMs: 0,
      tokPerSec: 0,
      abortMidstream: true,
      meta: { geminiSse: true },
    })
    assert.equal(
      stats.aborted,
      false,
      `${c.name}: failed write (!ok) must be classified as clientDisconnected, not aborted`,
    )
    assert.equal(stats.clientDisconnected, true, `${c.name}: failed write (!ok) must set clientDisconnected=true`)
    assert.equal(destroyCalled, false, `${c.name}: failed write (!ok) must return before maybeAbort() destroys socket`)
  }
})

test('C5 Regression (P2-1 & P2-2): POSIX /bin/sh Rolling GC handles 08/09 turns, nested git init stays isolated, and long traces match 31 steps', async () => {
  const { buildRollingGcBashCommand } = await import('../src/index.js')

  // 1. P2-1: POSIX /bin/sh (dash) execution on t0008 and t0009 (would fail under $((10#$num)) or octal parsing)
  const gcWs = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-posix-gc-'))
  try {
    const sidTag = 'aabbccdd'
    const runRoot = path.join(gcWs, 'bench_runs', sidTag)
    for (const d of ['t0007_a', 't0008_b', 't0009_c', 't0010_d', 'stateful_repo']) {
      fs.mkdirSync(path.join(runRoot, d), { recursive: true })
    }
    const cmd = buildRollingGcBashCommand(sidTag, 16, 8) // cutoff = 9 -> deletes 7, 8; keeps 9, 10, stateful_repo
    const shRes = spawnSync('/bin/sh', ['-c', cmd], { cwd: gcWs, encoding: 'utf8' })
    assert.equal(shRes.status, 0, `/bin/sh Rolling GC failed: ${shRes.stderr}`)
    assert.ok(shRes.stdout.includes(`GC_OK sid=${sidTag} turn=16 cutoff=9`))
    const remaining = fs.readdirSync(runRoot).sort()
    assert.deepEqual(remaining, ['stateful_repo', 't0009_c', 't0010_d'])
  } finally {
    fs.rmSync(gcWs, { recursive: true, force: true })
  }

  // 2. P2-2a: Git workflow executed inside an existing parent git repo MUST create nested .git without mutating parent
  const parentRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-parent-git-'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-parent-tmp-'))
  try {
    const initParent = spawnSync(
      'bash',
      ['-lc', 'git init -q && git config user.email "p@local" && git config user.name "Parent" && echo root > ROOT.txt && git add ROOT.txt && git commit -q -m "parent init"'],
      { cwd: parentRepo, encoding: 'utf8' },
    )
    assert.equal(initParent.status, 0, initParent.stderr)
    const parentHeadBefore = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: parentRepo, encoding: 'utf8' }).stdout.trim()

    const traces = new TraceCatalog({ profile: 'stress-exec', includeBuiltinStarter: false }).traces
    const gitTrace = traces.find((t) => t.id.startsWith('exec:coding-terminal:git-workflow-01-'))!
    assert.ok(gitTrace)
    for (const st of gitTrace.steps) {
      for (const tc of st.toolCalls) {
        const exec = executeToolInTempWorkspace(parentRepo, tmpDir, tc.name, tc.arguments)
        assert.equal(exec.ok, true, `Nested git trace step failed: ${exec.output}`)
      }
    }
    const parentHeadAfter = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: parentRepo, encoding: 'utf8' }).stdout.trim()
    assert.equal(parentHeadAfter, parentHeadBefore, 'Nested git trace must NEVER commit to parent git repo')

    // 3. P2-2b: Long archetype 14 traces must report exact 31-step count
    const longTraces = traces.filter((t) => t.depthTier === 'long')
    assert.equal(longTraces.length, 6)
    for (const lt of longTraces) {
      assert.equal(lt.steps.length, 31, `Expected 31 steps for ${lt.id}, got ${lt.steps.length}`)
      assert.ok(lt.title.includes('[Long 31-Step]'), `Title mismatch: ${lt.title}`)
    }
  } finally {
    fs.rmSync(parentRepo, { recursive: true, force: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('C5 Regression (P2-3): startMockLlmServer rejects invalid maxRequestBytes, keepAliveTimeoutMs, and requestTimeoutMs with RangeError', async () => {
  const baseCfg = {
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'starter' as ProfileId },
  }
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, maxRequestBytes: 512 }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, maxRequestBytes: Number.NaN }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, maxRequestBytes: 600 * 1024 * 1024 }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, keepAliveTimeoutMs: 500 }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, keepAliveTimeoutMs: 2_147_483_647 }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, requestTimeoutMs: -1 }), RangeError)
  await assert.rejects(() => startMockLlmServer({ ...baseCfg, requestTimeoutMs: 2_147_483_648 }), RangeError)
})

