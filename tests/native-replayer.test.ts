import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startMockLlmServer, type CanonicalRequest } from '../src/index.js'

const FULL_DSH_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'bash',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      parameters: { type: 'object', properties: { pattern: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'job_output',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          wait: { type: 'boolean' },
          timeout_ms: { type: 'number' },
        },
        required: ['job_id'],
      },
    },
  },
]

interface ChatResp {
  choices: Array<{
    finish_reason: string
    message: {
      role: string
      content: string | null
      reasoning_content?: string
      tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
    }
  }>
}

async function postChat(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: ChatResp }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'mock-llm-v2', stream: false, ...body }),
  })
  const json = (await res.json()) as ChatResp
  return { status: res.status, json }
}

test('INV-1 & INV-7: native DSH discovery schema, 7 categories, and O(1) stateful x-session-id replay with concurrent isolation', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })

  try {
    // Verify v2 native DSH /health & /v1/datasets schema
    const health = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as Record<string, unknown>
    assert.equal(health.architecture, 'native-dsh-trace-replayer-v2')

    const dsRes = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/datasets`)).json()) as {
      availableCategories: string[]
      effectiveCategoryWeights: Record<string, number>
      datasets: Array<{ id: string }>
    }
    const expectedCats = [
      'coding-terminal',
      'workplace-office',
      'writing-content',
      'tool-orchestration',
      'finance-docs',
      'search-swarm',
      'social-safety',
    ]
    assert.deepEqual(dsRes.availableCategories, expectedCats)
    assert.ok(!dsRes.datasets.some((d) => d.id === 'swe-bench-verified' || d.id === 'humaneval-plus'))
    assert.equal(dsRes.effectiveCategoryWeights['coding-terminal'], 0.3)
    assert.equal(dsRes.effectiveCategoryWeights['workplace-office'], 0.25)
    assert.equal(dsRes.effectiveCategoryWeights['writing-content'], 0.15)
    assert.equal(dsRes.effectiveCategoryWeights['tool-orchestration'], 0.12)
    assert.equal(dsRes.effectiveCategoryWeights['finance-docs'], 0.1)
    assert.equal(dsRes.effectiveCategoryWeights['search-swarm'], 0.05)
    assert.equal(dsRes.effectiveCategoryWeights['social-safety'], 0.03)

    // Verify /v1/traces and /v1/traces/sample
    const tracesList = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      total: number
      items: Array<{ id: string; category: string; stepCount: number }>
    }
    assert.ok(tracesList.total >= 7, `expected >= 7 built-in starter native DSH traces, got ${tracesList.total}`)
    assert.ok(tracesList.items.every((t) => t.stepCount >= 1))

    // INV-1: Natural prompt WITHOUT synthetic [MOCK|...] tag still replays a multi-step native DSH trace via x-session-id
    const messagesA: Array<Record<string, unknown>> = [
      { role: 'user', content: 'Please inspect the workspace project, fix the failing module test, and verify.' },
    ]
    const messagesB: Array<Record<string, unknown>> = [
      { role: 'user', content: 'Analyze the Q4 treasury report metrics and summarize key anomalies.' },
    ]

    const step0A = await postChat(
      srv.port,
      { messages: messagesA, tools: FULL_DSH_TOOLS },
      { 'x-session-id': 'sess-concurrent-A' },
    )
    assert.equal(step0A.status, 200)
    const msg0A = step0A.json.choices[0]!.message
    assert.ok(
      !(msg0A.content ?? '').includes('Hello from **@dinkerlay/mock-llm**'),
      'Must NOT return canned welcome banner when x-session-id + tools are provided',
    )
    assert.ok(
      (msg0A.tool_calls?.length ?? 0) > 0,
      `Expected native DSH tool_calls on step 0, got finish_reason=${step0A.json.choices[0]!.finish_reason}`,
    )

    // Interleave Session B
    const step0B = await postChat(
      srv.port,
      { messages: messagesB, tools: FULL_DSH_TOOLS },
      { 'x-session-id': 'sess-concurrent-B' },
    )
    assert.equal(step0B.status, 200)
    assert.ok((step0B.json.choices[0]!.message.tool_calls?.length ?? 0) > 0)

    // Drive Session A to completion
    let finishedA = false
    let roundsA = 1
    let lastMsgA = msg0A
    while (!finishedA && roundsA < 40) {
      messagesA.push(lastMsgA as unknown as Record<string, unknown>)
      for (const tc of lastMsgA.tool_calls ?? []) {
        messagesA.push({ role: 'tool', tool_call_id: tc.id, content: 'exit_code=0\nOK' })
      }
      const next = await postChat(
        srv.port,
        { messages: messagesA, tools: FULL_DSH_TOOLS },
        { 'x-session-id': 'sess-concurrent-A' },
      )
      assert.equal(next.status, 200)
      roundsA++
      const choice = next.json.choices[0]!
      if (choice.finish_reason === 'stop') {
        finishedA = true
        assert.ok((choice.message.content ?? '').trim().length > 0, 'Final stop must include non-empty content')
      } else {
        lastMsgA = choice.message
      }
    }
    assert.ok(finishedA, 'Session A should complete its trace with finish_reason=stop')
    assert.ok(roundsA >= 2, 'Session A should advance through multiple steps')
  } finally {
    await srv.close()
  }
})

test('INV-2 & INV-3: auxiliary title/compaction calls never advance cursor, and context compaction shrinking messages never rewinds cursor', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })

  try {
    // Pick a starter trace with >= 4 steps explicitly via /v1/traces
    const list = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      items: Array<{ id: string; stepCount: number }>
    }
    const multiTrace = list.items.find((t) => t.stepCount >= 4)
    assert.ok(multiTrace, 'Starter catalog must include at least one trace with >= 4 steps')

    const sid = 'sess-aux-and-compact'
    const tag = `[TRACE|${multiTrace.id}|run001]`

    // Step 0
    const r0 = await postChat(
      srv.port,
      { messages: [{ role: 'user', content: `${tag} Execute task.` }], tools: FULL_DSH_TOOLS },
      { 'x-session-id': sid },
    )
    assert.equal(r0.status, 200)
    const tc0 = r0.json.choices[0]!.message.tool_calls?.[0]
    assert.ok(tc0, 'Step 0 must emit tool call')

    // INV-2: Fire auxiliary title + compaction requests using the SAME x-session-id
    const auxTitle = await postChat(
      srv.port,
      {
        messages: [
          { role: 'system', content: 'Create a concise title for an AI assistant session.' },
          { role: 'user', content: 'Generate title' },
        ],
      },
      { 'x-session-id': sid, 'x-dsh-purpose': 'title' },
    )
    assert.equal(auxTitle.status, 200)
    assert.equal(auxTitle.json.choices[0]!.finish_reason, 'stop')
    assert.equal(auxTitle.json.choices[0]!.message.tool_calls, undefined)

    const auxCompact = await postChat(
      srv.port,
      {
        messages: [{ role: 'user', content: 'Summarize conversation so far for compaction.' }],
      },
      { 'x-session-id': sid, 'x-dsh-purpose': 'compaction' },
    )
    assert.equal(auxCompact.status, 200)
    assert.equal(auxCompact.json.choices[0]!.finish_reason, 'stop')

    // Step 1 (normal) — must be step 1, NOT skipped by aux calls
    const r1 = await postChat(
      srv.port,
      {
        messages: [
          { role: 'user', content: `${tag} Execute task.` },
          r0.json.choices[0]!.message,
          { role: 'tool', tool_call_id: tc0.id, content: 'step 0 ok' },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': sid },
    )
    const tc1 = r1.json.choices[0]!.message.tool_calls?.[0]
    assert.ok(tc1, 'Step 1 must emit tool call')

    // Verify by comparing with a clean control session (no aux calls) that step 1 matches identically!
    const ctrl0 = await postChat(
      srv.port,
      { messages: [{ role: 'user', content: `${tag} Execute task.` }], tools: FULL_DSH_TOOLS },
      { 'x-session-id': 'sess-ctrl-clean' },
    )
    const ctrl1 = await postChat(
      srv.port,
      {
        messages: [
          { role: 'user', content: `${tag} Execute task.` },
          ctrl0.json.choices[0]!.message,
          { role: 'tool', tool_call_id: ctrl0.json.choices[0]!.message.tool_calls![0]!.id, content: 'step 0 ok' },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': 'sess-ctrl-clean' },
    )
    assert.equal(
      tc1.function.arguments,
      ctrl1.json.choices[0]!.message.tool_calls?.[0]?.function.arguments,
      'Auxiliary title/compaction calls must NEVER advance main cursor',
    )

    // INV-3: Simulate DSH compaction — shrink messages array to length 2 (losing original tag & prior messages!)
    const r2Compacted = await postChat(
      srv.port,
      {
        messages: [
          { role: 'user', content: '<compacted-summary>Prior steps completed cleanly.</compacted-summary>' },
          { role: 'tool', tool_call_id: tc1.id, content: 'step 1 ok' },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': sid },
    )
    const ctrl2 = await postChat(
      srv.port,
      {
        messages: [
          { role: 'user', content: `${tag} Execute task.` },
          ctrl0.json.choices[0]!.message,
          { role: 'tool', tool_call_id: ctrl0.json.choices[0]!.message.tool_calls![0]!.id, content: 'step 0 ok' },
          ctrl1.json.choices[0]!.message,
          { role: 'tool', tool_call_id: ctrl1.json.choices[0]!.message.tool_calls![0]!.id, content: 'step 1 ok' },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': 'sess-ctrl-clean' },
    )
    assert.deepEqual(
      r2Compacted.json.choices[0]!.message.tool_calls?.map((t) => ({ name: t.function.name, args: t.function.arguments })),
      ctrl2.json.choices[0]!.message.tool_calls?.map((t) => ({ name: t.function.name, args: t.function.arguments })),
      'Shrinking messages after context compaction must NOT rewind x-session-id cursor',
    )
  } finally {
    await srv.close()
  }
})

test('INV-4: native DSH background job_output pause/resume state machine with bounded max-poll loop guard', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })

  try {
    const list = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      items: Array<{ id: string; stepCount: number }>
    }
    const multiTrace = list.items.find((t) => t.stepCount >= 3)!
    const sid = 'sess-bg-job'
    const tag = `[TRACE|${multiTrace.id}|runjob]`

    const r0 = await postChat(
      srv.port,
      { messages: [{ role: 'user', content: `${tag} run` }], tools: FULL_DSH_TOOLS },
      { 'x-session-id': sid },
    )
    const tc0 = r0.json.choices[0]!.message.tool_calls![0]!

    // Tool result says bash moved to background job `job_99a1`
    const msgs: Array<Record<string, unknown>> = [
      { role: 'user', content: `${tag} run` },
      r0.json.choices[0]!.message,
      {
        role: 'tool',
        tool_call_id: tc0.id,
        content: 'Building...\n[still running after 30000ms; moved to background job job_99a1]',
      },
    ]
    const wait1 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const waitTc = wait1.json.choices[0]!.message.tool_calls?.[0]
    assert.ok(waitTc, 'Must emit job_output wait call when tool moved to background job')
    assert.equal(waitTc.function.name, 'job_output')
    const waitArgs = JSON.parse(waitTc.function.arguments) as Record<string, unknown>
    assert.equal(waitArgs.job_id, 'job_99a1')
    assert.equal(waitArgs.wait, true)

    // Repeat still-running 8 more times -> bounded guard must eventually release cursor (no infinite loop!)
    let released = false
    for (let i = 0; i < 10; i++) {
      msgs.push(wait1.json.choices[0]!.message)
      msgs.push({
        role: 'tool',
        tool_call_id: waitTc.id,
        content: `[still running after 120000ms; moved to background job job_99a1]`,
      })
      const poll = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
      const tc = poll.json.choices[0]!.message.tool_calls?.[0]
      if (!tc || tc.function.name !== 'job_output') {
        released = true
        break
      }
    }
    assert.ok(released, 'Bounded job_output poll guard must prevent infinite waiting loops')
  } finally {
    await srv.close()
  }
})

test('INV-5 & INV-6: undeclared tool filtering, container path normalization, and multi-turn session chaining', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })

  try {
    // INV-5: Declare ONLY `bash` — verify NO undeclared tool (`read`, `write`, `edit`, `web_search`, etc.) is ever emitted!
    const bashOnlyTools = [FULL_DSH_TOOLS[0]!]
    const sidRestricted = 'sess-restricted-tools'
    const msgsR: Array<Record<string, unknown>> = [
      { role: 'user', content: 'Inspect and edit files in the repo.' },
    ]
    for (let step = 0; step < 25; step++) {
      const resp = await postChat(
        srv.port,
        { messages: msgsR, tools: bashOnlyTools },
        { 'x-session-id': sidRestricted },
      )
      assert.equal(resp.status, 200)
      const ch = resp.json.choices[0]!
      for (const tc of ch.message.tool_calls ?? []) {
        assert.equal(tc.function.name, 'bash', `Emitted undeclared tool "${tc.function.name}" when only bash was declared`)
      }
      if (ch.finish_reason === 'stop') break
      msgsR.push(ch.message as unknown as Record<string, unknown>)
      for (const tc of ch.message.tool_calls ?? []) {
        msgsR.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' })
      }
    }

    // INV-5b: Verify workspace path normalization — no file tool call should emit raw `/app/` or `/workspace/` absolute prefix
    const allTraces = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      items: Array<{ id: string }>
    }
    for (const tr of allTraces.items.slice(0, 7)) {
      const sidPath = `sess-path-${tr.id}`
      const msgsP: Array<Record<string, unknown>> = [{ role: 'user', content: `[TRACE|${tr.id}|p1] go` }]
      for (let i = 0; i < 20; i++) {
        const resp = await postChat(
          srv.port,
          { messages: msgsP, tools: FULL_DSH_TOOLS },
          { 'x-session-id': sidPath },
        )
        const ch = resp.json.choices[0]!
        for (const tc of ch.message.tool_calls ?? []) {
          if (['read', 'write', 'edit', 'grep', 'glob'].includes(tc.function.name)) {
            const parsed = JSON.parse(tc.function.arguments) as Record<string, unknown>
            const p = String(parsed.path ?? parsed.file_path ?? '')
            assert.ok(
              !p.startsWith('/app/') && !p.startsWith('/workspace/'),
              `Container-absolute path "${p}" was not normalized to workspace-relative in tool "${tc.function.name}"`,
            )
          }
        }
        if (ch.finish_reason === 'stop') break
        msgsP.push(ch.message as unknown as Record<string, unknown>)
        for (const tc of ch.message.tool_calls ?? []) {
          msgsP.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' })
        }
      }
    }

    // INV-6: Multi-turn session chaining — complete turn 1, then send a brand-new user prompt on the SAME x-session-id
    const sidChain = 'sess-multiturn-chain'
    const msgsC: Array<Record<string, unknown>> = [
      { role: 'user', content: 'Turn 1: run initial analysis on the workspace.' },
    ]
    let turn1Done = false
    for (let i = 0; i < 30; i++) {
      const resp = await postChat(srv.port, { messages: msgsC, tools: FULL_DSH_TOOLS }, { 'x-session-id': sidChain })
      const ch = resp.json.choices[0]!
      msgsC.push(ch.message as unknown as Record<string, unknown>)
      if (ch.finish_reason === 'stop') {
        turn1Done = true
        break
      }
      for (const tc of ch.message.tool_calls ?? []) {
        msgsC.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' })
      }
    }
    assert.ok(turn1Done, 'Turn 1 must finish cleanly')

    // Now user sends a brand-new follow-up prompt (Turn 2) on SAME x-session-id!
    msgsC.push({ role: 'user', content: 'Turn 2: now write a follow-up summary report and run final checks.' })
    const turn2Start = await postChat(srv.port, { messages: msgsC, tools: FULL_DSH_TOOLS }, { 'x-session-id': sidChain })
    assert.equal(turn2Start.status, 200)
    assert.ok(
      !(turn2Start.json.choices[0]!.message.content ?? '').includes('Hello from **@dinkerlay/mock-llm**'),
      'Turn 2 follow-up must chain into a real trace, not a welcome banner',
    )
    const healthAfter = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as {
      sessionChainsTotal: number
    }
    assert.ok(healthAfter.sessionChainsTotal >= 1, `Expected sessionChainsTotal >= 1, got ${healthAfter.sessionChainsTotal}`)
  } finally {
    await srv.close()
  }
})

// ── C5 Permanent Regression Suite (Round-1 L3 Adversarial Findings P0-1..P0-4, P1-1..P1-7, P2-1, P2-5) ──

import {
  MAX_TOOL_ARGS_BYTES,
  SessionCursorStore,
  adaptStepToolCalls,
  boundJsonObjectToMaxBytes,
  detectAuxiliaryRequest,
  normalizeWorkspacePath,
} from '../src/session-store.js'
import { TraceCatalog } from '../src/traces/catalog.js'
import type { NativeTrace } from '../src/types.js'
import type { CanonicalToolDefinition } from '../src/protocols/types.js'

const DSH_CANONICAL_TOOLS: CanonicalToolDefinition[] = FULL_DSH_TOOLS.map((t) => ({
  name: t.function.name,
  properties: t.function.parameters.properties as Record<string, unknown>,
  required: [...(t.function.parameters.required ?? [])],
}))

test('C5 Regression (P0-1, P0-2, P1-6): stale Turn-1 tag never hijacks Turn-2, trailing <system-reminder> preserves chaining, and checkpoints/job notices never false-chain', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })
  try {
    const list = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      items: Array<{ id: string; stepCount: number }>
    }
    const traceA = list.items.find((t) => t.stepCount >= 3)!
    const sid = 'sess-p01-p02-p16'

    // Turn 1 with explicit [TRACE|...] tag driven to completion
    const msgs: Array<Record<string, unknown>> = [
      { role: 'user', content: `[TRACE|${traceA.id}|r1] Run Turn 1.` },
    ]
    let turn1Step0Args = ''
    for (let i = 0; i < 30; i++) {
      const r = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
      const ch = r.json.choices[0]!
      if (i === 0) turn1Step0Args = ch.message.tool_calls?.[0]?.function.arguments ?? ''
      msgs.push(ch.message as unknown as Record<string, unknown>)
      if (ch.finish_reason === 'stop') break
      for (const tc of ch.message.tool_calls ?? []) {
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' })
      }
    }

    // P1-6: Idle compaction checkpoint & background-job settlement notice on completed session MUST NOT trigger chaining
    const healthBeforeIdle = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as {
      sessionChainsTotal: number
    }
    await postChat(
      srv.port,
      {
        messages: [
          ...msgs,
          {
            role: 'user',
            content:
              'This is an automatically generated checkpoint condensing an earlier span.\n<compacted-summary>Summary</compacted-summary>',
          },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': sid },
    )
    await postChat(
      srv.port,
      {
        messages: [
          ...msgs,
          { role: 'user', content: 'background job bg_9 (bash) finished [status: completed]' },
        ],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': sid },
    )
    await postChat(
      srv.port,
      {
        messages: [...msgs, { role: 'user', content: 'background job ended; use job_list for id.' }],
        tools: FULL_DSH_TOOLS,
      },
      { 'x-session-id': sid },
    )
    const healthAfterIdle = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as {
      sessionChainsTotal: number
    }
    assert.equal(
      healthAfterIdle.sessionChainsTotal,
      healthBeforeIdle.sessionChainsTotal,
      'P1-6: Compaction checkpoints and job settlement notices must NOT falsely chain a completed session',
    )

    // P0-2: Turn 2 genuine follow-up WITH real DSH trailing <system-reminder> MUST chain cleanly
    msgs.push({ role: 'user', content: 'Turn 2 natural follow-up without any explicit tag.' })
    msgs.push({
      role: 'user',
      content: '<system-reminder>\nCurrent time: 2026-12-31T19:00:00Z\n</system-reminder>',
    })
    const t2s0 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const healthAfterChain = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as {
      sessionChainsTotal: number
    }
    assert.equal(
      healthAfterChain.sessionChainsTotal,
      healthBeforeIdle.sessionChainsTotal + 1,
      'P0-2: Trailing <system-reminder> must NOT block Turn-2 natural follow-up chaining',
    )
    const t2Tc0 = t2s0.json.choices[0]!.message.tool_calls?.[0]
    assert.ok(t2Tc0, 'Turn 2 step 0 should emit a tool call')

    // P0-1: Tool result returns on Turn 2 while Turn 1 [TRACE|traceA|r1] still sits in message history -> MUST NOT hijack!
    msgs.push(t2s0.json.choices[0]!.message as unknown as Record<string, unknown>)
    msgs.push({ role: 'tool', tool_call_id: t2Tc0.id, content: 'turn 2 step 0 ok' })
    const t2s1 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const healthAfterT2S1 = (await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()) as {
      sessionChainsTotal: number
    }
    assert.equal(
      healthAfterT2S1.sessionChainsTotal,
      healthAfterChain.sessionChainsTotal,
      'P0-1: Stale Turn-1 [TRACE|...] tag in history must NEVER re-match or hijack Turn 2',
    )
    const t2s1Args = t2s1.json.choices[0]!.message.tool_calls?.[0]?.function.arguments ?? ''
    assert.notEqual(
      t2s1Args,
      turn1Step0Args,
      'P0-1: Turn 2 step 1 must NOT rewind back to Turn 1 step 0',
    )
  } finally {
    await srv.close()
  }
})

test('C5 Regression (P0-2, P0-4): real DSH background job markers, trailing <system-reminder>, multi-poll [status: running], and no false positives', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v2',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter' },
  })
  try {
    const list = (await (await fetch(`http://127.0.0.1:${srv.port}/v1/traces`)).json()) as {
      items: Array<{ id: string; stepCount: number }>
    }
    const multiTrace = list.items.find((t) => t.stepCount >= 4)!
    const sid = 'sess-p04-real-dsh-jobs'

    const msgs: Array<Record<string, unknown>> = [
      { role: 'user', content: `[TRACE|${multiTrace.id}|jrun] start` },
    ]
    const r0 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const tc0 = r0.json.choices[0]!.message.tool_calls![0]!
    msgs.push(r0.json.choices[0]!.message as unknown as Record<string, unknown>)

    // P0-4 #1 + P0-2: `started background job bg_42` followed by trailing `<system-reminder>`
    msgs.push({ role: 'tool', tool_call_id: tc0.id, content: 'started background job bg_42' })
    msgs.push({ role: 'user', content: '<system-reminder>Time sampled while preparing turn.</system-reminder>' })
    const p1 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const p1Tc = p1.json.choices[0]!.message.tool_calls?.[0]
    assert.equal(p1Tc?.function.name, 'job_output', 'Must emit job_output on `started background job` + trailing reminder')
    assert.equal((JSON.parse(p1Tc!.function.arguments) as Record<string, unknown>).job_id, 'bg_42')

    // P0-4 #2: Multi-poll `(no new output)\n[status: running]` + trailing `<system-reminder>` continues polling bg_42
    msgs.push(p1.json.choices[0]!.message as unknown as Record<string, unknown>)
    msgs.push({ role: 'tool', tool_call_id: p1Tc!.id, content: '(no new output)\n[status: running]' })
    msgs.push({ role: 'user', content: '<system-reminder>tick 2</system-reminder>' })
    const p2 = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const p2Tc = p2.json.choices[0]!.message.tool_calls?.[0]
    assert.equal(p2Tc?.function.name, 'job_output', 'Must keep polling remembered pendingJobId on [status: running]')
    assert.equal((JSON.parse(p2Tc!.function.arguments) as Record<string, unknown>).job_id, 'bg_42')

    // P0-4 #3: Terminal `[status: completed]` + prose mentioning "moved to background job automatically." MUST NOT emit bogus job_output
    msgs.push(p2.json.choices[0]!.message as unknown as Record<string, unknown>)
    msgs.push({
      role: 'tool',
      tool_call_id: p2Tc!.id,
      content: 'Note: long commands are moved to background job automatically.\n[status: completed]',
    })
    const resumed = await postChat(srv.port, { messages: msgs, tools: FULL_DSH_TOOLS }, { 'x-session-id': sid })
    const resumedTc = resumed.json.choices[0]!.message.tool_calls?.[0]
    assert.notEqual(
      resumedTc?.function.name,
      'job_output',
      'Must NOT trigger false-positive job_output on prose or [status: completed]',
    )
  } finally {
    await srv.close()
  }
})

test('C5 Regression (P0-3, P1-2, P1-3, P1-7): bash.workdir & Windows/null-byte paths, str_replace_editor dispatch, Toolathon aliases, and hard 256 KiB arg bound', () => {
  // P1-3 path hygiene
  assert.equal(normalizeWorkspacePath('..\\..\\etc\\passwd'), 'etc/passwd')
  assert.equal(normalizeWorkspacePath('C:\\Users\\foo\\secret.txt'), 'Users/foo/secret.txt')
  assert.equal(normalizeWorkspacePath('/app/foo\u0000bar.txt'), 'foobar.txt')
  assert.equal(normalizeWorkspacePath('/tmp'), '.tmp')
  assert.equal(normalizeWorkspacePath('/tmp_workspace/sam3'), 'sam3')
  assert.equal(normalizeWorkspacePath('/mnt/jfs-00/proj/file.py'), 'proj/file.py')

  // P0-3: bash.workdir + str_replace_editor (view / create / str_replace / undo_edit) + P1-7 Toolathon adapters
  const adapted = adaptStepToolCalls({
    step: {
      reasoning: '',
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [
        { name: 'bash', arguments: JSON.stringify({ command: 'ls', workdir: '/tmp_workspace/sam3' }) },
        {
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'view', path: '/workspace/a.py', view_range: [10, 20] }),
        },
        {
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'create', path: '/app/b.py', file_text: 'print(1)\n' }),
        },
        {
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'str_replace', path: '/app/b.py', old_str: '1', new_str: '2' }),
        },
        {
          name: 'str_replace_editor',
          arguments: JSON.stringify({ command: 'undo_edit', path: '/app/b.py' }),
        },
        {
          name: 'local-python-execute',
          arguments: JSON.stringify({ code: 'print(42)' }),
        },
        {
          name: 'filesystem-edit_file',
          arguments: JSON.stringify({ path: '/tmp_workspace/x.txt', edits: [{ oldText: 'old', newText: 'new' }] }),
        },
        {
          name: 'filesystem-directory_tree',
          arguments: JSON.stringify({ path: '/workspace/src' }),
        },
      ],
    },
    declaredTools: DSH_CANONICAL_TOOLS,
    callIdPrefix: 'c_p03',
    normalizeContainerPaths: true,
  })

  // undo_edit dropped -> 7 calls remain
  assert.equal(adapted.length, 7)
  assert.equal(adapted[0]!.name, 'bash')
  assert.equal(JSON.parse(adapted[0]!.arguments).workdir, 'sam3')

  assert.equal(adapted[1]!.name, 'read')
  assert.equal(JSON.parse(adapted[1]!.arguments).path, 'a.py')
  assert.equal('command' in JSON.parse(adapted[1]!.arguments), false)

  assert.equal(adapted[2]!.name, 'write')
  assert.deepEqual(JSON.parse(adapted[2]!.arguments), { path: 'b.py', content: 'print(1)\n' })

  assert.equal(adapted[3]!.name, 'edit')
  assert.deepEqual(JSON.parse(adapted[3]!.arguments), { path: 'b.py', old_string: '1', new_string: '2' })

  assert.equal(adapted[4]!.name, 'bash')
  assert.ok(String(JSON.parse(adapted[4]!.arguments).command).includes('python3 - <<'))

  assert.equal(adapted[5]!.name, 'edit')
  assert.deepEqual(JSON.parse(adapted[5]!.arguments), { path: 'x.txt', old_string: 'old', new_string: 'new' })

  assert.equal(adapted[6]!.name, 'glob')
  assert.deepEqual(JSON.parse(adapted[6]!.arguments), { pattern: '**/*', path: 'src' })

  // P1-2: Multi-key, deeply nested, and JSON-escape-amplified payloads strictly <= MAX_TOOL_ARGS_BYTES
  const multiKey: Record<string, unknown> = {}
  for (let i = 0; i < 6; i++) multiKey[`k${i}`] = 'A'.repeat(50_000)
  const nested = { nested: { data: 'B'.repeat(350_000) } }
  const nullFlood = { data: '\u0000'.repeat(100_000) }
  for (const payload of [multiKey, nested, nullFlood]) {
    const out = boundJsonObjectToMaxBytes(payload, MAX_TOOL_ARGS_BYTES)
    assert.ok(
      Buffer.byteLength(out, 'utf8') <= MAX_TOOL_ARGS_BYTES,
      `Expected <= ${MAX_TOOL_ARGS_BYTES} bytes, got ${Buffer.byteLength(out, 'utf8')}`,
    )
    assert.doesNotThrow(() => JSON.parse(out))
  }
})

test('C5 Regression (P1-1, P2-1, P2-5): upstream DSH auxiliary purposes, NaN store validation, and intermediate text step continuation', () => {
  // P1-1: Real DSH LlmRequestPurposeMap values + prompt-based compaction WITH tools + trailing reminder
  const baseReq = {
    protocol: 'openai-chat' as const,
    model: 'mock-llm-v2',
    stream: false,
    messages: [{ role: 'user' as const, content: 'Fix bug' }],
    tools: DSH_CANONICAL_TOOLS,
    rawBody: {},
  }
  for (const purpose of ['timeline-report', 'auto-review', 'translation']) {
    assert.equal(detectAuxiliaryRequest({ 'x-dsh-purpose': purpose }, baseReq), 'auxiliary')
  }
  assert.equal(detectAuxiliaryRequest({ 'x-dsh-purpose': 'agent' }, baseReq), null)

  // Real DSH compaction directive with non-empty tools[] AND trailing <system-reminder>
  assert.equal(
    detectAuxiliaryRequest(
      {},
      {
        ...baseReq,
        messages: [
          { role: 'user', content: 'You are performing a CONTEXT CHECKPOINT COMPACTION of this conversation.' },
          { role: 'user', content: '<system-reminder>clock tick</system-reminder>' },
        ],
      },
    ),
    'compaction',
  )
  assert.equal(
    detectAuxiliaryRequest(
      {},
      {
        ...baseReq,
        tools: [],
        messages: [{ role: 'user', content: 'Update the session title from this JSON object: {"old":"x"}' }],
      },
    ),
    'title',
  )

  // P2-1: Non-finite / NaN config values fail loud with RangeError
  const dummyTrace: NativeTrace = {
    schemaVersion: 2,
    id: 'test:multi-text:1',
    taskId: 'multi-text:1',
    datasetId: 'builtin-starter',
    category: 'coding-terminal',
    depthTier: 'short',
    license: 'MIT',
    title: 'Multi-turn intermediate text trace',
    sourceUrl: 'https://example.com',
    initialPrompt: 'Step 0',
    toolNames: ['bash'],
    steps: [
      { reasoning: 'r0', content: 'Intermediate clarification question?', toolCalls: [], finishReason: 'stop' },
      {
        reasoning: 'r1',
        content: '',
        toolCalls: [{ name: 'bash', arguments: '{"command":"echo ok"}' }],
        finishReason: 'tool_calls',
      },
      { reasoning: 'r2', content: 'Final answer.', toolCalls: [], finishReason: 'stop' },
    ],
  }
  const miniCatalog = {
    getTrace: (id: string) => (id === dummyTrace.id ? dummyTrace : undefined),
    drawWeightedTrace: () => dummyTrace,
  } as unknown as TraceCatalog
  assert.throws(() => new SessionCursorStore(miniCatalog, { maxSessions: Number.NaN }), RangeError)
  assert.throws(() => new SessionCursorStore(miniCatalog, { ttlMs: Number.POSITIVE_INFINITY }), RangeError)
  assert.throws(() => new SessionCursorStore(miniCatalog, { maxJobWaitPolls: 0 }), RangeError)

  // P2-5: Intermediate non-tool step (idx=0 < totalSteps-1) does NOT prematurely mark session completed
  const store = new SessionCursorStore(miniCatalog)
  const t0 = store.resolveTurn(
    { 'x-session-id': 'sess-p25' },
    { ...baseReq, messages: [{ role: 'user', content: '[TRACE|test:multi-text:1|r1] go' }] },
  )
  assert.equal(t0.kind, 'turn')
  if (t0.kind === 'turn') {
    assert.equal(t0.stepIndex, 0)
    assert.equal(t0.content, 'Intermediate clarification question?')
    assert.equal(t0.toolCalls.length, 0)
  }
  const t1 = store.resolveTurn(
    { 'x-session-id': 'sess-p25' },
    {
      ...baseReq,
      messages: [
        { role: 'user', content: '[TRACE|test:multi-text:1|r1] go' },
        { role: 'assistant', content: 'Intermediate clarification question?' },
        { role: 'user', content: 'Yes, proceed.' },
      ],
    },
  )
  assert.equal(t1.kind, 'turn')
  if (t1.kind === 'turn') {
    assert.equal(t1.stepIndex, 1, 'P2-5: Must continue to recorded step 1 instead of prematurely chaining')
    assert.equal(t1.toolCalls[0]?.name, 'bash')
  }
  assert.equal(store.getStats().sessionChainsTotal, 0)
})

import {
  detectPendingBackgroundJob,
  isSystemInjectedUserMessage,
  traceHasCompatibleTools,
} from '../src/session-store.js'

test('C5 Regression Round-2 (R2-P1-1, R2-P1-2, R2-P1-3): DSH [status: state, detail], parens/truncated job notices, and O(toolNames) unmatched-toolset perf', () => {
  // R2-P1-1: Real DSH `[status: running, user steered]`, `[status: completed, exit code: 0]`, `[status: killed, signal: SIGTERM]`
  const steered = detectPendingBackgroundJob(
    [{ role: 'tool', content: '(no new output)\n[status: running, user steered]' }],
    'job_42',
  )
  assert.equal(steered.jobId, 'job_42', 'Must continue polling when status has `, detail` suffix')
  assert.equal(steered.sawTerminalStatus, false)

  const completedWithDetail = detectPendingBackgroundJob(
    [
      {
        role: 'tool',
        content: 'started background job bogus_echo\n[status: completed, exit code: 0]',
      },
    ],
    'job_42',
  )
  assert.equal(completedWithDetail.jobId, null, 'Must recognize `[status: completed, exit code: 0]` as terminal')
  assert.equal(completedWithDetail.sawTerminalStatus, true)

  const killedWithSignal = detectPendingBackgroundJob(
    [{ role: 'tool', content: 'terminated\n[status: killed, signal: SIGTERM]' }],
    'job_42',
  )
  assert.equal(killedWithSignal.jobId, null, 'Must recognize `[status: killed, signal: SIGTERM]` as terminal')
  assert.equal(killedWithSignal.sawTerminalStatus, true)

  // R2-P1-2: Real DSH idle background-job settlement notices with parens in command or truncation
  const realNotices = [
    'background job job_1 (bash: python3 -c "print(1)") finished [status: completed, exit code: 0]\noutput',
    'background job job_2 (bash: echo $(pwd)) finished [status: completed, exit code: 0]',
    'background job job_3\n[notice truncated]\nDone; job_output.',
    'background job job_4\nDone; job_output.',
    'background job ended; use job_list for id.',
  ]
  for (const notice of realNotices) {
    assert.equal(
      isSystemInjectedUserMessage(notice),
      true,
      `R2-P1-2: Expected system-injected notice to be recognized: ${JSON.stringify(notice)}`,
    )
  }
  assert.equal(
    isSystemInjectedUserMessage('background job failed yesterday, please investigate.'),
    false,
    'Ordinary human message mentioning background job must NOT be treated as system-injected',
  )

  // R2-P1-3: traceHasCompatibleTools must NOT call JSON.parse when declaredTools cannot match trace.toolNames
  const hugeMalformedArg = '{"data":"' + 'X'.repeat(50_000) + '"}'
  const heavyTrace: NativeTrace = {
    schemaVersion: 2,
    id: 'test:perf:1',
    taskId: 'perf:1',
    datasetId: 'builtin-starter',
    category: 'coding-terminal',
    depthTier: 'long',
    license: 'MIT',
    title: 'Heavy trace',
    sourceUrl: 'https://example.com',
    initialPrompt: 'go',
    toolNames: ['bash', 'read', 'write'],
    steps: Array.from({ length: 60 }, () => ({
      reasoning: '',
      content: '',
      finishReason: 'tool_calls' as const,
      toolCalls: [{ name: 'bash', arguments: hugeMalformedArg }],
    })),
  }
  const impossibleTools: CanonicalToolDefinition[] = [{ name: 'totally_unrelated_custom_tool' }]
  const t0 = performance.now()
  for (let i = 0; i < 1200; i++) {
    assert.equal(traceHasCompatibleTools(heavyTrace, impossibleTools), false)
  }
  const elapsedMs = performance.now() - t0
  assert.ok(
    elapsedMs < 50,
    `R2-P1-3: 1,200 unmatched-toolset trace checks took ${elapsedMs.toFixed(1)}ms (expected < 50ms without JSON.parse)`,
  )

  // Narrow str_replace_editor check still accurate when only `read` is declared
  const strReplaceOnlyTrace: NativeTrace = {
    ...heavyTrace,
    id: 'test:sre:1',
    toolNames: ['str_replace_editor'],
    steps: [
      {
        reasoning: '',
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { name: 'str_replace_editor', arguments: JSON.stringify({ command: 'str_replace', path: 'a.py', old_str: 'a', new_str: 'b' }) },
        ],
      },
    ],
  }
  assert.equal(traceHasCompatibleTools(strReplaceOnlyTrace, [{ name: 'read' }]), false)
  assert.equal(traceHasCompatibleTools(strReplaceOnlyTrace, [{ name: 'edit' }]), true)
})

test('splitIntoChunks preserves 4-byte emoji surrogate pairs and sanitizes lone surrogates', async () => {
  const { splitIntoChunks } = await import('../src/protocols/pacer.js')
  const isWellFormed = (s: string): boolean =>
    (s as unknown as { isWellFormed: () => boolean }).isWellFormed()
  // Place a 4-byte emoji (UTF-16 surrogate pair) directly across a 16-code-unit boundary (index 15 & 16)
  const text = '0123456789abcde🚀trailing😀end'
  const chunks = splitIntoChunks(text, 16)
  assert.equal(chunks.join(''), text, 'Joined chunks must equal original valid UTF-16 string')
  for (const ch of chunks) {
    assert.equal(isWellFormed(ch), true, `Chunk must be well-formed UTF-16 (no split surrogate): ${JSON.stringify(ch)}`)
  }
  // Edge case: chunkChars=1 with consecutive emojis must not split or infinite-loop
  const tiny = splitIntoChunks('🚀😀🔥', 1)
  assert.deepEqual(tiny, ['🚀', '😀', '🔥'])
  // Pre-existing lone surrogates in dirty datasets must be normalized to U+FFFD
  const dirty = 'ok\uD83Dbad\uDE00end'
  const cleanChunks = splitIntoChunks(dirty, 4)
  for (const ch of cleanChunks) {
    assert.equal(isWellFormed(ch), true)
  }
  assert.equal(cleanChunks.join(''), 'ok\uFFFDbad\uFFFDend')
  // Non-finite / non-positive chunkChars fallback safely without empty output or infinite loop
  assert.equal(splitIntoChunks('abc😀def', Number.NaN).join(''), 'abc😀def')
  assert.equal(splitIntoChunks('abc😀def', 0).join(''), 'abc😀def')
})

test('estimateTraceDuration, /v1/traces/stats, and duration-filtered /v1/traces/sample compute exact baseline timings', async () => {
  const { estimateTraceDuration, TraceCatalog } = await import('../src/traces/catalog.js')
  const { startMockLlmServer } = await import('../src/server.js')

  const syntheticTrace: NativeTrace = {
    schemaVersion: 2,
    id: 'test:dur:1',
    taskId: 'dur-1',
    datasetId: 'builtin-starter',
    category: 'coding-terminal',
    depthTier: 'short',
    license: 'MIT',
    title: 'Duration test',
    sourceUrl: 'https://example.test',
    initialPrompt: 'run bash',
    toolNames: ['bash', 'read'],
    steps: [
      {
        reasoning: 'a'.repeat(400), // 100 tok
        content: 'b'.repeat(400), // 100 tok
        toolCalls: [
          { name: 'bash', arguments: 'c'.repeat(396) }, // 400 chars -> 100 tok (+0.5s tool)
        ],
        finishReason: 'tool_calls',
      },
      {
        reasoning: '',
        content: 'd'.repeat(800), // 200 tok
        toolCalls: [],
        finishReason: 'stop',
      },
    ],
  }
  // Total chars = 2000 -> 500 tokens. At 200 tok/s + 320ms TTFT × 2 steps:
  // pureLlmSec = 0.64 + 500/200 = 3.14 -> 3.1s
  // idealIdleSec = 3.14 + 2*0.15 + 0.5 = 3.94 -> 3.9s
  const est200 = estimateTraceDuration(syntheticTrace, { tokPerSec: 200, ttftMs: 320 })
  assert.equal(est200.stepCount, 2)
  assert.equal(est200.toolCallCount, 1)
  assert.equal(est200.estimatedOutputTokens, 500)
  assert.equal(est200.estimatedPureLlmSec, 3.1)
  assert.equal(est200.estimatedIdleSec, 3.9)

  // Unpaced mode (tokPerSec=0) must not divide by zero
  const estUnpaced = estimateTraceDuration(syntheticTrace, { tokPerSec: 0, ttftMs: 500 })
  assert.equal(estUnpaced.estimatedPureLlmSec, 1.0)
  assert.equal(estUnpaced.estimatedIdleSec, 1.8)

  // Catalog summary + live HTTP server endpoints
  const catalog = new TraceCatalog({ profile: 'starter' })
  const summary = catalog.getDurationSummary({ tokPerSec: 200, ttftMs: 320 })
  assert.equal(summary.totalTraces, catalog.traces.length)
  assert.ok(summary.idealIdleSec.max >= summary.idealIdleSec.p50)
  assert.ok(summary.withinThresholds.length >= 5)

  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 320,
    tokPerSec: 200,
    selection: { profile: 'starter' },
  })
  try {
    const statsRes = await fetch(`http://${srv.host}:${srv.port}/v1/traces/stats`)
    assert.equal(statsRes.status, 200)
    const statsJson = (await statsRes.json()) as { totalTraces: number; idealIdleSec: { p50: number; max: number } }
    assert.equal(statsJson.totalTraces, catalog.traces.length)
    assert.ok(statsJson.idealIdleSec.p50 > 0)

    // Sample with per-turn & aggregate timing fields + maxEstimatedIdleSec filter
    const sampleRes = await fetch(`http://${srv.host}:${srv.port}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 5, seed: 42, multiTurnRatio: 0.5, maxEstimatedIdleSec: 300 }),
    })
    assert.equal(sampleRes.status, 200)
    const sampleJson = (await sampleRes.json()) as {
      timing: { tokPerSec: number; ttftMs: number }
      items: Array<{
        estimatedPureLlmSec: number
        estimatedIdleSec: number
        maxTurnEstimatedIdleSec: number
        totalStepCount: number
        turns: Array<{ estimatedPureLlmSec: number; estimatedIdleSec: number; toolCallCount: number }>
      }>
    }
    assert.equal(sampleJson.timing.tokPerSec, 200)
    assert.equal(sampleJson.items.length, 5)
    for (const plan of sampleJson.items) {
      assert.ok(plan.estimatedIdleSec >= plan.estimatedPureLlmSec)
      assert.ok(plan.maxTurnEstimatedIdleSec <= 300)
      for (const turn of plan.turns) {
        assert.ok(turn.estimatedIdleSec > 0 && turn.estimatedIdleSec <= 300)
        assert.ok(turn.estimatedIdleSec >= turn.estimatedPureLlmSec)
      }
    }

    // Invalid range (min > max) returns 400
    const badRes = await fetch(`http://${srv.host}:${srv.port}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, minEstimatedIdleSec: 500, maxEstimatedIdleSec: 100 }),
    })
    assert.equal(badRes.status, 400)
  } finally {
    await srv.close()
  }
})

test('INV-S6: toolErrorPolicy aware retries once on sandbox infra errors, aborts honestly with marker, and ignores normal exit 1', async () => {
  const {
    detectToolInfraError,
    MOCK_LLM_TOOL_INFRA_FAILURE_MARKER,
    SessionCursorStore,
    validateToolErrorPolicy,
  } = await import('../src/session-store.js')
  const { TraceCatalog } = await import('../src/traces/catalog.js')
  const { startMockLlmServer } = await import('../src/server.js')

  // 1. Unit tests for `detectToolInfraError`
  assert.ok(
    detectToolInfraError([
      { role: 'assistant', content: '' },
      { role: 'tool', content: '[stderr]\ndsh-sandbox-proxy: all 1 sandbox candidates unavailable (HTTP 429)\n[exit code: 126]' },
      { role: 'user', content: '<system-reminder>Time check</system-reminder>' },
    ])?.includes('dsh-sandbox-proxy: all 1 sandbox candidates unavailable'),
  )
  assert.ok(
    detectToolInfraError([
      { role: 'tool', content: 'dsh-sandbox: Sandbox execution queue full (48/48)\n[exit code: 126]' },
    ])?.includes('Sandbox execution queue full'),
  )
  assert.ok(
    detectToolInfraError([
      { role: 'tool', content: 'dsh-sandbox: sandbox killed: exceeded per-command memory limit (1024 MB)\n[exit code: 137]' },
    ])?.includes('exceeded per-command memory limit'),
  )
  assert.ok(
    detectToolInfraError([
      { role: 'tool', content: 'sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; Runner failure: bwrap: execvp failed' },
    ])?.includes('no sandbox backend is usable'),
  )
  // Normal command failures & policy denials MUST NOT trigger infra abort
  assert.equal(
    detectToolInfraError([
      { role: 'tool', content: 'FAILED tests/test_calc.py::test_div - AssertionError\n[exit code: 1]' },
    ]),
    null,
  )
  assert.equal(
    detectToolInfraError([
      { role: 'tool', content: 'dsh-sandbox-proxy: refusing execution outside user workspace (/etc)\n[exit code: 126]' },
    ]),
    null,
  )
  // Prior infra error before a newer assistant+clean tool turn must NOT re-trigger
  assert.equal(
    detectToolInfraError([
      { role: 'tool', content: 'Sandbox execution queue full (48/48)' },
      { role: 'assistant', content: 'retrying' },
      { role: 'tool', content: 'all 5 tests passed' },
    ]),
    null,
  )
  // Invalid policy fails loud
  assert.throws(() => validateToolErrorPolicy('invalid-policy'), /Invalid toolErrorPolicy/)

  // 2. SessionCursorStore state machine tests
  const catalog = new TraceCatalog({ profile: 'starter' })
  const multiStepTrace = catalog.traces.find(
    (t) => t.steps.length >= 2 && t.steps[0]!.toolCalls.length > 0,
  )
  assert.ok(multiStepTrace, 'Starter catalog must include a multi-step tool trace')
  const declaredTools: CanonicalToolDefinition[] = [
    { name: 'bash', properties: { command: { type: 'string' } } },
    { name: 'read', properties: { path: { type: 'string' } } },
    { name: 'write', properties: { path: { type: 'string' }, content: { type: 'string' } } },
    { name: 'edit', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } },
    { name: 'grep', properties: { pattern: { type: 'string' } } },
    { name: 'glob', properties: { pattern: { type: 'string' } } },
  ]
  const mkReq = (messages: CanonicalRequest['messages']): CanonicalRequest => ({
    protocol: 'openai-chat',
    model: 'mock-llm-v1',
    stream: false,
    messages,
    tools: declaredTools,
    rawBody: {},
  })

  // 2a. Aware mode: transient infra error -> retries step 0 with fresh callId -> recovers and advances to step 1
  const storeAware = new SessionCursorStore(catalog, { toolErrorPolicy: 'aware', maxToolInfraRetries: 1 })
  const t0 = storeAware.resolveTurn(
    { 'x-session-id': 'sess-recover' },
    mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|rec1] start` }]),
  )
  assert.equal(t0.kind, 'turn')
  if (t0.kind !== 'turn') throw new Error('expected turn')
  assert.equal(t0.stepIndex, 0)
  assert.ok(t0.toolCalls.length > 0)

  const tRetry = storeAware.resolveTurn(
    { 'x-session-id': 'sess-recover' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|rec1] start` },
      { role: 'assistant', content: '', toolCalls: t0.toolCalls },
      { role: 'tool', content: 'dsh-sandbox-proxy: all 1 sandbox candidates unavailable (HTTP 429)\n[exit code: 126]' },
    ]),
  )
  assert.equal(tRetry.kind, 'turn')
  if (tRetry.kind !== 'turn') throw new Error('expected turn')
  assert.equal(tRetry.stepIndex, 0)
  assert.equal(tRetry.isToolInfraRetry, true)
  assert.equal(tRetry.toolCalls.length, t0.toolCalls.length)
  assert.notEqual(tRetry.toolCalls[0]!.id, t0.toolCalls[0]!.id, 'Retry must emit a fresh unique tool call ID')

  const tNext = storeAware.resolveTurn(
    { 'x-session-id': 'sess-recover' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|rec1] start` },
      { role: 'assistant', content: '', toolCalls: tRetry.toolCalls },
      { role: 'tool', content: 'OK output' },
    ]),
  )
  assert.equal(tNext.kind, 'turn')
  if (tNext.kind !== 'turn') throw new Error('expected turn')
  assert.equal(tNext.stepIndex, 1)
  assert.equal(tNext.isToolInfraAbort, undefined)
  assert.equal(storeAware.getStats().toolInfraRetriesEmitted, 1)
  assert.equal(storeAware.getStats().toolInfraAbortsEmitted, 0)

  // 2b. Aware mode: persistent infra error -> retries once -> aborts honestly with [MOCK_LLM_TOOL_INFRA_FAILURE]
  const a0 = storeAware.resolveTurn(
    { 'x-session-id': 'sess-abort' },
    mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|ab1] start` }]),
  )
  assert.equal(a0.kind, 'turn')
  const aRetry = storeAware.resolveTurn(
    { 'x-session-id': 'sess-abort' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|ab1] start` },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'dsh-sandbox: Sandbox execution queue full (48/48)\n[exit code: 126]' },
    ]),
  )
  assert.equal(aRetry.kind, 'turn')
  if (aRetry.kind === 'turn') assert.equal(aRetry.isToolInfraRetry, true)

  const aAbort = storeAware.resolveTurn(
    { 'x-session-id': 'sess-abort' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|ab1] start` },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'dsh-sandbox: Sandbox execution queued timeout after 60000ms\n[exit code: 126]' },
    ]),
  )
  assert.equal(aAbort.kind, 'turn')
  if (aAbort.kind !== 'turn') throw new Error('expected turn')
  assert.equal(aAbort.isToolInfraAbort, true)
  assert.equal(aAbort.toolCalls.length, 0)
  assert.ok(aAbort.content.includes(MOCK_LLM_TOOL_INFRA_FAILURE_MARKER))
  assert.equal(storeAware.getStats().toolInfraAbortsEmitted, 1)

  // 2c. Aware mode: normal exit 1 (TDD red pytest) advances cleanly without retry or abort
  const n0 = storeAware.resolveTurn(
    { 'x-session-id': 'sess-tdd' },
    mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|tdd1] start` }]),
  )
  assert.equal(n0.kind, 'turn')
  const n1 = storeAware.resolveTurn(
    { 'x-session-id': 'sess-tdd' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|tdd1] start` },
      { role: 'assistant', content: '' },
      { role: 'tool', content: '1 failed in 0.12s\n[exit code: 1]' },
    ]),
  )
  assert.equal(n1.kind, 'turn')
  if (n1.kind !== 'turn') throw new Error('expected turn')
  assert.equal(n1.stepIndex, 1)
  assert.equal(n1.isToolInfraRetry, undefined)
  assert.equal(n1.isToolInfraAbort, undefined)

  // 2d. Blind mode: legacy behavior unconditionally advances cursor
  const storeBlind = new SessionCursorStore(catalog, { toolErrorPolicy: 'blind' })
  storeBlind.resolveTurn(
    { 'x-session-id': 'sess-blind' },
    mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|bl1] start` }]),
  )
  const b1 = storeBlind.resolveTurn(
    { 'x-session-id': 'sess-blind' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|bl1] start` },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'dsh-sandbox: Sandbox execution queue full (48/48)\n[exit code: 126]' },
    ]),
  )
  assert.equal(b1.kind, 'turn')
  if (b1.kind !== 'turn') throw new Error('expected turn')
  assert.equal(b1.stepIndex, 1)
  assert.equal(storeBlind.getStats().toolInfraRetriesEmitted, 0)
  assert.equal(storeBlind.getStats().toolInfraAbortsEmitted, 0)

  // 3. Live HTTP /health & /metrics expose tool-error telemetry
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 0,
    selection: { profile: 'starter' },
    sessions: { toolErrorPolicy: 'aware', maxToolInfraRetries: 0 },
  })
  try {
    const base = `http://${srv.host}:${srv.port}`
    const h0 = (await (await fetch(`${base}/health`)).json()) as {
      toolErrorPolicy: string
      maxToolInfraRetries: number
      toolInfraAbortsEmitted: number
    }
    assert.equal(h0.toolErrorPolicy, 'aware')
    assert.equal(h0.maxToolInfraRetries, 0)
    assert.equal(h0.toolInfraAbortsEmitted, 0)

    const chatHeaders = { 'content-type': 'application/json', 'x-session-id': 'http-abort-1' }
    const toolsPayload = declaredTools.map((t) => ({
      type: 'function',
      function: { name: t.name, parameters: { type: 'object', properties: t.properties ?? {} } },
    }))
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: chatHeaders,
      body: JSON.stringify({
        model: 'mock-llm-v1',
        stream: false,
        tools: toolsPayload,
        messages: [{ role: 'user', content: `[TRACE|${multiStepTrace.id}|ha1] go` }],
      }),
    })
    assert.equal(r1.status, 200)
    const r2 = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: chatHeaders,
      body: JSON.stringify({
        model: 'mock-llm-v1',
        stream: false,
        tools: toolsPayload,
        messages: [
          { role: 'user', content: `[TRACE|${multiStepTrace.id}|ha1] go` },
          { role: 'assistant', content: '' },
          { role: 'tool', tool_call_id: 'c1', content: 'dsh-sandbox-proxy: all 1 sandbox candidates unavailable (HTTP 429)' },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const j2 = (await r2.json()) as { choices: Array<{ message: { content: string } }> }
    assert.ok(j2.choices[0]!.message.content.includes(MOCK_LLM_TOOL_INFRA_FAILURE_MARKER))

    const metricsTxt = await (await fetch(`${base}/metrics`)).text()
    assert.ok(metricsTxt.includes('mock_llm_tool_infra_aborts_total 1'))
  } finally {
    await srv.close()
  }

  // 4. Round-1 Regressions (P1-5 + P2-5):
  // 4a. P2-5: `sandbox terminated by SIGKILL (OOM/CPU limit)` is detected as infra error
  assert.ok(
    detectToolInfraError([
      { role: 'tool', content: 'dsh-sandbox: sandbox terminated by SIGKILL (OOM/CPU limit)\n[exit code: 137]' },
    ])?.includes('sandbox terminated by SIGKILL'),
  )

  // 4b. P1-5: Aborted trace NEVER resurrects on subsequent non-fresh-user turn (e.g. <system-reminder>)
  const storeResurrect = new SessionCursorStore(catalog, { toolErrorPolicy: 'aware', maxToolInfraRetries: 0 })
  storeResurrect.resolveTurn(
    { 'x-session-id': 'sess-no-resurrect' },
    mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|nr1] start` }]),
  )
  const abTurn = storeResurrect.resolveTurn(
    { 'x-session-id': 'sess-no-resurrect' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|nr1] start` },
      { role: 'assistant', content: '' },
      { role: 'tool', content: 'dsh-sandbox-proxy: all 1 sandbox candidates unavailable (HTTP 429)' },
    ]),
  )
  assert.equal(abTurn.kind, 'turn')
  if (abTurn.kind !== 'turn') throw new Error('expected turn')
  assert.equal(abTurn.isToolInfraAbort, true)

  // Delayed <system-reminder> arrives (isFreshUserFollowUp === false) -> MUST NOT resume steps 1..N!
  const afterAbort = storeResurrect.resolveTurn(
    { 'x-session-id': 'sess-no-resurrect' },
    mkReq([
      { role: 'user', content: `[TRACE|${multiStepTrace.id}|nr1] start` },
      { role: 'assistant', content: abTurn.content },
      { role: 'user', content: '<system-reminder>Background job j1 finished</system-reminder>' },
    ]),
  )
  assert.equal(afterAbort.kind, 'turn')
  if (afterAbort.kind !== 'turn') throw new Error('expected turn')
  assert.equal(afterAbort.toolCalls.length, 0, 'Aborted trace must never resurrect tool calls on non-fresh user message')

  // 4c. P2-5: Parallel tool step with BOTH a background job AND a 429 failure catches the 429 instead of masking it
  const storeParallel = new SessionCursorStore(catalog, { toolErrorPolicy: 'aware', maxToolInfraRetries: 0 })
  const declaredWithJob: CanonicalToolDefinition[] = [
    ...declaredTools,
    { name: 'job_output', properties: { job_id: { type: 'string' }, wait: { type: 'boolean' } } },
  ]
  storeParallel.resolveTurn(
    { 'x-session-id': 'sess-par' },
    { ...mkReq([{ role: 'user', content: `[TRACE|${multiStepTrace.id}|par1] start` }]), tools: declaredWithJob },
  )
  const parRes = storeParallel.resolveTurn(
    { 'x-session-id': 'sess-par' },
    {
      ...mkReq([
        { role: 'user', content: `[TRACE|${multiStepTrace.id}|par1] start` },
        { role: 'assistant', content: '' },
        { role: 'tool', content: '[still running after 30s; moved to background job job_99]' },
        { role: 'tool', content: 'dsh-sandbox-proxy: all 1 sandbox candidates unavailable (HTTP 429)' },
      ]),
      tools: declaredWithJob,
    },
  )
  assert.equal(parRes.kind, 'turn')
  if (parRes.kind !== 'turn') throw new Error('expected turn')
  assert.equal(parRes.isToolInfraAbort, true)
  assert.equal(parRes.isJobWaitPoll, false)
})




