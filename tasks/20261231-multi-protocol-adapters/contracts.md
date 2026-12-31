# Contracts: Multi-Protocol Wire Adapters (`@dinkerlay/mock-llm`)

## 1. Protocol Matrix

| Protocol ID | Generation Endpoints | Discovery / Token Endpoints | Stream Framing | Thinking / Reasoning Field | Tool Call Wire Representation | Error Envelope |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `openai-chat` | `POST /v1/chat/completions`, `POST /chat/completions` | `GET /v1/models`, `GET /models` | `data: <chunk>\n\n` + `data: [DONE]\n\n` | `delta.reasoning_content` / `message.reasoning_content` | `delta.tool_calls[].function.{name,arguments}` (string) | `{ error: { message, type, code } }` |
| `anthropic-messages` | `POST /v1/messages`, `POST /messages` | `GET /v1/models`, `POST /v1/messages/count_tokens`, `POST /messages/count_tokens` | Named `event: <type>\ndata: <json>\n\n` ending with `message_stop` | `thinking` block (`thinking_delta` + `signature_delta`) | `tool_use` block (`input_json_delta` partial_json / object `input`) | `{ type: "error", error: { type, message } }` |
| `openai-responses` | `POST /v1/responses`, `POST /responses` | `GET /v1/models` | Named `event: <type>\ndata: <json>\n\n` with monotonic `sequence_number` ending with `response.completed` | `reasoning` output item (`reasoning_summary_text.delta`) | `function_call` output item (`function_call_arguments.delta`, `call_id`, `arguments` string) | `{ error: { message, type, code } }` |
| `gemini` | `POST /v1beta/models/:model:generateContent`, `POST /v1beta/models/:model:streamGenerateContent` (+ `/v1/models/:model:*`) | `GET /v1beta/models`, `GET /v1beta/models/:model`, `POST /v1beta/models/:model:countTokens` (+ `/v1/models/:model:countTokens`) | `?alt=sse`: `data: <resp>\n\n`; default: chunked JSON array `[\n{...},\n{...}\n]` | `parts[].{ text, thought: true }` + `thoughtsTokenCount` | `parts[].functionCall.{ id, name, args }` (object) | `{ error: { code, message, status } }` |

## 2. Canonical Invariants
1. All tool-result replies across protocols normalize to `{ role: 'tool', toolCallId?, toolName?, content }` so `findLatestUserTag` and `stepIdx = toolMessages.length` behave identically across all 4 protocols.
2. `OpenAI Responses` `previous_response_id` state store enforces `maxEntries = 5_000` (LRU eviction) and `ttlMs = 30 * 60_000`; unknown/expired IDs fail loudly with HTTP `400` (`previous_response_not_found`). Aborted streams are never committed.
3. Gemini `streamGenerateContent` rejects unknown `?alt=` values (anything other than omitted, `sse`, or `json`) with HTTP `400` (`INVALID_ARGUMENT`).
4. Every protocol adapter returns `{ completionTokens, pacedTokens, streamSec, aborted }` so server telemetry (`/health` & `/metrics`) stays 100% consistent across protocols.
