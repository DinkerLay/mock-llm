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
  ALL_PROTOCOLS,
  ResponseHistoryStore,
  startMockLlmServer,
  type SampledTracePlan,
} from '../src/index.js'

/** Real local sandbox executor matching canonical tool names (case-insensitive for Claude Code / Gemini / Codex). */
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
    const relRaw = String(args.file_path ?? args.path ?? '')
    assert.ok(relRaw.length > 0, 'write requires file_path or path')
    const rel = relRaw.replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, String(args.content ?? ''), 'utf8')
    return `Wrote ${rel} (${Buffer.byteLength(String(args.content ?? ''), 'utf8')} bytes)`
  }
  if (name === 'read') {
    const relRaw = String(args.file_path ?? args.path ?? '')
    assert.ok(relRaw.length > 0, 'read requires file_path or path')
    const rel = relRaw.replace(/^\/+/, '')
    return fs.readFileSync(path.join(workDir, rel), 'utf8')
  }
  if (name === 'edit') {
    const relRaw = String(args.file_path ?? args.path ?? '')
    assert.ok(relRaw.length > 0, 'edit requires file_path or path')
    const rel = relRaw.replace(/^\/+/, '')
    const full = path.join(workDir, rel)
    const oldStr = String(args.old_string ?? args.oldString ?? '')
    const newStr = String(args.new_string ?? args.newString ?? '')
    const current = fs.readFileSync(full, 'utf8')
    assert.ok(current.includes(oldStr), `edit old_string not found in ${rel}`)
    fs.writeFileSync(full, current.replace(oldStr, newStr), 'utf8')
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

/** Parse named SSE frames (`event: <name>\ndata: <json>\n\n`). */
function parseNamedSseFrames(raw: string): Array<{ event: string | null; data: unknown }> {
  const frames: Array<{ event: string | null; data: unknown }> = []
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim()
    if (!trimmed) continue
    let eventName: string | null = null
    const dataLines: string[] = []
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length === 0) continue
    const dataStr = dataLines.join('\n')
    frames.push({
      event: eventName,
      data: dataStr === '[DONE]' ? '[DONE]' : (JSON.parse(dataStr) as unknown),
    })
  }
  return frames
}

async function consumeAnthropicSse(res: Response) {
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  const raw = await res.text()
  const frames = parseNamedSseFrames(raw)
  const eventTypes = frames.map((f) => f.event)
  assert.equal(eventTypes[0], 'message_start')
  assert.equal(eventTypes[eventTypes.length - 1], 'message_stop')

  let messageId = ''
  let thinking = ''
  let signature = ''
  let text = ''
  let stopReason: string | null = null
  let inputTokens = 0
  let outputTokens = 0
  const toolBlocks = new Map<number, { id: string; name: string; partialJson: string }>()

  for (const f of frames) {
    const d = f.data as Record<string, unknown>
    assert.equal(d.type, f.event, `SSE event name ${f.event} must match data.type ${String(d.type)}`)
    if (f.event === 'message_start') {
      const msg = d.message as { id: string; usage: { input_tokens: number } }
      messageId = msg.id
      inputTokens = msg.usage.input_tokens
    } else if (f.event === 'content_block_start') {
      const idx = Number(d.index)
      const blk = d.content_block as { type: string; id?: string; name?: string }
      if (blk.type === 'tool_use') {
        toolBlocks.set(idx, { id: blk.id ?? '', name: blk.name ?? '', partialJson: '' })
      }
    } else if (f.event === 'content_block_delta') {
      const idx = Number(d.index)
      const delta = d.delta as {
        type: string
        thinking?: string
        signature?: string
        text?: string
        partial_json?: string
      }
      if (delta.type === 'thinking_delta' && delta.thinking) thinking += delta.thinking
      if (delta.type === 'signature_delta' && delta.signature) signature += delta.signature
      if (delta.type === 'text_delta' && delta.text) text += delta.text
      if (delta.type === 'input_json_delta' && delta.partial_json) {
        const cur = toolBlocks.get(idx)
        assert.ok(cur, `input_json_delta for unknown block ${idx}`)
        cur.partialJson += delta.partial_json
      }
    } else if (f.event === 'message_delta') {
      const delta = d.delta as { stop_reason?: string }
      const usage = d.usage as { output_tokens?: number }
      stopReason = delta.stop_reason ?? null
      outputTokens = usage.output_tokens ?? 0
    }
  }

  const toolCalls = [...toolBlocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tb]) => ({
      id: tb.id,
      name: tb.name,
      input: JSON.parse(tb.partialJson) as Record<string, unknown>,
    }))

  return { messageId, thinking, signature, text, toolCalls, stopReason, inputTokens, outputTokens, frames }
}

async function consumeResponsesSse(res: Response) {
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  const raw = await res.text()
  const frames = parseNamedSseFrames(raw)
  assert.ok(frames.length >= 3)
  assert.equal(frames[0]!.event, 'response.created')
  assert.equal(frames[1]!.event, 'response.in_progress')
  assert.equal(frames[frames.length - 1]!.event, 'response.completed')

  // Verify strict monotonically increasing sequence_number (0, 1, 2, ...)
  for (let i = 0; i < frames.length; i++) {
    const d = frames[i]!.data as { type: string; sequence_number: number }
    assert.equal(d.type, frames[i]!.event)
    assert.equal(d.sequence_number, i, `expected sequence_number=${i}, got ${d.sequence_number}`)
  }

  let reasoning = ''
  let text = ''
  const fnByOutputIdx = new Map<number, { callId: string; name: string; args: string }>()
  let completedResponse: Record<string, unknown> | null = null

  for (const f of frames) {
    const d = f.data as Record<string, unknown>
    if (f.event === 'response.reasoning_summary_text.delta') {
      reasoning += String(d.delta ?? '')
    } else if (f.event === 'response.output_text.delta') {
      text += String(d.delta ?? '')
    } else if (f.event === 'response.output_item.added') {
      const item = d.item as { type: string; call_id?: string; name?: string }
      if (item.type === 'function_call') {
        fnByOutputIdx.set(Number(d.output_index), {
          callId: item.call_id ?? '',
          name: item.name ?? '',
          args: '',
        })
      }
    } else if (f.event === 'response.function_call_arguments.delta') {
      const entry = fnByOutputIdx.get(Number(d.output_index))
      assert.ok(entry)
      entry.args += String(d.delta ?? '')
    } else if (f.event === 'response.completed') {
      completedResponse = d.response as Record<string, unknown>
    }
  }

  assert.ok(completedResponse)
  const toolCalls = [...fnByOutputIdx.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => ({ id: v.callId, name: v.name, arguments: v.args }))

  return {
    responseId: String(completedResponse.id),
    reasoning,
    text,
    toolCalls,
    completedResponse,
    frames,
  }
}

async function consumeGeminiSse(res: Response) {
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  const raw = await res.text()
  const frames = parseNamedSseFrames(raw)
  assert.ok(frames.length >= 2)
  let thinking = ''
  let text = ''
  const functionCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = []
  let finishReason: string | null = null
  let usageMetadata: Record<string, number> | null = null

  for (const f of frames) {
    assert.equal(f.event, null, 'Gemini SSE uses unnamed data frames')
    const chunk = f.data as {
      candidates?: Array<{
        content?: { role?: string; parts?: Array<Record<string, unknown>> }
        finishReason?: string
      }>
      usageMetadata?: Record<string, number>
    }
    const cand = chunk.candidates?.[0]
    for (const part of cand?.content?.parts ?? []) {
      if (typeof part.text === 'string') {
        if (part.thought === true) thinking += part.text
        else text += part.text
      }
      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as { id?: string; name: string; args: Record<string, unknown> }
        functionCalls.push(fc)
      }
    }
    if (cand?.finishReason) finishReason = cand.finishReason
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata
  }

  return { thinking, text, functionCalls, finishReason, usageMetadata, frameCount: frames.length }
}

test('1. Anthropic Messages API: Full Multi-Turn Sandbox Round-Trip + Capitalized Tool Adaptation + count_tokens + C5 Falsification', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'claude-mock-v1',
    ttftMs: 5,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-anthropic-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // Verify /v1/models compatibility for both OpenAI & Anthropic SDKs
    const modelsRes = await fetch(`${base}/v1/models`)
    const modelsJson = (await modelsRes.json()) as {
      object: string
      has_more: boolean
      first_id: string
      data: Array<{ id: string; type: string; display_name: string }>
    }
    assert.equal(modelsJson.object, 'list')
    assert.equal(modelsJson.has_more, false)
    assert.equal(modelsJson.first_id, 'claude-mock-v1')
    assert.equal(modelsJson.data[0]?.type, 'model')

    // Sample a 2-turn chained coding-terminal session
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 42, categories: ['coding-terminal'], chainTurns: 2 }),
    })
    const sampled = (await sampleRes.json()) as { items: SampledTracePlan[] }
    const plan = sampled.items[0]!
    assert.ok(plan.turns.length >= 2)

    // Claude Code style capitalized tool declarations
    const claudeTools = [
      { name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'Write', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } } } },
      { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
      { name: 'Edit', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } },
      { name: 'Grep', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } },
      { name: 'Glob', input_schema: { type: 'object', properties: { pattern: { type: 'string' } } } },
    ]

    // Verify POST /v1/messages/count_tokens
    const countRes = await fetch(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-v1',
        system: 'You are Claude Code.',
        messages: [{ role: 'user', content: plan.turns[0]!.prompt }],
        tools: claudeTools,
      }),
    })
    assert.equal(countRes.status, 200)
    const countJson = (await countRes.json()) as { input_tokens: number }
    assert.ok(countJson.input_tokens >= 32)

    // Run ALL chained turns over streaming Anthropic Messages API
    const history: Array<{ role: 'user' | 'assistant'; content: unknown }> = []
    let sawCapitalizedTool = false

    for (const turn of plan.turns) {
      history.push({ role: 'user', content: [{ type: 'text', text: turn.prompt }] })
      let turnDone = false
      for (let guard = 0; guard < 20; guard++) {
        const res = await fetch(`${base}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            'x-session-id': plan.sessionId,
          },
          body: JSON.stringify({
            model: 'claude-mock-v1',
            max_tokens: 4096,
            system: [{ type: 'text', text: 'You are Claude Code.' }],
            tools: claudeTools,
            messages: history,
            stream: true,
          }),
        })
        const parsed = await consumeAnthropicSse(res)
        assert.ok(parsed.messageId.startsWith('msg_mock_'))
        assert.ok(parsed.thinking.length > 0, 'Anthropic SSE must stream thinking_delta')
        assert.ok(parsed.signature.startsWith('mock_sig_'), 'Anthropic SSE must emit signature_delta')
        assert.ok(parsed.inputTokens > 0 && parsed.outputTokens > 0)

        const assistantBlocks: unknown[] = [
          { type: 'thinking', thinking: parsed.thinking, signature: parsed.signature },
        ]
        if (parsed.text) assistantBlocks.push({ type: 'text', text: parsed.text })
        for (const tc of parsed.toolCalls) {
          assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
        }
        history.push({ role: 'assistant', content: assistantBlocks })

        if (parsed.toolCalls.length === 0) {
          assert.equal(parsed.stopReason, 'end_turn')
          assert.ok(parsed.text.trim().length > 0, `Anthropic final text must be non-empty`)
          turnDone = true
          break
        }

        assert.equal(parsed.stopReason, 'tool_use')
        const toolResults: unknown[] = []
        for (const tc of parsed.toolCalls) {
          if (tc.name === 'Bash' || tc.name === 'Write' || tc.name === 'Read' || tc.name === 'Edit') {
            sawCapitalizedTool = true
          }
          const output = executeToolLocally(workDir, tc.name, tc.input)
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tc.id,
            content: [{ type: 'text', text: output }],
          })
        }
        history.push({ role: 'user', content: toolResults })
      }
      assert.equal(turnDone, true)
    }
    assert.equal(sawCapitalizedTool, true, 'Must preserve caller capitalized Claude Code tool names')

    // Non-streaming Anthropic JSON verification
    const nonStreamRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-mock-v1',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Quick hello non-stream' }],
        stream: false,
      }),
    })
    assert.equal(nonStreamRes.status, 200)
    const nonStreamJson = (await nonStreamRes.json()) as {
      type: string
      role: string
      stop_reason: string
      content: Array<{ type: string; text?: string; thinking?: string; signature?: string }>
      usage: { input_tokens: number; output_tokens: number }
    }
    assert.equal(nonStreamJson.type, 'message')
    assert.equal(nonStreamJson.role, 'assistant')
    assert.equal(nonStreamJson.stop_reason, 'end_turn')
    assert.ok(nonStreamJson.content.some((b) => b.type === 'thinking' && b.signature))
    assert.ok(nonStreamJson.content.some((b) => b.type === 'text' && (b.text?.trim().length ?? 0) > 20))
  } finally {
    await srv.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

test('2. OpenAI Responses API: Stateless & Stateful previous_response_id Multi-Turn Sandbox Round-Trip + Sequence Numbers + Bounded LRU', async () => {
  // Unit test bounded LRU & TTL on ResponseHistoryStore
  const store = new ResponseHistoryStore(2, 50)
  store.set('resp_a', [{ role: 'user', content: 'a' }], 1000)
  store.set('resp_b', [{ role: 'user', content: 'b' }], 1000)
  // Touch resp_a so resp_b becomes oldest
  assert.ok(store.get('resp_a', 1010))
  store.set('resp_c', [{ role: 'user', content: 'c' }], 1010)
  assert.equal(store.size, 2)
  assert.equal(store.get('resp_b', 1015), undefined, 'LRU must evict resp_b')
  assert.ok(store.get('resp_a', 1015))
  assert.equal(store.get('resp_a', 1060), undefined, 'TTL expiry must drop resp_a')

  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'gpt-5-mock',
    ttftMs: 5,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-responses-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // Reject unknown previous_response_id loudly (B5)
    const badPrevRes = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-mock',
        previous_response_id: 'resp_does_not_exist',
        input: 'hello',
      }),
    })
    assert.equal(badPrevRes.status, 400)
    const badPrevJson = (await badPrevRes.json()) as { error: { code: string } }
    assert.equal(badPrevJson.error.code, 'previous_response_not_found')

    // Sample a 2-turn finance-docs chained session
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 77, categories: ['finance-docs'], chainTurns: 2 }),
    })
    const sampled = (await sampleRes.json()) as { items: SampledTracePlan[] }
    const plan = sampled.items[0]!
    assert.ok(plan.turns.length >= 2)

    const flatTools = [
      { type: 'function', name: 'bash', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { type: 'function', name: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      { type: 'function', name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { type: 'function', name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } },
    ]

    // Stateful `previous_response_id` streaming multi-turn loop (Codex / OpenAI Agents SDK pattern)
    let prevResponseId: string | undefined
    for (const turn of plan.turns) {
      let nextInput: unknown = [{ role: 'user', content: [{ type: 'input_text', text: turn.prompt }] }]
      let turnDone = false
      for (let guard = 0; guard < 20; guard++) {
        const res = await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': plan.sessionId },
          body: JSON.stringify({
            model: 'gpt-5-mock',
            instructions: 'Be concise and verify every computation.',
            ...(prevResponseId ? { previous_response_id: prevResponseId } : {}),
            input: nextInput,
            tools: flatTools,
            stream: true,
          }),
        })
        const parsed = await consumeResponsesSse(res)
        assert.ok(parsed.responseId.startsWith('resp_mock_'))
        assert.ok(parsed.reasoning.length > 0)
        prevResponseId = parsed.responseId

        if (parsed.toolCalls.length === 0) {
          assert.ok(parsed.text.trim().length > 0, `Responses stateful turn must produce non-empty final text`)
          turnDone = true
          break
        }

        const outputs: unknown[] = []
        for (const tc of parsed.toolCalls) {
          const args = JSON.parse(tc.arguments) as Record<string, unknown>
          // Verify flat tool schema adaptation (`cmd` for bash, `path` for write)
          if (tc.name === 'bash') assert.ok('cmd' in args && !('command' in args))
          if (tc.name === 'write') assert.ok('path' in args && !('file_path' in args))
          const out = executeToolLocally(workDir, tc.name, args)
          outputs.push({ type: 'function_call_output', call_id: tc.id, output: out })
        }
        nextInput = outputs
      }
      assert.equal(turnDone, true)
    }

    // Stateless non-stream Responses JSON check
    const nonStreamRes = await fetch(`${base}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-mock',
        input: 'Hello stateless responses API',
        stream: false,
      }),
    })
    assert.equal(nonStreamRes.status, 200)
    const nonStreamJson = (await nonStreamRes.json()) as {
      id: string
      object: string
      status: string
      output: Array<{ type: string }>
      output_text: string
      usage: { input_tokens: number; output_tokens: number; output_tokens_details: { reasoning_tokens: number } }
    }
    assert.equal(nonStreamJson.object, 'response')
    assert.equal(nonStreamJson.status, 'completed')
    assert.ok(nonStreamJson.output.some((o) => o.type === 'reasoning'))
    assert.ok(nonStreamJson.output.some((o) => o.type === 'message'))
    assert.ok(nonStreamJson.output_text.trim().length > 20)
    assert.ok(nonStreamJson.usage.output_tokens_details.reasoning_tokens > 0)
  } finally {
    await srv.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

test('3. Google Gemini API: ?alt=sse, JSON-Array Stream, Non-Stream, countTokens, Model Discovery & Multi-Turn Sandbox Round-Trip', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'gemini-2.5-mock',
    ttftMs: 5,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-gemini-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // Discovery: GET /v1beta/models & GET /v1beta/models/:model
    const listRes = await fetch(`${base}/v1beta/models`)
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { models: Array<{ name: string; supportedGenerationMethods: string[] }> }
    assert.equal(listJson.models[0]?.name, 'models/gemini-2.5-mock')
    assert.ok(listJson.models[0]?.supportedGenerationMethods.includes('streamGenerateContent'))

    const getRes = await fetch(`${base}/v1beta/models/gemini-2.5-mock`)
    assert.equal(getRes.status, 200)
    const getJson = (await getRes.json()) as { name: string }
    assert.equal(getJson.name, 'models/gemini-2.5-mock')

    // countTokens
    const ctRes = await fetch(`${base}/v1beta/models/gemini-2.5-mock:countTokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Count these Gemini tokens please' }] }],
      }),
    })
    assert.equal(ctRes.status, 200)
    const ctJson = (await ctRes.json()) as { totalTokens: number }
    assert.ok(ctJson.totalTokens >= 32)

    // Invalid ?alt= query must fail loudly with Gemini INVALID_ARGUMENT
    const badAltRes = await fetch(`${base}/v1beta/models/gemini-2.5-mock:streamGenerateContent?alt=xml`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(badAltRes.status, 400)
    const badAltJson = (await badAltRes.json()) as { error: { code: number; status: string } }
    assert.equal(badAltJson.error.code, 400)
    assert.equal(badAltJson.error.status, 'INVALID_ARGUMENT')

    // Full multi-turn real sandbox round-trip over Gemini `?alt=sse`
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 99, categories: ['workplace-office'], chainTurns: 2 }),
    })
    const sampled = (await sampleRes.json()) as { items: SampledTracePlan[] }
    const plan = sampled.items[0]!
    assert.ok(plan.turns.length >= 2)

    const geminiTools = [
      {
        functionDeclarations: [
          { name: 'bash', parameters: { type: 'OBJECT', properties: { command: { type: 'STRING' } } } },
          { name: 'write', parameters: { type: 'OBJECT', properties: { file_path: { type: 'STRING' }, content: { type: 'STRING' } } } },
          { name: 'read', parameters: { type: 'OBJECT', properties: { file_path: { type: 'STRING' } } } },
          { name: 'edit', parameters: { type: 'OBJECT', properties: { file_path: { type: 'STRING' }, old_string: { type: 'STRING' }, new_string: { type: 'STRING' } } } },
        ],
      },
    ]

    const contents: Array<{ role: string; parts: unknown[] }> = []
    for (const turn of plan.turns) {
      contents.push({ role: 'user', parts: [{ text: turn.prompt }] })
      let turnDone = false
      for (let guard = 0; guard < 20; guard++) {
        const res = await fetch(`${base}/v1beta/models/gemini-2.5-mock:streamGenerateContent?alt=sse`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': plan.sessionId },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: 'You are Gemini Agent.' }] },
            contents,
            tools: geminiTools,
          }),
        })
        const parsed = await consumeGeminiSse(res)
        assert.equal(parsed.finishReason, 'STOP')
        assert.ok(parsed.thinking.length > 0, 'Gemini SSE must stream thought: true parts')
        assert.ok((parsed.usageMetadata?.thoughtsTokenCount ?? 0) > 0)

        const modelParts: unknown[] = []
        if (parsed.thinking) modelParts.push({ text: parsed.thinking, thought: true })
        if (parsed.text) modelParts.push({ text: parsed.text })
        for (const fc of parsed.functionCalls) {
          modelParts.push({ functionCall: fc })
        }
        contents.push({ role: 'model', parts: modelParts })

        if (parsed.functionCalls.length === 0) {
          assert.ok(parsed.text.trim().length > 0, `Gemini turn must produce non-empty final text`)
          turnDone = true
          break
        }

        const respParts = parsed.functionCalls.map((fc) => {
          const out = executeToolLocally(workDir, fc.name, fc.args)
          return {
            functionResponse: {
              id: fc.id,
              name: fc.name,
              response: { output: out },
            },
          }
        })
        contents.push({ role: 'user', parts: respParts })
      }
      assert.equal(turnDone, true)
    }

    // Streamed JSON-array mode (default when `?alt=sse` is omitted)
    const arrRes = await fetch(`${base}/v1beta/models/gemini-2.5-mock:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Test JSON array stream' }] }],
      }),
    })
    assert.equal(arrRes.status, 200)
    assert.match(arrRes.headers.get('content-type') ?? '', /application\/json/)
    const arrChunks = (await arrRes.json()) as Array<{
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>
      usageMetadata?: { totalTokenCount: number }
    }>
    assert.ok(Array.isArray(arrChunks) && arrChunks.length >= 2)
    assert.equal(arrChunks[arrChunks.length - 1]?.candidates?.[0]?.finishReason, 'STOP')
    assert.ok((arrChunks[arrChunks.length - 1]?.usageMetadata?.totalTokenCount ?? 0) > 0)

    // Non-streaming `/v1/models/:model:generateContent` alias
    const nsRes = await fetch(`${base}/v1/models/gemini-2.5-mock:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Hello Gemini non-stream' }] }],
      }),
    })
    assert.equal(nsRes.status, 200)
    const nsJson = (await nsRes.json()) as {
      responseId: string
      candidates: Array<{ finishReason: string; content: { parts: Array<{ text?: string; thought?: boolean }> } }>
    }
    assert.ok(nsJson.responseId.startsWith('resp_gemini_mock_'))
    assert.equal(nsJson.candidates[0]?.finishReason, 'STOP')
    assert.ok(nsJson.candidates[0]?.content.parts.some((p) => p.thought === true))
    assert.ok(nsJson.candidates[0]?.content.parts.some((p) => !p.thought && (p.text?.trim().length ?? 0) > 20))
  } finally {
    await srv.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

test('4. Monotonic 200 tok/s Pacing Parity & Per-Protocol /health + /metrics Telemetry Across All 4 Protocols', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 15,
    tokPerSec: 250,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`

    const t0 = performance.now()
    const [rChat, rAnth, rResp, rGem] = await Promise.all([
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, messages: [{ role: 'user', content: 'pace chat' }] }),
      }).then((r) => r.text()),
      fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', max_tokens: 512, stream: true, messages: [{ role: 'user', content: 'pace anthropic' }] }),
      }).then((r) => consumeAnthropicSse(r)),
      fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, input: 'pace responses' }),
      }).then((r) => consumeResponsesSse(r)),
      fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'pace gemini' }] }] }),
      }).then((r) => consumeGeminiSse(r)),
    ])
    const elapsedMs = performance.now() - t0
    assert.ok(rChat.includes('[DONE]'))
    assert.ok(rAnth.text.length > 40)
    assert.ok(rResp.text.length > 40)
    assert.ok(rGem.text.length > 40)
    assert.ok(elapsedMs >= 150, `Expected monotonic pacing >= 150ms, got ${elapsedMs.toFixed(1)}ms`)

    const health = (await (await fetch(`${base}/health`)).json()) as {
      supportedProtocols: string[]
      requestsTotal: number
      requestsByProtocol: Record<string, number>
      pacedStreamsCompleted: number
      actualAvgTokPerSec: number
    }
    assert.deepEqual(health.supportedProtocols, [...ALL_PROTOCOLS])
    assert.equal(health.requestsTotal, 4)
    assert.equal(health.requestsByProtocol['openai-chat'], 1)
    assert.equal(health.requestsByProtocol['anthropic-messages'], 1)
    assert.equal(health.requestsByProtocol['openai-responses'], 1)
    assert.equal(health.requestsByProtocol['gemini'], 1)
    assert.equal(health.pacedStreamsCompleted, 4)
    assert.ok(
      health.actualAvgTokPerSec >= 120 && health.actualAvgTokPerSec <= 380,
      `Expected measured tok/s near 250, got ${health.actualAvgTokPerSec}`,
    )

    const metricsText = await (await fetch(`${base}/metrics`)).text()
    for (const p of ALL_PROTOCOLS) {
      assert.ok(metricsText.includes(`mock_llm_protocol_requests_total{protocol="${p}"} 1`))
    }
  } finally {
    await srv.close()
  }
})

test('5. Native Fault Injection (429 / 503 / Mid-Stream Abort) Across Anthropic, Responses & Gemini', async () => {
  // 5a. 429 native envelopes
  const srv429 = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 1000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    faults: { rate429: 1, seed: 1 },
  })
  try {
    const base = `http://127.0.0.1:${srv429.port}`

    const aRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(aRes.status, 429)
    assert.equal(aRes.headers.get('retry-after'), '1')
    const aJson = (await aRes.json()) as { type: string; error: { type: string } }
    assert.equal(aJson.type, 'error')
    assert.equal(aJson.error.type, 'rate_limit_error')

    const rRes = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', input: 'hi' }),
    })
    assert.equal(rRes.status, 429)
    const rJson = (await rRes.json()) as { error: { type: string; code: string } }
    assert.equal(rJson.error.type, 'rate_limit_error')
    assert.equal(rJson.error.code, 'rate_limit_exceeded')

    const gRes = await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(gRes.status, 429)
    const gJson = (await gRes.json()) as { error: { code: number; status: string } }
    assert.equal(gJson.error.code, 429)
    assert.equal(gJson.error.status, 'RESOURCE_EXHAUSTED')
  } finally {
    await srv429.close()
  }

  // 5b. 503 native envelopes
  const srv503 = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 1000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    faults: { rate503: 1, seed: 2 },
  })
  try {
    const base = `http://127.0.0.1:${srv503.port}`

    const a503 = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(a503.status, 503)
    assert.equal(((await a503.json()) as { error: { type: string } }).error.type, 'overloaded_error')

    const g503 = await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(g503.status, 503)
    assert.equal(((await g503.json()) as { error: { status: string } }).error.status, 'UNAVAILABLE')
  } finally {
    await srv503.close()
  }

  // 5c. Mid-stream abort across Anthropic, Responses (must NOT commit chain!), and Gemini
  const srvAbort = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 5000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    faults: { rateMidstreamAbort: 1, seed: 3 },
  })
  try {
    const base = `http://127.0.0.1:${srvAbort.port}`

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, messages: [{ role: 'user', content: 'abort me' }] }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, input: 'abort me' }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'abort me' }] }] }),
      })
      await r.text()
    })

    const h = (await (await fetch(`${base}/health`)).json()) as {
      injectedFaults: { midstreamAbort: number }
      responsesChainCacheSize: number
    }
    assert.equal(h.injectedFaults.midstreamAbort, 3)
    assert.equal(h.responsesChainCacheSize, 0, 'Aborted Responses stream must NEVER commit to responseHistory')
  } finally {
    await srvAbort.close()
  }
})

test('6. Cross-Protocol Cassette Replay (Record OpenAI -> Replay via Anthropic, Responses & Gemini) + Fail-Loud Record Guard', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-xproto-cassette-'))
  const cassettePath = path.join(tmpDir, 'xproto.jsonl')

  // Fake upstream OpenAI server returning reasoning + content + tool_calls
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              reasoning_content: 'Cross-protocol recorded reasoning step.',
              content: 'Running recorded inspection tool.',
              tool_calls: [
                {
                  id: 'call_recorded_xproto_1',
                  type: 'function',
                  function: { name: 'bash', arguments: '{"command":"echo XPROTO_OK"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 },
      }),
    )
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()))
  const upPort = (upstream.address() as { port: number }).port

  // Phase 1: Record once over OpenAI Chat Completions, and verify fail-loud guard on non-OpenAI record
  const recSrv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'xproto-model',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    cassette: { cassettePath, recordUpstreamUrl: `http://127.0.0.1:${upPort}/v1` },
  })
  try {
    const base = `http://127.0.0.1:${recSrv.port}`

    // Non-OpenAI unmatched request in record mode must fail loudly (400), never silently drop
    const nonOpenAiRec = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'xproto-model', messages: [{ role: 'user', content: 'Unrecorded Anthropic prompt' }] }),
    })
    assert.equal(nonOpenAiRec.status, 400)
    const errBody = (await nonOpenAiRec.json()) as { type: string; error: { message: string } }
    assert.equal(errBody.type, 'error')
    assert.match(errBody.error.message, /--record-upstream/)

    // Record via OpenAI Chat Completions
    const recRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'xproto-model',
        stream: false,
        messages: [{ role: 'user', content: 'Inspect cluster status cross-protocol' }],
      }),
    })
    assert.equal(recRes.status, 200)
  } finally {
    await recSrv.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }

  // Phase 2: Upstream is DEAD; replay the recorded cassette across Anthropic, OpenAI Responses, and Gemini!
  const repSrv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'xproto-model',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    cassette: { cassettePath },
  })
  try {
    const base = `http://127.0.0.1:${repSrv.port}`
    const prompt = 'Inspect cluster status cross-protocol'

    // Replay via Anthropic Messages SSE
    const aParsed = await consumeAnthropicSse(
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'xproto-model', stream: true, messages: [{ role: 'user', content: prompt }] }),
      }),
    )
    assert.equal(aParsed.thinking, 'Cross-protocol recorded reasoning step.')
    assert.equal(aParsed.text, 'Running recorded inspection tool.')
    assert.equal(aParsed.stopReason, 'tool_use')
    assert.deepEqual(aParsed.toolCalls[0]?.input, { command: 'echo XPROTO_OK' })

    // Replay via OpenAI Responses SSE
    const rParsed = await consumeResponsesSse(
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'xproto-model', stream: true, input: prompt }),
      }),
    )
    assert.equal(rParsed.reasoning, 'Cross-protocol recorded reasoning step.')
    assert.equal(rParsed.text, 'Running recorded inspection tool.')
    assert.equal(rParsed.toolCalls[0]?.id, 'call_recorded_xproto_1')
    assert.equal(rParsed.toolCalls[0]?.arguments, '{"command":"echo XPROTO_OK"}')

    // Replay via Google Gemini `?alt=sse`
    const gParsed = await consumeGeminiSse(
      await fetch(`${base}/v1beta/models/xproto-model:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
      }),
    )
    assert.equal(gParsed.thinking, 'Cross-protocol recorded reasoning step.')
    assert.equal(gParsed.text, 'Running recorded inspection tool.')
    assert.deepEqual(gParsed.functionCalls[0]?.args, { command: 'echo XPROTO_OK' })

    const h = (await (await fetch(`${base}/health`)).json()) as { cassette: { replayHits: number } }
    assert.equal(h.cassette.replayHits, 3)
  } finally {
    await repSrv.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('7. Round-1 L2 Review P0 Regressions: Responses instructions isolation (P0-1), disconnect hygiene (P0-2), Gemini usageMetadata (P0-3), Anthropic thinking signature (P0-4)', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 80,
    tokPerSec: 1000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // P0-1a: Chaining 4 hops with a 4,000-char request-scoped `instructions` must NOT duplicate instructions O(N²)
    const longInst = 'S'.repeat(4000)
    let prevId: string | undefined
    const inputTokensPerHop: number[] = []
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          instructions: longInst,
          ...(prevId ? { previous_response_id: prevId } : {}),
          input: `hop-${i}`,
          stream: false,
        }),
      })
      assert.equal(r.status, 200)
      const j = (await r.json()) as { id: string; usage: { input_tokens: number } }
      prevId = j.id
      inputTokensPerHop.push(j.usage.input_tokens)
    }
    // Hop 0 includes ~1000 tokens of instructions; Hop 3 should NOT grow by +3000 tokens from duplicated instructions!
    const growth = inputTokensPerHop[3]! - inputTokensPerHop[0]!
    assert.ok(growth < 600, `Expected non-duplicated instructions growth < 600 tokens, got ${growth} (${inputTokensPerHop.join(', ')})`)

    // P0-1b: Chaining from an auxiliary-title `instructions` response must NOT poison downstream hops
    const titleResp = (await (
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          instructions: 'Create a concise title for an AI coding-assistant session.',
          input: 'First turn prompt',
          stream: false,
        }),
      })
    ).json()) as { id: string; output_text: string }
    assert.equal(titleResp.output_text, 'DSH Trace Replay Session')

    const followUp = (await (
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          instructions: 'You are a normal helpful assistant.',
          previous_response_id: titleResp.id,
          input: 'Real follow-up question',
          stream: false,
        }),
      })
    ).json()) as { output_text: string }
    assert.ok(
      followUp.output_text !== 'DSH Trace Replay Session' && followUp.output_text.trim().length > 20,
      `Stale titling instruction must not poison follow-up hop; got: ${followUp.output_text}`,
    )

    // P0-2: Client disconnect during TTFT sleep or mid-stream must NOT commit to ResponseHistoryStore or pacedStreamsCompleted
    const beforeHealth = (await (await fetch(`${base}/health`)).json()) as {
      responsesChainCacheSize: number
      pacedStreamsCompleted: number
    }
    const ac = new AbortController()
    const discPromise = fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', input: 'disconnect during ttft', stream: true }),
      signal: ac.signal,
    }).catch(() => null)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    await discPromise
    await new Promise((r) => setTimeout(r, 120))

    const afterHealth = (await (await fetch(`${base}/health`)).json()) as {
      responsesChainCacheSize: number
      pacedStreamsCompleted: number
      activeStreams: number
    }
    assert.equal(afterHealth.responsesChainCacheSize, beforeHealth.responsesChainCacheSize, 'Disconnected stream must NOT commit to ResponseHistoryStore')
    assert.equal(afterHealth.pacedStreamsCompleted, beforeHealth.pacedStreamsCompleted, 'Disconnected stream must NOT increment pacedStreamsCompleted')
    assert.equal(afterHealth.activeStreams, 0)

    // P0-3: Gemini usageMetadata MUST satisfy promptTokenCount + candidatesTokenCount + thoughtsTokenCount === totalTokenCount (non-stream & stream)
    const gNs = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Check Gemini token math' }] }] }),
      })
    ).json()) as {
      usageMetadata: {
        promptTokenCount: number
        candidatesTokenCount: number
        thoughtsTokenCount: number
        totalTokenCount: number
      }
    }
    assert.ok(gNs.usageMetadata.thoughtsTokenCount > 0)
    assert.equal(
      gNs.usageMetadata.promptTokenCount + gNs.usageMetadata.candidatesTokenCount + gNs.usageMetadata.thoughtsTokenCount,
      gNs.usageMetadata.totalTokenCount,
      'Gemini non-stream usageMetadata must not double-count thoughtsTokenCount',
    )

    const gStream = await consumeGeminiSse(
      await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Check Gemini SSE token math' }] }] }),
      }),
    )
    assert.ok(gStream.usageMetadata)
    assert.equal(
      (gStream.usageMetadata.promptTokenCount ?? 0) +
        (gStream.usageMetadata.candidatesTokenCount ?? 0) +
        (gStream.usageMetadata.thoughtsTokenCount ?? 0),
      gStream.usageMetadata.totalTokenCount,
      'Gemini SSE usageMetadata must not double-count thoughtsTokenCount',
    )

    // P0-4: Anthropic content_block_start for thinking MUST include `"signature": ""`
    const aRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', stream: true, messages: [{ role: 'user', content: 'Check thinking start block' }] }),
    })
    const aParsed = await consumeAnthropicSse(aRes)
    const thinkingStart = aParsed.frames.find((f) => {
      if (f.event !== 'content_block_start') return false
      const cb = (f.data as { content_block?: { type?: string } }).content_block
      return cb?.type === 'thinking'
    })
    assert.ok(thinkingStart, 'Must emit content_block_start for thinking')
    const cbObj = (thinkingStart.data as { content_block: Record<string, unknown> }).content_block
    assert.equal(cbObj.signature, '', 'Anthropic thinking content_block_start must initialize signature: ""')
  } finally {
    await srv.close()
  }
})

test('8. Round-1 L2 Review P1 & P2 Regressions: LRU+TTL sweep (P1-1), Gemini stderr (P1-2), 1-chunk abort (P1-3), Gemini routes/alt (P1-4), case-insensitive adapt (P1-5), input validation (P1-6), include_usage/order/empty (P2-1..P2-5)', async () => {
  // P1-1: ResponseHistoryStore constructor validation + full expired sweep before evicting live entries
  assert.throws(() => new ResponseHistoryStore(0, 100), RangeError)
  assert.throws(() => new ResponseHistoryStore(2, 0), RangeError)
  const store = new ResponseHistoryStore(2, 100)
  store.set('A', [{ role: 'user', content: 'a' }], 0) // exp=100
  store.set('B', [{ role: 'user', content: 'b' }], 50) // exp=150
  assert.ok(store.get('A', 60)) // order: [B(150), A(100)]
  store.set('C', [{ role: 'user', content: 'c' }], 120) // A is expired, B is live!
  assert.ok(store.get('B', 120), 'Live entry B must NOT be evicted when expired entry A exists')
  assert.equal(store.get('A', 120), undefined)

  // P1-5 & P2-4c: case-insensitive adaptToolCallArgs + empty safeParseJsonObject
  const { adaptToolCallArgs, safeParseJsonObject } = await import('../src/index.js')
  assert.deepEqual(
    adaptToolCallArgs('Write', { file_path: 'a.py', content: '1' }, [{ name: 'Write', properties: { path: {}, content: {} } }]),
    { path: 'a.py', content: '1' },
  )
  assert.deepEqual(
    adaptToolCallArgs('Bash', { command: 'ls' }, [{ name: 'Bash', properties: { cmd: {} } }]),
    { cmd: 'ls' },
  )
  assert.deepEqual(safeParseJsonObject(''), {})

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-r1-regress-'))
  const cassettePath = path.join(tmpDir, 'short.jsonl')
  const { computeRequestFingerprint } = await import('../src/index.js')
  const fpShort = computeRequestFingerprint('mock-llm-v1', [{ role: 'user', content: 'short-ok' }])
  const fpEmpty = computeRequestFingerprint('mock-llm-v1', [{ role: 'user', content: 'empty-reply' }])
  const fpToolOnly = computeRequestFingerprint('mock-llm-v1', [{ role: 'user', content: 'tool-only' }])
  await fsp.writeFile(
    cassettePath,
    [
      JSON.stringify({
        schemaVersion: 1,
        recordedAt: '2026-12-31T00:00:00Z',
        fingerprint: fpShort,
        model: 'mock-llm-v1',
        messageCount: 1,
        lastUserPreview: 'short-ok',
        response: { content: 'OK', finish_reason: 'stop', usage: { prompt_tokens: 77, completion_tokens: 2, total_tokens: 79 } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        recordedAt: '2026-12-31T00:00:00Z',
        fingerprint: fpEmpty,
        model: 'mock-llm-v1',
        messageCount: 1,
        lastUserPreview: 'empty-reply',
        response: { content: '', finish_reason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
      }),
      JSON.stringify({
        schemaVersion: 1,
        recordedAt: '2026-12-31T00:00:00Z',
        fingerprint: fpToolOnly,
        model: 'mock-llm-v1',
        messageCount: 1,
        lastUserPreview: 'tool-only',
        response: {
          tool_calls: [{ id: 'call_only_1', type: 'function', function: { name: 'bash', arguments: '{"command":"true"}' } }],
          finish_reason: 'tool_calls',
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  )

  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    cassette: { cassettePath },
  })
  try {
    const base = `http://127.0.0.1:${srv.port}`

    // P1-4: Gemini empty model, empty ?alt=, non-stream ?alt=xml, Gemini 404 envelope, GET /v1/models/:model
    const emptyModelRes = await fetch(`${base}/v1beta/models/:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(emptyModelRes.status, 400)
    assert.equal(((await emptyModelRes.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT')

    const emptyAltRes = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(emptyAltRes.status, 400)
    assert.equal(((await emptyAltRes.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT')

    const nsAltXml = await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent?alt=xml`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(nsAltXml.status, 400)

    const gem404 = await fetch(`${base}/v1beta/models/mock-llm-v1:unknownAction`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(gem404.status, 404)
    assert.equal(((await gem404.json()) as { error: { status: string; code: number } }).error.status, 'NOT_FOUND')

    const v1ModelGet = await fetch(`${base}/v1/models/mock-llm-v1`)
    assert.equal(v1ModelGet.status, 200)
    assert.equal(((await v1ModelGet.json()) as { id: string }).id, 'mock-llm-v1')

    // P1-6: Asymmetric input validation rejected consistently across all 3 new protocols
    const anthBadAsst = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', messages: [{ role: 'assistant', content: 12345 }] }),
    })
    assert.equal(anthBadAsst.status, 400)

    const respBadContent = await fetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-llm-v1', input: [{ type: 'message', role: 'user', content: 12345 }] }),
    })
    assert.equal(respBadContent.status, 400)

    const gemBadSys = await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ systemInstruction: 123, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(gemBadSys.status, 400)
    assert.equal(((await gemBadSys.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT')

    // P2-1: OpenAI Chat `stream_options.include_usage: false` suppresses usage chunk
    const noUsageRaw = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: true,
          stream_options: { include_usage: false },
          messages: [{ role: 'user', content: 'short-ok' }],
        }),
      })
    ).text()
    assert.ok(noUsageRaw.includes('[DONE]'))
    assert.ok(!noUsageRaw.includes('"usage"'), 'include_usage: false must omit usage SSE frame')

    // P2-5: Cassette replay records `plan.promptTokens` (77), not estimated promptTokens (32)
    const healthAfterShort = (await (await fetch(`${base}/health`)).json()) as { totalPromptTokens: number }
    assert.equal(healthAfterShort.totalPromptTokens, 77)

    // P2-4a & P2-4b: Empty completion still emits assistant role (Chat) & non-empty parts (Gemini SSE)
    const emptyChatRaw = await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, messages: [{ role: 'user', content: 'empty-reply' }] }),
      })
    ).text()
    assert.ok(emptyChatRaw.includes('"role":"assistant"'), 'Empty OpenAI Chat SSE must emit role: assistant')

    const emptyGemRaw = await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'empty-reply' }] }] }),
      })
    ).text()
    assert.ok(emptyGemRaw.includes('"parts":[{"text":""}]'), 'Empty Gemini SSE must emit [{"text":""}] matching non-stream')

    // P1-2 & P2-2 & P2-3: Gemini stderr extraction when stdout="", mixed [text, tool_result] ordering, & snake_case parameters_json_schema
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 55, categories: ['coding-terminal'] }),
    })
    const plan = ((await sampleRes.json()) as { items: SampledTracePlan[] }).items[0]!
    const turn0 = plan.turns[0]!

    // P2-2: Mixed [text(tagged), tool_result] in one Anthropic user message must advance initial cursor to step 1 (not 0)
    const mixedAnth = (await (
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: false,
          tools: [
            { name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
            { name: 'write', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
            { name: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
            { name: 'edit', input_schema: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } },
          ],
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: turn0.prompt },
                { type: 'tool_result', tool_use_id: 'call_step0', content: 'step0 done' },
              ],
            },
          ],
        }),
      })
    ).json()) as { content: Array<{ type: string; id?: string }> }
    const mixedUse = mixedAnth.content.find((b) => b.type === 'tool_use')
    assert.ok(mixedUse?.id?.includes('_s1_'), `Mixed [text, tool_result] must advance to step 1, got ${mixedUse?.id}`)

    // P2-3: Gemini snake_case `parameters_json_schema` adapts bash `command` -> `cmd` / write `path`
    const snakeGem = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-session-id': `${plan.sessionId}-snake` },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: turn0.prompt }] }],
          tools: [
            {
              function_declarations: [
                { name: 'bash', parameters_json_schema: { type: 'object', properties: { cmd: { type: 'string' } } } },
                { name: 'write', parameters_json_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
              ],
            },
          ],
        }),
      })
    ).json()) as { candidates: Array<{ content: { parts: Array<{ functionCall?: { name: string; args: Record<string, unknown> } }> } }> }
    const fc0 = snakeGem.candidates[0]?.content.parts.find((p) => p.functionCall)?.functionCall
    assert.ok(fc0)
    if (fc0.name === 'write') assert.ok('path' in fc0.args && !('file_path' in fc0.args))
    if (fc0.name === 'bash') assert.ok('cmd' in fc0.args && !('command' in fc0.args))

    // P1-2: Gemini functionResponse with `stdout: ""` + `stderr` completes multi-step loop cleanly
    const gemErrContents: Array<{ role: string; parts: unknown[] }> = [
      { role: 'user', parts: [{ text: turn0.prompt }] },
    ]
    let gemFinished = false
    for (let i = 0; i < 20; i++) {
      const r = (await (
        await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': `${plan.sessionId}-gemerr` },
          body: JSON.stringify({
            contents: gemErrContents,
            tools: [
              {
                function_declarations: [
                  { name: 'bash', parameters: { type: 'OBJECT', properties: { command: { type: 'STRING' } } } },
                  { name: 'write', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' }, content: { type: 'STRING' } } } },
                ],
              },
            ],
          }),
        })
      ).json()) as { candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean; functionCall?: { id?: string; name: string } }> } }> }
      const parts = r.candidates[0]?.content.parts ?? []
      gemErrContents.push({ role: 'model', parts })
      const fcs = parts.filter((p) => p.functionCall).map((p) => p.functionCall!)
      if (fcs.length === 0) {
        const finalText = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('\n')
        assert.ok(finalText.trim().length > 0, `Gemini stderr loop must produce final text, got empty`)
        gemFinished = true
        break
      }
      gemErrContents.push({
        role: 'user',
        parts: fcs.map((fc) => ({
          functionResponse: {
            id: fc.id,
            name: fc.name,
            response: { stdout: '', stderr: 'exit_code=0\nOK', exit_code: 0 },
          },
        })),
      })
    }
    assert.equal(gemFinished, true)

    // P2-R2-1: Gemini :countTokens?alt=xml must fail loudly with 400 INVALID_ARGUMENT
    const ctBadAlt = await fetch(`${base}/v1beta/models/mock-llm-v1:countTokens?alt=xml`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    })
    assert.equal(ctBadAlt.status, 400)
    assert.equal(((await ctBadAlt.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT')
  } finally {
    await srv.close()
  }

  // P1-3 & P1-R2-2: `rateMidstreamAbort: 1.0` MUST abort 1-chunk OpenAI Chat, tool-call-only Gemini, AND empty Gemini SSE & JSON-array streams!
  const srvAbort = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
    cassette: { cassettePath },
    faults: { rateMidstreamAbort: 1, seed: 9 },
  })
  try {
    const base = `http://127.0.0.1:${srvAbort.port}`

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: true, messages: [{ role: 'user', content: 'short-ok' }] }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'tool-only' }] }] }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'tool-only' }] }] }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'empty-reply' }] }] }),
      })
      await r.text()
    })

    await assert.rejects(async () => {
      const r = await fetch(`${base}/v1beta/models/mock-llm-v1:streamGenerateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'empty-reply' }] }] }),
      })
      await r.text()
    })

    const h = (await (await fetch(`${base}/health`)).json()) as { injectedFaults: { midstreamAbort: number } }
    assert.equal(h.injectedFaults.midstreamAbort, 5)
  } finally {
    await srvAbort.close()
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('9. Stateless OpenAI Responses Multi-Turn Sandbox Round-Trip + Non-Text Output Array Preservation', async () => {
  const srv = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-stateless-resp-'))
  try {
    const base = `http://127.0.0.1:${srv.port}`
    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 123, categories: ['coding-terminal'], chainTurns: 2 }),
    })
    const plan = ((await sampleRes.json()) as { items: SampledTracePlan[] }).items[0]!
    assert.equal(plan.turns.length, 2)

    const flatTools = [
      { type: 'function', name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
      { type: 'function', name: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
      { type: 'function', name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { type: 'function', name: 'edit', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } },
      { type: 'function', name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } },
      { type: 'function', name: 'glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
    ]

    // Stateless full-history OpenAI Responses loop (NO previous_response_id)
    const inputHistory: unknown[] = []
    for (const turn of plan.turns) {
      inputHistory.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: turn.prompt }] })
      let turnDone = false
      for (let guard = 0; guard < 20; guard++) {
        const parsed = await consumeResponsesSse(
          await fetch(`${base}/v1/responses`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-session-id': plan.sessionId },
            body: JSON.stringify({ model: 'mock-llm-v1', input: inputHistory, tools: flatTools, stream: true }),
          }),
        )
        if (parsed.toolCalls.length === 0) {
          assert.ok(parsed.text.trim().length > 0, `Stateless Responses turn must return non-empty final text`)
          inputHistory.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: parsed.text }] })
          turnDone = true
          break
        }
        for (const tc of parsed.toolCalls) {
          inputHistory.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments })
          const out = executeToolLocally(workDir, tc.name, JSON.parse(tc.arguments) as Record<string, unknown>)
          inputHistory.push({ type: 'function_call_output', call_id: tc.id, output: out })
        }
      }
      assert.equal(turnDone, true)
    }

    // Non-text array output preservation on OpenAI Responses (P1-6)
    const respArrInput: unknown[] = [{ type: 'message', role: 'user', content: plan.turns[0]!.prompt }]
    let respFinished = false
    for (let i = 0; i < 20; i++) {
      const r = (await (
        await fetch(`${base}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': `${plan.sessionId}-arr` },
          body: JSON.stringify({ model: 'mock-llm-v1', input: respArrInput, tools: flatTools, stream: false }),
        })
      ).json()) as { output: Array<{ type: string; call_id?: string; name?: string; arguments?: string }>; output_text: string }
      const fcs = r.output.filter((o) => o.type === 'function_call')
      if (fcs.length === 0) {
        assert.ok(r.output_text.trim().length > 0)
        respFinished = true
        break
      }
      for (const fc of fcs) {
        respArrInput.push(fc)
        respArrInput.push({ type: 'function_call_output', call_id: fc.call_id, output: [{ ok: true, exit_code: 0 }] })
      }
    }
    assert.equal(respFinished, true)
  } finally {
    await srv.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }
})

test('10. Configurable Reasoning Length (CLI/Server Presets, Custom Min/Max, 4-Protocol SDK Overrides, Headers & Fail-Loud Validation)', async () => {
  const approxTok = (s: string) => Math.ceil(s.length / 4)

  // 10a. Startup config validation must fail loudly on inverted or out-of-range bounds
  await assert.rejects(
    () =>
      startMockLlmServer({
        host: '127.0.0.1',
        port: 0,
        modelId: 'mock-llm-v1',
        ttftMs: 0,
        tokPerSec: 100_000,
        reasoning: { minTokens: 2000, maxTokens: 500 },
        selection: { profile: 'starter', includeBuiltinStarter: true },
      }),
    /cannot exceed maxTokens/,
  )
  await assert.rejects(
    () =>
      startMockLlmServer({
        host: '127.0.0.1',
        port: 0,
        modelId: 'mock-llm-v1',
        ttftMs: 0,
        tokPerSec: 100_000,
        reasoning: { maxTokens: 99_999 },
        selection: { profile: 'starter', includeBuiltinStarter: true },
      }),
    /Invalid reasoning\.maxTokens/,
  )

  // 10b. Server-wide `effort: 'none'` omits reasoning across ALL 4 protocols, while per-request header can re-enable
  const srvNone = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    reasoning: { effort: 'none' },
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  try {
    const base = `http://127.0.0.1:${srvNone.port}`
    const h = (await (await fetch(`${base}/health`)).json()) as {
      configuredReasoning: { mode: string; effort: string; minTokens: number; maxTokens: number }
    }
    assert.deepEqual(h.configuredReasoning, { mode: 'none', effort: 'none', minTokens: 0, maxTokens: 0 })

    // OpenAI Chat (non-stream)
    const chatRes = (await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: false, messages: [{ role: 'user', content: 'no think' }] }),
      })
    ).json()) as {
      choices: Array<{ message: { reasoning_content?: string; content: string } }>
      usage: { completion_tokens_details: { reasoning_tokens: number } }
    }
    assert.equal(chatRes.choices[0]?.message.reasoning_content, undefined)
    assert.equal(chatRes.usage.completion_tokens_details.reasoning_tokens, 0)

    // Anthropic Messages (stream)
    const anthNone = await consumeAnthropicSse(
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', max_tokens: 512, stream: true, messages: [{ role: 'user', content: 'no think' }] }),
      }),
    )
    assert.equal(anthNone.thinking, '')
    assert.ok(anthNone.text.trim().length > 20)

    // OpenAI Responses (non-stream)
    const respNone = (await (
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: false, input: 'no think' }),
      })
    ).json()) as {
      output: Array<{ type: string }>
      usage: { output_tokens_details: { reasoning_tokens: number } }
    }
    assert.equal(respNone.output.some((o) => o.type === 'reasoning'), false)
    assert.equal(respNone.usage.output_tokens_details.reasoning_tokens, 0)

    // Gemini (non-stream)
    const gemNone = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'no think' }] }] }),
      })
    ).json()) as {
      candidates: Array<{ content: { parts: Array<{ thought?: boolean }> } }>
      usageMetadata: { thoughtsTokenCount?: number }
    }
    assert.equal(gemNone.candidates[0]?.content.parts.some((p) => p.thought === true), false)
    assert.equal(gemNone.usageMetadata.thoughtsTokenCount, undefined)

    // Header override re-enables exact 600-token reasoning on top of `none` server
    const chatOver = (await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mock-reasoning-tokens': '600' },
        body: JSON.stringify({ model: 'mock-llm-v1', stream: false, messages: [{ role: 'user', content: 're-enable' }] }),
      })
    ).json()) as {
      choices: Array<{ message: { reasoning_content?: string } }>
      usage: { completion_tokens_details: { reasoning_tokens: number } }
    }
    const rTok = chatOver.usage.completion_tokens_details.reasoning_tokens
    assert.ok(rTok >= 575 && rTok <= 625, `Expected ~600 reasoning tokens via header, got ${rTok}`)
    assert.ok((chatOver.choices[0]?.message.reasoning_content ?? '').length >= 2300)
  } finally {
    await srvNone.close()
  }

  // 10c. Server-wide custom range [500, 800] preserves multi-turn VERIFIED_PASS while sizing every step's CoT
  const srvRange = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    reasoning: { minTokens: 500, maxTokens: 800 },
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mock-llm-reasoning-range-'))
  try {
    const base = `http://127.0.0.1:${srvRange.port}`
    const h = (await (await fetch(`${base}/health`)).json()) as {
      configuredReasoning: { mode: string; effort: string; minTokens: number; maxTokens: number }
    }
    assert.deepEqual(h.configuredReasoning, {
      mode: 'range',
      effort: 'custom:500-800',
      minTokens: 500,
      maxTokens: 800,
    })

    const sampleRes = await fetch(`${base}/v1/traces/sample`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1, seed: 77, categories: ['coding-terminal'] }),
    })
    const plan = ((await sampleRes.json()) as { items: SampledTracePlan[] }).items[0]!
    const turn = plan.turns[0]!
    const stdTools = [
      { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
      { type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } } },
      { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } } },
      { type: 'function', function: { name: 'grep', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } } },
      { type: 'function', function: { name: 'glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } } },
    ]
    const msgs: unknown[] = [{ role: 'user', content: turn.prompt }]
    let stepsChecked = 0
    let passed = false
    for (let guard = 0; guard < 20; guard++) {
      const resp = (await (
        await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-session-id': plan.sessionId },
          body: JSON.stringify({ model: 'mock-llm-v1', stream: false, tools: stdTools, messages: msgs }),
        })
      ).json()) as {
        choices: Array<{
          message: {
            reasoning_content?: string
            content?: string | null
            tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
          }
        }>
        usage: { completion_tokens_details: { reasoning_tokens: number } }
      }
      const msg = resp.choices[0]!.message
      const rt = resp.usage.completion_tokens_details.reasoning_tokens
      assert.ok(rt >= 480 && rt <= 820, `Expected trace step reasoning in [480, 820], got ${rt}`)
      stepsChecked++
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        assert.ok((msg.content ?? '').trim().length > 0)
        passed = true
        break
      }
      msgs.push({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls })
      for (const tc of msg.tool_calls) {
        const out = executeToolLocally(workDir, tc.function.name, JSON.parse(tc.function.arguments) as Record<string, unknown>)
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: out })
      }
    }
    assert.equal(passed, true)
    assert.ok(stepsChecked >= 2)
  } finally {
    await srvRange.close()
    await fsp.rm(workDir, { recursive: true, force: true })
  }

  // 10d. Native per-request SDK overrides across all 4 protocols + Header precedence + 400 fail-loud validation
  const srvDef = await startMockLlmServer({
    host: '127.0.0.1',
    port: 0,
    modelId: 'mock-llm-v1',
    ttftMs: 0,
    tokPerSec: 100_000,
    selection: { profile: 'starter', includeBuiltinStarter: true },
  })
  try {
    const base = `http://127.0.0.1:${srvDef.port}`

    // OpenAI Chat native `reasoning_effort: "medium"` -> [600, 2000]
    const chatMed = (await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: false,
          reasoning_effort: 'medium',
          messages: [{ role: 'user', content: 'medium effort check' }],
        }),
      })
    ).json()) as { usage: { completion_tokens_details: { reasoning_tokens: number } } }
    assert.ok(
      chatMed.usage.completion_tokens_details.reasoning_tokens >= 580 &&
        chatMed.usage.completion_tokens_details.reasoning_tokens <= 2050,
      `OpenAI Chat medium reasoning out of range: ${chatMed.usage.completion_tokens_details.reasoning_tokens}`,
    )

    // OpenAI Responses native `reasoning: { effort: "low" }` -> [200, 600] & `"xhigh"` -> [6000, 16000]
    const respLow = (await (
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: false,
          reasoning: { effort: 'low' },
          input: 'low effort responses',
        }),
      })
    ).json()) as { usage: { output_tokens_details: { reasoning_tokens: number } } }
    assert.ok(
      respLow.usage.output_tokens_details.reasoning_tokens >= 180 &&
        respLow.usage.output_tokens_details.reasoning_tokens <= 625,
    )

    const respXHigh = (await (
      await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: false,
          reasoning: { effort: 'xhigh' },
          input: 'xhigh effort responses',
        }),
      })
    ).json()) as { usage: { output_tokens_details: { reasoning_tokens: number } } }
    assert.ok(
      respXHigh.usage.output_tokens_details.reasoning_tokens >= 5900 &&
        respXHigh.usage.output_tokens_details.reasoning_tokens <= 16_200,
    )

    // Anthropic native `thinking: { type: "enabled", budget_tokens: 1200 }` -> [840, 1200] & `disabled` -> none
    const anthBudget = (await (
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          max_tokens: 4096,
          stream: false,
          thinking: { type: 'enabled', budget_tokens: 1200 },
          messages: [{ role: 'user', content: 'anthropic budget 1200' }],
        }),
      })
    ).json()) as { content: Array<{ type: string; thinking?: string }> }
    const thinkingBlk = anthBudget.content.find((b) => b.type === 'thinking')
    assert.ok(thinkingBlk && typeof thinkingBlk.thinking === 'string')
    const anthTok = approxTok(thinkingBlk.thinking)
    assert.ok(anthTok >= 810 && anthTok <= 1230, `Anthropic budget_tokens=1200 produced ${anthTok} tok`)

    const anthDisabled = (await (
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          max_tokens: 1024,
          stream: false,
          thinking: { type: 'disabled' },
          messages: [{ role: 'user', content: 'disable thinking' }],
        }),
      })
    ).json()) as { content: Array<{ type: string }> }
    assert.equal(anthDisabled.content.some((b) => b.type === 'thinking'), false)

    const anthOutputEffort = (await (
      await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          max_tokens: 1024,
          stream: false,
          output_config: { effort: 'low' },
          messages: [{ role: 'user', content: 'adaptive effort' }],
        }),
      })
    ).json()) as { content: Array<{ type: string; thinking?: string }> }
    const outEffortTok = approxTok(anthOutputEffort.content.find((b) => b.type === 'thinking')?.thinking ?? '')
    assert.ok(outEffortTok >= 180 && outEffortTok <= 625)

    // Gemini native `thinkingConfig.thinkingBudget` (1000 & 0) and `thinkingLevel: "LOW"`
    const gemBudget = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'gemini budget 1000' }] }],
          generationConfig: { thinkingConfig: { thinkingBudget: 1000 } },
        }),
      })
    ).json()) as { usageMetadata: { thoughtsTokenCount?: number } }
    assert.ok(
      (gemBudget.usageMetadata.thoughtsTokenCount ?? 0) >= 680 &&
        (gemBudget.usageMetadata.thoughtsTokenCount ?? 0) <= 1030,
    )

    const gemZero = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'gemini zero' }] }],
          generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
        }),
      })
    ).json()) as { usageMetadata: { thoughtsTokenCount?: number } }
    assert.equal(gemZero.usageMetadata.thoughtsTokenCount, undefined)

    const gemLevel = (await (
      await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'gemini level' }] }],
          generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } },
        }),
      })
    ).json()) as { usageMetadata: { thoughtsTokenCount?: number } }
    assert.ok(
      (gemLevel.usageMetadata.thoughtsTokenCount ?? 0) >= 180 &&
        (gemLevel.usageMetadata.thoughtsTokenCount ?? 0) <= 625,
    )

    // Header overrides SDK body (`X-Mock-Reasoning-Tokens: 500-2000` wins over `reasoning_effort: "none"`)
    const headerWins = (await (
      await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mock-reasoning-tokens': '500-2000' },
        body: JSON.stringify({
          model: 'mock-llm-v1',
          stream: false,
          reasoning_effort: 'none',
          messages: [{ role: 'user', content: 'header wins over body' }],
        }),
      })
    ).json()) as { usage: { completion_tokens_details: { reasoning_tokens: number } } }
    assert.ok(
      headerWins.usage.completion_tokens_details.reasoning_tokens >= 480 &&
        headerWins.usage.completion_tokens_details.reasoning_tokens <= 2050,
    )

    // Fail-loud 400 validation in each protocol's native error schema
    const badRange = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-reasoning-tokens': '900-500' },
      body: JSON.stringify({ model: 'mock-llm-v1', messages: [{ role: 'user', content: 'bad' }] }),
    })
    assert.equal(badRange.status, 400)
    assert.equal(((await badRange.json()) as { error: { code: string } }).error.code, 'invalid_reasoning_tokens')

    const badCeiling = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-reasoning-tokens': '999999' },
      body: JSON.stringify({ model: 'mock-llm-v1', messages: [{ role: 'user', content: 'bad' }] }),
    })
    assert.equal(badCeiling.status, 400)
    assert.equal(((await badCeiling.json()) as { type: string }).type, 'error')

    const badEffort = await fetch(`${base}/v1beta/models/mock-llm-v1:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mock-reasoning-effort': 'bogus' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'bad' }] }] }),
    })
    assert.equal(badEffort.status, 400)
    assert.equal(((await badEffort.json()) as { error: { status: string } }).error.status, 'INVALID_ARGUMENT')

    const badAnthropicBudget = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-llm-v1',
        thinking: { type: 'enabled', budget_tokens: -5 },
        messages: [{ role: 'user', content: 'bad' }],
      }),
    })
    assert.equal(badAnthropicBudget.status, 400)
  } finally {
    await srvDef.close()
  }
})


