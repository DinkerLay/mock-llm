import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startMockLlmServer } from '../src/index.js'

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
