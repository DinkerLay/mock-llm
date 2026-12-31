# L3 Adversarial Review Report — Round 2 (`20261231-native-dsh-trace-replayer`)

- **Reviewer Role**: Independent Strong-Model L3 Adversarial Review Engineer (per `dev-rules-v2` E2/E5/E6/D7)
- **Date**: 2026-12-31
- **Audited Commits (Isolated Copies Only)**:
  - `/tmp/l3-review-copy/mock-llm`: `2b77e94` → `4db5618` (+ re-synced `data/catalog/widesearch-swarm-dsh.jsonl.gz` & `manifest.json`)
  - `/tmp/l3-review-copy/dsh-server`: `d4d19b3` → `ded9eaf`
- **Overall Verdict**: **FAIL** (**0 P0 / 3 P1 / 0 P2**)
  - `dsh-server`: **PASS** (0 P0 / 0 P1 / 0 P2)
  - `mock-llm`: **FAIL** (0 P0 / 3 P1 / 0 P2 — 3 surgical edge-case defects in `src/session-store.ts` uncovered by Round-2 adversarial probing against real upstream DSH wire formats & worst-case event-loop perf)

---

## 1. Round-1 Finding Closure Audit (16/16 Verified Fixed)

| Round-1 ID | Verification | Mode | Evidence |
| --- | --- | --- | --- |
| **P0-1** (Stale Turn-1 tag hijack) | **CLOSED** | （跑） | `poc-inv6-chaining.mjs` → 0 findings; `consumedTagKeys` prevents stale Turn-1 tag re-match. |
| **P0-2** (Trailing `<system-reminder>` breaking INV-4 & INV-6) | **CLOSED** | （跑） | `poc-inv4-job-output.mjs` & `poc-inv6-chaining.mjs` → 0 findings. |
| **P0-3** (`bash.workdir` & real `str_replace_editor`) | **CLOSED** | （跑） | `poc-inv5-tools-paths-args.mjs` & `poc-round2-adversarial.mjs` Probe 6 → 0 findings (`view`/`create`/`str_replace`/`undo_edit`, `view_range: [10, -1]`, direct `str_replace_editor` declaration all verified). |
| **P0-4** (`started background job`, multi-poll `[status: running]`, prose false positive) | **CLOSED** (refined by R2-P1-1) | （跑） | `poc-inv4-job-output.mjs` → 0 findings; however Round-2 probing revealed `, detail` suffix gap (see **R2-P1-1**). |
| **P1-1** (Upstream DSH `LlmRequestPurposeMap` & no-header compaction/title prompts) | **CLOSED** | （跑） | `poc-inv2-inv3-aux-compact.mjs` → 0 findings (`timeline-report`, `auto-review`, `translation`, `CONTEXT CHECKPOINT COMPACTION` w/ tools, `Update the session title...`). |
| **P1-2** (256 KiB / 128k oversized tool args bypass) | **CLOSED** | （跑） | `poc-inv5-tools-paths-args.mjs`, `poc-round2-adversarial.mjs` Probe 5 (600 emoji keys, 3-ary depth-8 tree, `__proto__`), & `poc-round2-ingestor.py` → all strictly bounded & valid JSON. |
| **P1-3** (Windows backslashes, drive prefix, `\0`, bare `/tmp`) | **CLOSED** | （跑） | `poc-inv5-tools-paths-args.mjs` → 0 findings. |
| **P1-4** (`widesearch-swarm-dsh` duplicate trace IDs) | **CLOSED** | （跑） | `poc-inv7-catalog-lru.mjs` (`traces.length=1213, byId.size=1213`) & `poc-round2-ingestor.py` (92/92 unique + duplicate rejection test). |
| **P1-5** (`dsh-server` Unicode ByteString crash & `baseURL` guard) | **CLOSED** | （跑） | `poc-inv8-dsh-server.test.ts` → 0 findings; real Cordis waterfall & `dsh-server` tests 4/4 PASS. |
| **P1-6** (Compaction checkpoint & idle job notice false chaining) | **CLOSED** (refined by R2-P1-2) | （跑） | `poc-inv6-chaining.mjs` → 0 findings; however Round-2 probing revealed parens-in-command & truncated notice gap (see **R2-P1-2**). |
| **P1-7** (`memmate-tools` 0% tool survival) | **CLOSED** | （跑） | `poc-inv7-catalog-lru.mjs` (`memmate-tools` rose from `0/15` to `13/15` multi-step replays, `avgRounds=18.9, totalTCs=269`) & `poc-round2-adversarial.mjs` Probe 4 (`zeroToolFirstSteps=0/1000`, all 7 categories within ±4%). |
| **P2-1** (`SessionCursorStore` `NaN` config guard) | **CLOSED** | （跑） | `poc-inv7-catalog-lru.mjs` & `tests/native-replayer.test.ts` confirm `RangeError` thrown on `NaN`/`Infinity`/`< min`. |
| **P2-2** (`resolveMockLlmModelConfig` `maxTokens > contextWindow`) | **CLOSED** | （跑） | `poc-inv8-dsh-server.test.ts` → 0 findings (clamped to `Math.floor(contextWindow / 2)`). |
| **P2-3** (`sync_dsh_traces.py` tie-break, multi-para `<system-reminder>`, `mkstemp`) | **CLOSED** | （跑/读） | `poc-round2-ingestor.py` → 0 findings; `tempfile.mkstemp` + `unlink` cleanup verified in diff. |
| **P2-4** (`mock-llm/docker-compose.yml` stale v1 comments & `short`) | **CLOSED** | （读） | Diff verified: default `recorded` and v2 dataset/category examples. |
| **P2-5** (Intermediate pure-text step premature `completed = true`) | **CLOSED** | （跑） | `tests/native-replayer.test.ts` test #24 PASS; verified lines 1011-1018 of `src/session-store.ts`. |

---

## 2. Build & Existing Test Suites

- **`/tmp/l3-review-copy/mock-llm`（跑）**: `pnpm run typecheck && pnpm test` → **24/24 PASS** (exit 0).
- **`/tmp/l3-review-copy/dsh-server`（跑）**: `pnpm run build && pnpm run typecheck && npx vitest run tests/mock-llm-headers.test.ts` → **4/4 PASS** (exit 0).
- **All 8 Round-1 PoCs Re-Run（跑）**:
  - `poc-inv1-concurrency.mjs`: PASS
  - `poc-inv2-inv3-aux-compact.mjs`: 0 findings
  - `poc-inv4-job-output.mjs`: 0 findings
  - `poc-inv5-tools-paths-args.mjs`: 0 findings
  - `poc-inv6-chaining.mjs`: 0 findings
  - `poc-inv7-catalog-lru.mjs`: `1213/1213` unique IDs, `memmate-tools` active (`avgRounds=18.9`), `NaN` constructor throws `RangeError` as expected
  - `poc-inv8-dsh-server.test.ts`: 0 findings
  - `poc-round2-ingestor.py`: 0 findings

---

## 3. New Round-2 Adversarial Findings (0 P0, 3 P1, 0 P2)

### R2-P1-1（跑）`JOB_RUNNING_STATUS_RE` & `JOB_TERMINAL_STATUS_RE` Miss Real Upstream DSH `[status: <state>, <detail>]` Lines (INV-4)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:43-44`, `src/session-store.ts:254-269`
- **Upstream Contract Verified**:
  - `@deepseek-ai/dsh-tool-bash/lib/index.js:44-52` (`processOutcome`) **always** populates `detail` on settled bash background jobs (`detail: "exit code: ${exitCode}"` for `completed`, `detail: "signal: ${signal}"` for `killed`).
  - `@deepseek-ai/dsh-tool-jobs/lib/index.js:45-47, 455` (`statusLine`) renders `` `[status: ${snapshot.status}, ${snapshot.detail}]` `` whenever `detail` is defined — producing `[status: completed, exit code: 0]`, `[status: killed, signal: SIGTERM]`, and `[status: running, user steered]`.
- **Root Cause**:
  ```ts
  const JOB_RUNNING_STATUS_RE = /\[status:\s*(?:running|stopping)\]/i
  const JOB_TERMINAL_STATUS_RE = /\[status:\s*(?:completed|failed|killed|exited|cancelled|error)\]/i
  ```
  Both regexes require `]` immediately after the status word with no `, <detail>` tolerance:
  1. `[status: running, user steered]` fails `JOB_RUNNING_STATUS_RE` → `detectPendingBackgroundJob` returns `jobId: null` instead of continuing to poll `"job_42"`.
  2. `[status: completed, exit code: 0]` and `[status: killed, signal: SIGTERM]` fail `JOB_TERMINAL_STATUS_RE` (`sawTerminalStatus: false`) → if the settled job's stdout happened to echo `started background job ...` or `[still running ...; moved to background job ...]`, `mock-llm` falsely re-triggers `job_output` on an already-finished job!
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-round2-adversarial.mjs` (Probe 1)
- **Command**: `node /tmp/l3-review-copy/poc/poc-round2-adversarial.mjs`
- **Recommended Fix**:
  ```ts
  const JOB_RUNNING_STATUS_RE = /\[status:\s*(?:running|stopping)(?:\s*,[^\]]*)?\]/i
  const JOB_TERMINAL_STATUS_RE = /\[status:\s*(?:completed|failed|killed|exited|cancelled|error)(?:\s*,[^\]]*)?\]/i
  ```

---

### R2-P1-2（跑）`SYSTEM_INJECTED_USER_RE` Misses Real DSH Idle Background-Job Settlement Notices Whose Command Contains `)` or Is Truncated (INV-6)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:59-60`, `src/session-store.ts:141-145, 629-639`
- **Upstream Contract Verified**:
  - `@deepseek-ai/dsh-tool-jobs/lib/index.js:167-186` renders `background job ${job.id} (${job.kind}: ${label}) finished [status: completed, exit code: 0]...`. Any command label containing `)` (e.g., `python3 -c "print(1)"`, `echo $(pwd)`, `fn()`) breaks `[^)]*\)\s*finished`.
  - `@deepseek-ai/dsh-tool-jobs/lib/index.js:195-199` (`fitCompletionNotice`) renders truncated notices as `background job ${job.id}\n[notice truncated]\nDone; job_output.` and `background job ${job.id}\nDone; job_output.`.
- **Observed Impact**: All 4 real DSH notice formats return `isSystemInjectedUserMessage(...) === false`, causing an idle completed session to **falsely chain a brand-new trace** (`sessionChainsTotal` incremented `0 -> 1` in E2E HTTP test).
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-round2-adversarial.mjs` (Probe 2)
- **Command**: `node /tmp/l3-review-copy/poc/poc-round2-adversarial.mjs`
- **Recommended Fix**: Match `background job\s+(?:[a-zA-Z0-9._:-]+(?:\s+\([^\n]+\)\s+finished\s+\[status:|\n(?:\[notice truncated\]\n)?Done;\s*job_output\.)|ended;\s*use job_list\b)` in `SYSTEM_INJECTED_USER_RE`.

---

### R2-P1-3（跑）`traceHasCompatibleTools` Performs Unnecessary O(Total Tool Calls) `JSON.parse` Across All 1,213 Traces Under Unmatched Toolsets (~210 ms Synchronous Event-Loop Stall per Request, INV-1 / INV-5)
- **Location**: `/tmp/l3-review-copy/mock-llm/src/session-store.ts:535-546`, `src/session-store.ts:420-530`
- **Root Cause**:
  `traceHasCompatibleTools(trace, declaredTools)` iterates every `step` and every `tc` of a trace, calling `resolveAndTransformToolCall(tc, declaredTools)` which unconditionally executes `safeParseJsonObject(rawTc.arguments)` (`JSON.parse` on up to 47 KiB tool payloads) **before** checking whether `rawTc.name` (or its semantic aliases) even exist in `declaredTools`. When an external client declares an unmatched/custom toolset, `drawWeightedTrace` exhausts 24 deck probes + a full fallback scan over all 1,213 traces (~45,000+ `JSON.parse` calls synchronously on the Node.js event loop), stalling the server for **210.4 ms per request** (`10 requests = 2,103.8 ms`), which directly violates `@dinkerlay/mock-llm` v2's O(1) high-concurrency SSE pacing architecture under concurrent clients.
- **Minimal Repro**: `/tmp/l3-review-copy/poc/poc-round2-adversarial.mjs` (Probe 4 — `10 impossible-toolset sessions took 2103.8ms (210.4ms/session)`)
- **Command**: `node /tmp/l3-review-copy/poc/poc-round2-adversarial.mjs`
- **Recommended Fix**: Check precomputed `trace.toolNames` in O(unique tool names per trace) **without** `JSON.parse`! Only fall back to inspecting `step.toolCalls` for the narrow cases where `trace.toolNames` includes `str_replace_editor`/`str_replace_based_edit_tool`/`filesystem-edit_file` AND a matching target (`read`/`write`/`edit`) IS present in `declaredTools` (and in `resolveAndTransformToolCall`, check tool eligibility BEFORE calling `safeParseJsonObject(rawTc.arguments)`). This drops worst-case fallback from ~210 ms to < 0.5 ms!

---

## 4. Round-2 PoC Scripts Added (`/tmp/l3-review-copy/poc/`)
- `/tmp/l3-review-copy/poc/poc-round2-adversarial.mjs` — Probes real DSH `[status: <state>, <detail>]`, parens/truncated job notices, `pendingJobId` reset, `drawCompatibleTrace` perf/weights, `boundJsonObjectToMaxBytes` extremes, and `str_replace_editor`/`filesystem-edit_file`/`local-python-execute` edge shapes.
- `/tmp/l3-review-copy/poc/poc-round2-ingestor.py` — Audits re-synced `widesearch-swarm-dsh.jsonl.gz` (92/92 unique), `write_dataset_catalog` duplicate rejection & temp cleanup, `normalize_tool_args` UTF-8 bounds, and `deduplicate_by_task` tie-breaking.
