# L3 Adversarial Review Report — Round 1 (`20261231-native-dsh-trace-replayer`)

- **Reviewer Role**: Independent Strong-Model L3 Adversarial Review Engineer (per `dev-rules-v2` E2/E5/E6/D7)
- **Date**: 2026-12-31
- **Audited Repos (Isolated Copies Only)**:
  - `/tmp/l3-review-copy/mock-llm`: baseline `547eaa7` → `0a508e5` (`break`) → `2b77e94` (`build`) + synced catalog `/tmp/l3-review-copy/mock-llm/data/catalog/` (1,213 traces)
  - `/tmp/l3-review-copy/dsh-server`: baseline `ed118b5` → `d4d19b3`
- **Overall Verdict**: **FAIL** (4 P0, 7 P1, 5 P2)

---

## 1. Verification Matrix (D7 ⓪–⑥ & INV-1..INV-8)

| Audit Gate / Invariant | Status | Mode | Evidence & Key Notes |
| --- | --- | --- | --- |
| **D7 ⓪ Physical Demolition** | **PASS** (1 P2 doc remnant) | （跑） | `src/trace-compiler.ts`, `src/datasets/builtin-starter.ts`, `src/datasets/registry.ts`, `scripts/sync_datasets.py`, legacy `GoldScenario`/`SyncedTaskRecord` types, and old synthetic catalogs are physically deleted (`rg` returned 0 hits in `src/`, `scripts/`, `README.md`, `Dockerfile`, `package.json`). Only `mock-llm/docker-compose.yml` comments retain v1 examples (P2-4). |
| **Existing Suites, Typecheck, Compose & C1 Pre-Fail** | **PASS** | （跑） | `mock-llm`: `pnpm run typecheck && pnpm test` → 20/20 PASS. `dsh-server`: `pnpm run typecheck && npx vitest run tests/mock-llm-headers.test.ts` → 4/4 PASS. `docker compose config` passes for `bench`, `sandbox-vm`, and `mock-llm`. Simulated `Dockerfile` build (no `tests/`) succeeds and emits `dist/src/cli.js`. Baseline `547eaa7` + `tests/native-replayer.test.ts` fails 4/4 (C1 pre-fail verified). |
| **INV-1 (O(1) Cursor & Concurrency)** | **FAIL** (coupled with INV-6) | （跑） | 48 concurrent interleaved sessions across all 4 protocols (286 calls) matched golden traces byte-for-byte (`poc-inv1-concurrency.mjs`). Fails mid-turn when a session started with `[TRACE|...]` later chains via natural follow-up (**P0-1**). |
| **INV-2 (Auxiliary / Compaction Bypass)** | **FAIL** | （跑） | Standard `title`/`compaction`/`auxiliary`/`session-title`, coding prompt with tools, and OpenAI Responses `previous_response_id` pass. Fails on real upstream DSH `LlmRequestPurposeMap` values (`timeline-report`, `auto-review`, `translation`) and no-header DSH `compaction-basic` / `title-update` prompts (**P1-1**). |
| **INV-3 (Compaction Immunity)** | **PASS** | （跑） | Shrinking `messages` mid-trace down to 1 message (`CHECKPOINT_PREAMBLE` + `<compacted-summary>`, dropping original `[TRACE|...]`) strictly advances cursor (`poc-inv2-inv3-aux-compact.mjs`). |
| **INV-4 (Native DSH `job_output` State Machine)** | **FAIL** | （跑） | Synthetic snake_case/camelCase/max-poll/parallel/undeclared checks pass, but fails against actual upstream DSH runtime behavior: trailing `<system-reminder>` from `dsh-time-context` breaks detection (**P0-2**), `bash(run_in_background: true)` `"started background job"` & `job_output` `"[status: running]"` are unhandled, and unanchored regex causes false positives (**P0-4**). |
| **INV-5 (Tool Schema Filtering, Aliasing & Path Hygiene)** | **FAIL** | （跑） | Undeclared tools are never emitted and zero-match traces degrade cleanly to `stop`, but real synced catalog fails on 654/654 `bash.workdir` container paths & 111/111 `str_replace_editor` calls (**P0-3**), >256 KiB arg ceiling is bypassable (**P1-2**), Windows/null-byte/`/tmp` paths fail (**P1-3**), and `memmate-tools` has 0% tool survival (**P1-7**). |
| **INV-6 (Multi-Turn Session Chaining)** | **FAIL** | （跑） | Stale Turn 1 `[TRACE|...]` tag hijacks Turn 2 on tool result (**P0-1**); real DSH trailing `<system-reminder>` blocks Turn 2 chaining (**P0-2**); real DSH idle compaction checkpoint & background-job settlement notices falsely trigger chaining (**P1-6**). |
| **INV-7 (Real Catalog, Traffic-Mix & Bounded LRU+TTL)** | **FAIL** | （跑） | All 1,213 traces pass schema/JSON validation; 1,000 weighted draws match 7-category weights within ±1.2% (`writing-content` = 15.1%); LRU+TTL evicts expired before live and bounds `activeSessions <= maxSessions`. Fails on 7 colliding `widesearch-swarm-dsh` IDs (**P1-4**), `memmate-tools` 0% survival (**P1-7**), and programmatic `NaN` config disabling eviction (**P2-1**). |
| **INV-8 (`dsh-server` Cross-Repo Hook & Upstream Contract)** | **FAIL** | （跑） | Verified against compiled `@deepseek-ai/cordis` + `@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1993-2006, 3320`: waterfall signature and mutation contract match, zero leakage to non-mock providers or when `DSH_MOCK_LLM_URL` unset. Fails on non-ISO-8859-1 Unicode crashing `Headers.set` with `TypeError` (**P1-5**); minor `baseURL` check gap (**P1-5**) and `maxTokens > contextWindow` (**P2-2**). |

---

## 2. Detailed Findings

### P0 Findings (Release Blockers)

#### P0-1（跑）Stale Turn 1 `[TRACE|...]` Tag Hijacks & Rewinds Session Mid-Turn After Natural Follow-Up Chaining (INV-6 / INV-1)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:97-111`, `src/session-store.ts:554-587`
- **Root Cause**:
  1. Turn 1 starts on `x-session-id` with an explicit tag `[TRACE|traceA|r1]` and runs to `state.completed = true` (`state.trace = traceA`, `state.boundTagRunId = 'r1'`).
  2. On Turn 2, the user sends a natural follow-up without a `[TRACE|...]` tag. `extractExplicitTag(canonical.messages)` scans all historical user messages backwards and still returns Turn 1's `{ traceId: 'traceA', runId: 'r1' }`. Because `traceId === state.trace.id && runId === state.boundTagRunId`, Case 2 is skipped and Case 3 (`state.completed && isFreshUserFollowUp`) chains to `traceB`, emitting `traceB` step 0 (`tool_calls`) and setting `state.trace = traceB`, `state.stepCursor = 1`, `state.completed = false`.
  3. On Turn 2 Call #2 (when the tool result for `traceB` step 0 returns), `extractExplicitTag` STILL returns Turn 1's `{ traceId: 'traceA', runId: 'r1' }`. Now `explicitTag.traceId ('traceA') !== state.trace.id ('traceB')` evaluates `true` in Case 2 (`src/session-store.ts:555-557`), **hijacking the active session**, incrementing `sessionChainsTotal`, resetting `state.trace = traceA` and `state.stepCursor = 0`, and replaying `traceA` step 0 again!
- **Observed Repro Output**: `Turn 1 ran [TRACE|starter:coding-terminal:cache-resolver|r1] to stop; Turn 2 natural follow-up chained (chains=2); then Turn 2 tool-result call RE-MATCHED old Turn 1 tag, INCREMENTED chains to 3, and HIJACKED/REWOUND back to step 0 (t2s1Args===turn1Step0Args: true)`.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Recommended Fix**: Track the last consumed `(traceId, runId)` (or `(messageIndex, traceId, runId)`) separately from `state.trace.id` (e.g. `lastConsumedTagKey = `${explicitTag.traceId}|${explicitTag.runId}``), and only enter Case 2 when a **new, never-consumed** explicit tag appears (or only parse explicit tags from user messages arriving *after* the last assistant message).

---

#### P0-2（跑）Real Upstream DSH Trailing `<system-reminder>` Appended by `dsh-time-context` / `dsh-latest-reminder` Breaks BOTH INV-4 (`job_output`) AND INV-6 (Multi-Turn Chaining)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:182-194` (`detectPendingBackgroundJobId`), `src/session-store.ts:328-332` (`isFreshUserFollowUp`)
- **Upstream Contract Verified**:
  - `@deepseek-ai/dsh-web-app/presets/standard.patch.yml:21-22` enables `@deepseek-ai/dsh-time-context` in the default `standard` preset (and `chat.patch.yml:21-22` enables `@deepseek-ai/dsh-latest-reminder`).
  - `@deepseek-ai/dsh-time-context/lib/index.js:257-270` and `@deepseek-ai/dsh-latest-reminder/lib/index.js:158-160` append `{ role: 'user', content: '<system-reminder>\n...\n</system-reminder>' }` as the **final message** of `messages` on `agent/pre-step`.
- **Root Cause & Impact**:
  1. **Breaks INV-4**: After a tool moves to background, real DSH sends `[..., assistant, tool("[still running after ...; moved to background job bg-1]"), user("<system-reminder>...</system-reminder>")]`. `detectPendingBackgroundJobId` immediately hits `if (m.role !== 'tool') break` at the trailing `<system-reminder>`, returns `null`, and advances to the next trace step (`write`) instead of emitting `job_output`.
  2. **Breaks INV-6**: On Turn 2 follow-up, real DSH sends `[..., assistant(Turn 1 stop), user("Turn 2 prompt"), user("<system-reminder>...</system-reminder>")]`. `isFreshUserFollowUp` only checks `messages[messages.length - 1]`, sees `<system-reminder>`, returns `false`, fails to chain (`sessionChainsTotal` unchanged), and repeats Turn 1's final stop message!
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv4-job-output.mjs` and `/tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Commands**:
  - `node /tmp/l3-review-copy/poc/poc-inv4-job-output.mjs`
  - `node /tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Recommended Fix**: In both `detectPendingBackgroundJobId` and `isFreshUserFollowUp`, skip trailing system-injected `user` messages (`SYSTEM_INJECTED_USER_RE.test(m.content.trim())`) before inspecting the trailing `tool` results / latest genuine `user` message (stopping if an `assistant` or `tool` message is encountered when checking `isFreshUserFollowUp`).

---

#### P0-3（跑）Real Synced Catalog Tool Compatibility Failures: 654/654 `bash.workdir` Container Paths Unnormalized & 111/111 Real `str_replace_editor` Calls Emit Schema-Invalid `edit` Arguments (INV-5)
- **Location**:
  - `/tmp/l3-review-copy/mock-llm/src/session-store.ts:45-71` (`FILE_TOOL_NAMES`, `PATH_ARG_KEYS`)
  - `/tmp/l3-review-copy/mock-llm/src/session-store.ts:73-90, 259-275` (`TOOL_SEMANTIC_ALIASES`, `adaptStepToolCalls`)
  - `/tmp/l3-review-copy/mock-llm/src/protocols/pacer.ts:165-194` (`adaptToolCallArgs`)
- **Empirical Findings Across Synced 1,213-Trace Catalog**:
  1. **`bash.workdir` (654/654 container-absolute)**: Every single one of the 654 `bash` tool calls with `workdir` in the real catalog uses container-absolute paths (`/tmp_workspace`: 563, `/mnt/jfs-00/...`: 33, `/tmp_workspace/sam3`: 17, `/workspace/www`: 13, `/workspace`: 9, `/tmp`: 3). Because `'bash'` is not in `FILE_TOOL_NAMES` and `'workdir'` is not in `PATH_ARG_KEYS`, `mock-llm` emits raw `/tmp_workspace/...`, which DSH's `@deepseek-ai/dsh-tool-bash/lib/index.js:285` rejects as missing `workdir` inside the user sandbox.
  2. **`str_replace_editor` (111/111 real calls in `tb21-dsh` + `finding-the-right-fit-dsh`)**: Real calls have `command: "str_replace"` (102), `command: "view"` (5), `command: "create"` (4) using `old_str`/`new_str`/`file_text` keys. `adaptStepToolCalls` maps ALL of them to `edit` and `adaptToolCallArgs` only recognizes `old_string`/`new_string`, emitting invalid args like `{"command":"str_replace","old_str":"foo","new_str":"bar","file_path":"parallel_linear.py"}` (missing required `old_string`/`new_string` on DSH `tool-fs`, leaking `command`, and mapping `view`/`create` to `edit` instead of `read`/`write`). Also 4 real `edit` calls in the catalog use `old_str`/`new_str`.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs`
- **Recommended Fix**:
  - Add `'workdir'` to `PATH_ARG_KEYS` and normalize `workdir`/`cwd` on `bash` (and shell aliases) when `normalizeContainerPaths` is enabled.
  - Dispatch `str_replace_editor` / `str_replace_based_edit_tool` by `parsedObj.command`: `view` → `read` (`view_range` → `offset`/`limit`), `create` → `write` (`file_text` → `content`), `str_replace` → `edit` (`old_str` → `old_string`, `new_str` → `new_string`), stripping `command` and adapting `old_str`/`new_str` in `adaptToolCallArgs`.

---

#### P0-4（跑）`job_output` State Machine Mismatches Real Upstream `@deepseek-ai/dsh-tool-bash` & `@deepseek-ai/dsh-tool-jobs` Output + False-Positive Regex Trigger (INV-4)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:36-37` (`BG_JOB_RE`), `src/session-store.ts:182-194`, `src/session-store.ts:598-623`
- **Root Cause & Upstream Verification**:
  1. **Misses `started background job <id>`**: 784 `bash` calls in the synced catalog pass `run_in_background: true`. Real `@deepseek-ai/dsh-tool-bash/lib/index.js:1104` renders `started background job ${value.jobId}`, which `BG_JOB_RE` does not match.
  2. **Breaks on multi-poll `job_output` timeout**: When `job_output({ job_id, wait: true, timeout_ms })` times out while the job is still running, real `@deepseek-ai/dsh-tool-jobs/lib/index.js:46, 408` renders `(no new output)\n[status: running]` (NOT `moved to background job ...`). Because `SessionCursorStore` does not remember `activeJobId` across polls or detect `[status: running]`, poll #2 never fires and the cursor prematurely advances.
  3. **False-positive unanchored fallback**: The second branch `|moved to background job\s+([a-zA-Z0-9._:-]+)` in `BG_JOB_RE` triggers on ordinary `read`/`grep`/`bash` tool output mentioning that English phrase (e.g. reading docs/tests or even a completed job echoing `"moved to background job automatically.\n[status: completed]"`), emitting bogus `job_output({"job_id":"automatically."})`.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv4-job-output.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv4-job-output.mjs`
- **Recommended Fix**:
  - Anchor `BG_JOB_RE` strictly to real DSH markers: `/\[still running after [^\]]*?;\s*moved to background job\s+([a-zA-Z0-9._:-]+)\]|^started background job\s+([a-zA-Z0-9._:-]+)$/im`, and skip messages ending in terminal status `[status: completed|failed|killed]`.
  - Store `pendingJobId: string | null` on `SessionState`; when the trailing tool result for our `job_output` call contains `[status: running]` or `[status: stopping]` (and `jobWaitPollsForStep < maxJobWaitPolls`), continue polling `state.pendingJobId`; clear `state.pendingJobId` once `[status: completed|failed|killed]` or poll limit is reached.

---

### P1 Findings (Important Functional / Safety / Contract Defects)

#### P1-1（跑）`detectAuxiliaryRequest` Misses Real Upstream DSH `LlmRequestPurposeMap` Values & Prompt-Based DSH Compaction / Title-Update Calls (INV-2)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:128-177`
- **Root Cause**:
  1. Per `@deepseek-ai/dsh-llm/lib/types/types.d.ts:548-595`, DSH leaves `options.purpose` unset on ordinary conversation requests and sets it ONLY for auxiliary purposes. Installed DSH packages declare `LlmRequestPurposeMap` keys `'session-title'`, `'compaction'`, `'timeline-report'` (which attaches `sessionId` at `dsh-timeline/lib/index.js:1973`), `'auto-review'`, and `'translation'`. Sending `x-dsh-purpose: timeline-report | auto-review | translation` is NOT bypassed and advances/corrupts the session cursor.
  2. When `x-dsh-purpose` is absent, real `@deepseek-ai/dsh-compaction-basic/lib/index.js:592-684` sends `tools[]` non-empty and places `"You are performing a CONTEXT CHECKPOINT COMPACTION..."` in the **final `user` message** (not `system`). Also `@deepseek-ai/dsh-session-title-all-prompts-llm/lib/index.js:59` sends `"Update the session title from this JSON object:"`. Neither is caught by the prompt fallback.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv2-inv3-aux-compact.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv2-inv3-aux-compact.mjs`
- **Recommended Fix**:
  - Treat any non-empty `x-dsh-purpose` NOT in an explicit main-conversation allowlist (`agent`, `main`, `primary`, `chat`, `conversation`, `subagent`) as `'auxiliary'` (while keeping `title` / `compact|summar` classification for tailored text).
  - Match the exact DSH compaction directive `/^You are performing a CONTEXT CHECKPOINT COMPACTION\b/m` on the latest user message (even when `tools.length > 0`) and `/^(?:generate|update) the session title from this json (?:array|object)/im` for title updates.

---

#### P1-2（跑）Oversized Tool Args Ceiling (`MAX_TOOL_ARGS_BYTES = 256 KiB` / `MAX_ARG_CHARS = 128_000`) Bypassed by Multi-Key, Nested, or Escaped Payloads (INV-5)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:276-283` and `/tmp/l3-review-copy/mock-llm/scripts/sync_dsh_traces.py:155-160`
- **Root Cause**: Both implementations only truncate top-level `string` fields exceeding 65,536 characters (UTF-16 code units in TS) once, without verifying the re-serialized byte length:
  - 6 keys × 50,000 ASCII chars → `300,069` bytes (`> 262,144`) untouched.
  - Nested `{ nested: { data: 'B'.repeat(350_000) } }` → `350,057` bytes untouched.
  - Single string of 100,000 `\x00` chars truncated to 65,536 → JSON-escaped `\u0000` × 65,536 = `393,266` bytes (`> 262,144`).
  - Same bypass in `sync_dsh_traces.py:155-160` (`200,040` and `200,025` > `128,000`).
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs`, `/tmp/l3-review-copy/poc/poc-ingestor-audit.py`
- **Commands**: `node /tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs` and `python3 /tmp/l3-review-copy/poc/poc-ingestor-audit.py`
- **Recommended Fix**: Recursively bound strings/arrays/objects and enforce a hard byte-length re-check loop (shrinking string budgets proportionally / dropping oversized non-essential fields until `Buffer.byteLength(serialized, 'utf8') <= MAX_TOOL_ARGS_BYTES`, always returning valid JSON).

---

#### P1-3（跑）`normalizeWorkspacePath` Fails to Sanitize Windows Backslashes, Drive Prefixes, Null Bytes, and Bare `/tmp` (INV-5)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:220-241`
- **Observed Output**:
  - `normalizeWorkspacePath("..\\..\\etc\\passwd")` → `"..\\..\\etc\\passwd"` (traversal intact)
  - `normalizeWorkspacePath("C:\\Users\\foo\\secret.txt")` → `"C:\\Users\\foo\\secret.txt"` (drive prefix & backslashes intact)
  - `normalizeWorkspacePath("/app/foo\u0000bar.txt")` → `"foo\u0000bar.txt"` (null byte preserved)
  - `normalizeWorkspacePath("/tmp")` → `"tmp"` (inconsistent with `"/tmp/x"` → `".tmp/x"`, and `/tmp` appears 3 times in real catalog `bash.workdir`)
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs`
- **Recommended Fix**: Strip `\0`, convert `\\` to `/`, strip Windows drive prefixes (`^[a-zA-Z]:/`), handle `/tmp` exact match (`next === '/tmp'` → `'.tmp'`), then `path.posix.normalize` and strip empty/`.`/`..` segments.

---

#### P1-4（跑）Duplicate Trace IDs in `widesearch-swarm-dsh.jsonl.gz` Drop 7 of 92 Traces from `catalog.byId` (INV-7)
- **Location**: `/tmp/l3-review-copy/mock-llm/scripts/sync_dsh_traces.py:458-462` and `/tmp/l3-review-copy/mock-llm/data/catalog/widesearch-swarm-dsh.jsonl.gz`
- **Root Cause**: `sess_uuid = parts[2][:8]` slices directory names like `session-aaaa1111-...` to literal `"session-"`, causing 11 traces across `ws_en_001_0`..`ws_en_004_0` to collide into 4 duplicate IDs. As a result, `catalog.traces.length === 1213` while `catalog.byId.size === 1206`, making 7 traces unaddressable by `[TRACE|<id>|...]`.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs` and `/tmp/l3-review-copy/poc/poc-ingestor-audit.py`
- **Commands**: `node /tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs` and `python3 /tmp/l3-review-copy/poc/poc-ingestor-audit.py`
- **Recommended Fix**: Strip any `session-` prefix (or hash the full zip entry path `hashlib.sha1(p.encode()).hexdigest()[:10]`) when constructing `widesearch` trace IDs, assert uniqueness of `tr["id"]` in `write_dataset_catalog`, and re-sync `widesearch-swarm-dsh.jsonl.gz`.

---

#### P1-5（跑）`dsh-server` `sanitizeHeaderValue` Allows Non-ISO-8859-1 Characters (`> 0xFF`), Throwing `Headers.set` `TypeError` (`REQUEST_HEADERS`) + Missing `baseURL` Defense-in-Depth Check (INV-8)
- **Location**: `/tmp/l3-review-copy/dsh-server/packages/server-plugin/src/llm-byok-bridge.ts:793-819`
- **Root Cause**:
  1. `sanitizeHeaderValue` only replaces `[\r\n\u0000-\u001f\u007f]+`, leaving code points `> 0xFF` intact. Web Fetch `Headers.set()` requires ByteString (all code points `<= 0xFF`), so any non-ASCII Unicode (e.g. CJK `sess_测试_1`, emoji `title_🚀`) throws `TypeError: Cannot convert argument to a ByteString...`. In `@deepseek-ai/dsh-llm-pi-ai/lib/index.js:2007-2009`, this fails the entire LLM request with `LlmError(..., "REQUEST_HEADERS")` before inference I/O.
  2. Line 812 checks `benchMockUrl && request?.provider === 'openai-compatible'` without checking `request.baseURL` (which `dsh-llm-pi-ai` passes in `PiAiRequestHeaderContext` at `lib/index.js:2000`). Checking normalized `request.baseURL` matches `benchMockUrl` (when `request.baseURL` is present) guarantees zero leakage even if `openai-compatible` is ever routed elsewhere.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv8-dsh-server.test.ts`
- **Command**: `npx --prefix /tmp/l3-review-copy/dsh-server vitest run --config /tmp/l3-review-copy/poc/vitest-poc.config.ts`
- **Recommended Fix**: Strip/replace non-printable-ASCII chars `[^\x20-\x7e]+` in `sanitizeHeaderValue` (or restrict to `[\x21-\x7e]`), and verify `!request.baseURL || request.baseURL.replace(/\/+$/, '') === benchMockUrl.replace(/\/+$/, '')`.

---

#### P1-6（跑）`SYSTEM_INJECTED_USER_RE` Misses Real DSH Idle Compaction Checkpoints (`CHECKPOINT_PREAMBLE`) & Idle Background-Job Settlement Notices, Causing False Chaining (INV-6)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:39-40, 328-332`
- **Root Cause**:
  1. Real `@deepseek-ai/dsh-compaction-basic/lib/index.js:627, 712` wraps summaries with `CHECKPOINT_PREAMBLE` (`"This is an automatically generated checkpoint condensing an earlier span..."`) BEFORE `<compacted-summary>`, so `^<compacted-summary>` does NOT match.
  2. Real `@deepseek-ai/dsh-tool-jobs/lib/index.js:182-200, 324` injects user-role notices starting with `"background job <id> (...) finished [status: ...]"` or `"background job ended; use job_list for id."`.
  3. On an idle/completed session, either message causes `isFreshUserFollowUp` to return `true` and falsely chain a brand-new trace.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv6-chaining.mjs`
- **Recommended Fix**: Expand `SYSTEM_INJECTED_USER_RE` to recognize `^This is an automatically generated checkpoint\b`, `<compacted-summary>`, and `^background job (?:[a-zA-Z0-9._:-]+ \([^)]+\) finished|ended; use job_list)`.

---

#### P1-7（跑）`memmate-tools` (108/148 = 73% of `tool-orchestration` Category) Has 0% Tool Survival Under Standard DSH Tools (INV-5 / INV-7)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:73-90` (`TOOL_SEMANTIC_ALIASES`) & `/tmp/l3-review-copy/mock-llm/data/catalog/memmate-tools.jsonl.gz`
- **Root Cause**: All 108 traces in `memmate-tools` (Toolathon) exclusively call namespaced MCP/Toolathon tools (`local-python-execute`: 793, `terminal-run_command`: 392, `filesystem-read_file`: 102, `filesystem-write_file`, `filesystem-directory_tree`: 95, `fetch-fetch_txt`: 178, etc.). Because none of these names appear in `TOOL_SEMANTIC_ALIASES`, replaying 15/15 `memmate-tools` traces against standard DSH tools filters out 100% of tool calls and terminates on Round 1 (`avgRounds=1.0`, `totalTCs=0`). With `tool-orchestration` weighted at 12%, ~8.8% of default balanced load silently degrades to 1-round text responses.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs`
- **Recommended Fix**: Add safe semantic aliases (and arg adapters) for common namespaced DSH-compatible tools (`terminal-run_command` → `bash`, `filesystem-read_file` → `read`, `filesystem-write_file` → `write`, `filesystem-edit_file` → `edit`, `filesystem-search_files` → `grep`, `filesystem-directory_tree`/`filesystem-list_directory` → `glob`, `fetch-fetch_txt` → `web_fetch`), OR filter `drawWeightedTrace({ requireTools: true })` against tools compatible with the caller's `canonical.tools`!

---

### P2 Findings (Minor / Hardening / Hygiene)

#### P2-1（跑）`SessionCursorStore` Constructor Does Not Guard Against `NaN` / Non-Finite Config Values
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:395-397`
- **Root Cause**: `Math.max(16, Math.floor(config.maxSessions ?? DEFAULT_MAX_SESSIONS))` produces `NaN` if a programmatic caller passes `NaN` (similarly for `ttlMs` and `maxJobWaitPolls`), silently disabling LRU eviction (`size >= NaN` is `false`), TTL expiration, and `job_output` polling.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs`
- **Command**: `node /tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs`
- **Recommended Fix**: Validate with `Number.isFinite(...)` before `Math.max(..., Math.floor(...))`, falling back to defaults or throwing `RangeError`.

---

#### P2-2（跑）`dsh-server` `resolveMockLlmModelConfig` Permits `maxTokens > contextWindow`
- **Location**: `/tmp/l3-review-copy/dsh-server/apps/worker/src/user-host-manager.ts:239-251`
- **Root Cause**: `DSH_MOCK_LLM_CONTEXT_WINDOW=16384` with unset `DSH_MOCK_LLM_MAX_TOKENS` returns `{ contextWindow: 16384, maxTokens: 32768 }`.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-inv8-dsh-server.test.ts`
- **Command**: `npx --prefix /tmp/l3-review-copy/dsh-server vitest run --config /tmp/l3-review-copy/poc/vitest-poc.config.ts`
- **Recommended Fix**: Clamp `maxTokens = Math.min(maxTokens, Math.floor(contextWindow / 2))` (or `Math.min(maxTokens, contextWindow)`).

---

#### P2-3（跑/读）`scripts/sync_dsh_traces.py` Minor Ingestor Bugs (`deduplicate_by_task`, Multi-Paragraph `<system-reminder>`, Fixed `.tmp` Name)
- **Location**: `/tmp/l3-review-copy/mock-llm/scripts/sync_dsh_traces.py:250`, `627-635`, `648`, `764`
- **Details**:
  1. （跑）`deduplicate_by_task` docstring states `"(most steps, then most tools)"`, but line 633 only compares `len(tr["steps"])` and fails to tie-break on tool call count.
  2. （跑）`extract_steps_from_dsh_events:250` splits on `\n\n` and only drops chunks starting with `<system-reminder>`, leaking later paragraphs inside `<system-reminder>...\n\n...</system-reminder>` into `initialPrompt`.
  3. （读）Lines 648 & 764 use fixed temp names (`.{rel_file}.tmp`, `.manifest.json.tmp`) instead of unique PID/UUID temp names (`tempfile.NamedTemporaryFile(dir=catalog_dir, delete=False)`), risking clobbering on concurrent runs.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-ingestor-audit.py`
- **Command**: `python3 /tmp/l3-review-copy/poc/poc-ingestor-audit.py`

---

#### P2-4（读）Stale v1 Comments & Reasoning Default in `mock-llm/docker-compose.yml`
- **Location**: `/tmp/l3-review-copy/mock-llm/docker-compose.yml:16, 21-23`
- **Details**: Default `MOCK_LLM_REASONING_EFFORT` is still `short` (instead of `recorded` as in `Dockerfile` and `dsh-server` compose files), and commented examples still reference deleted v1 datasets/categories (`convfinqa`, `scicode`, `swe-repo`, `finance`).

---

#### P2-5（读）Intermediate Non-Tool Steps (`toolCalls: []`) Prematurely Set `state.completed = true`
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:665-684`
- **Details**: 132 of 1,213 real synced traces contain intermediate assistant steps with `toolCalls: []` (recorded multi-turn sessions). Line 673 sets `state.completed = true` unconditionally on any pure-text step, abandoning the remaining recorded steps of that trace on subsequent user turns instead of continuing until `idx === totalSteps - 1`.

---

## 3. PoC Script Index (`/tmp/l3-review-copy/poc/`)
- `/tmp/l3-review-copy/poc/poc-inv1-concurrency.mjs` — 48 concurrent 4-protocol sessions
- `/tmp/l3-review-copy/poc/poc-inv2-inv3-aux-compact.mjs` — INV-2 auxiliary/compaction bypass & INV-3 compaction immunity
- `/tmp/l3-review-copy/poc/poc-inv4-job-output.mjs` — INV-4 native DSH `job_output` state machine & real-DSH probes
- `/tmp/l3-review-copy/poc/poc-inv5-tools-paths-args.mjs` — INV-5 tool filtering, aliasing, path hygiene & >256 KiB arg bounds
- `/tmp/l3-review-copy/poc/poc-inv6-chaining.mjs` — INV-6 multi-turn chaining, tag-hijack & real-DSH reminder/checkpoint/job-notice probes
- `/tmp/l3-review-copy/poc/poc-inv7-catalog-lru.mjs` — INV-7 1,213-trace catalog audit, 1,000 weighted draws, 9-dataset replay & LRU+TTL
- `/tmp/l3-review-copy/poc/poc-inv8-dsh-server.test.ts` (+ `vitest-poc.config.ts`) — INV-8 `dsh-server` real Cordis waterfall & config probes
- `/tmp/l3-review-copy/poc/poc-ingestor-audit.py` — `scripts/sync_dsh_traces.py` ingestor audit
