# L3 Adversarial Review Report — Round 3 (`20261231-native-dsh-trace-replayer`)

- **Reviewer Role**: Independent Strong-Model L3 Adversarial Review Engineer (per `dev-rules-v2` E2/E5/E6/D7)
- **Date**: 2026-12-31
- **Audited Commits (Isolated Copies Only)**:
  - `/tmp/l3-review-copy/mock-llm`: `4db5618` → `53a3b5c` (+ synced real 1,213-trace catalog in `data/catalog/`)
  - `/tmp/l3-review-copy/dsh-server`: `ded9eaf` (verified clean PASS in Round 2; re-verified in Round 3)
- **Overall Verdict**: **PASS** (**0 P0 / 0 P1 / 0 P2**)

---

## 1. Round-2 P1 Closure Verification (3/3 Verified Fixed)

| Round-2 ID | Status | Mode | Verification Evidence |
| --- | --- | --- | --- |
| **R2-P1-1** (`JOB_RUNNING_STATUS_RE` & `JOB_TERMINAL_STATUS_RE` `, <detail>` suffix) | **CLOSED** | （跑） | `src/session-store.ts:43-44` updated to `(?:\s*,[^\]]*)?\]`. `poc-round2-adversarial.mjs` Probe 1 and `tests/native-replayer.test.ts` test #25 pass on `[status: running, user steered]`, `[status: completed, exit code: 0]`, and `[status: killed, signal: SIGTERM]`. |
| **R2-P1-2** (`SYSTEM_INJECTED_USER_RE` parens-in-command & truncated job notices) | **CLOSED** | （跑） | `src/session-store.ts:59-60` matches `background job <id> (<command with parens>) finished ...` as well as `\r?\n(?:\[notice truncated\]\r?\n)?Done;\s*job_output.`, while returning `false` for ordinary human prompts (`"background job failed yesterday, please investigate."`). `poc-round2-adversarial.mjs` Probe 2 (including E2E HTTP chaining test) → 0 findings. |
| **R2-P1-3** (`traceHasCompatibleTools` O(total tool calls) `JSON.parse` stall) | **CLOSED** | （跑） | `src/session-store.ts:428-610, 868` gates `safeParseJsonObject` behind direct/alias tool eligibility and scans precomputed `trace.toolNames` in O(\|unique toolNames\|) with precomputed `declaredLower` Set. `poc-round2-adversarial.mjs` Probe 4 worst-case 10 impossible-toolset requests dropped from **2,103.8 ms (210.4 ms/req)** to **40.0 ms (4.0 ms/req)** (~52.6x faster), and 1,000 standard-DSH sessions resolved with `zeroToolFirstSteps=0` and all 7 categories within ±4% of target weights. |

---

## 2. Full Round-3 Regression & Gate Verification

| Check / Suite | Result | Mode | Notes |
| --- | --- | --- | --- |
| `mock-llm`: `pnpm run typecheck && pnpm test` | **PASS (25/25)** | （跑） | All 25 tests (including C5 Round-1 & Round-2 regressions) pass cleanly (`11.3s`). |
| `dsh-server`: `vitest run --config poc/vitest-poc.config.ts` | **PASS (0 findings)** | （跑） | Real `@deepseek-ai/cordis` waterfall contract, ASCII sanitization, `baseURL` guard, and `resolveMockLlmModelConfig` clamp verified. |
| `poc-round2-adversarial.mjs` | **PASS (0 findings)** | （跑） | All 6 Round-2 adversarial probes pass (`[status: state, detail]`, parens/truncated job notices, `pendingJobId` reset, 1,000-session weights + 4.0ms/req impossible-toolset perf, 256 KiB extreme payloads, `str_replace_editor`/`filesystem-edit_file`/`local-python-execute` edge shapes). |
| `poc-inv1-concurrency.mjs` | **PASS** | （跑） | 48 concurrent interleaved sessions across all 4 wire protocols (286 calls) matched golden traces byte-for-byte. |
| `poc-inv2-inv3-aux-compact.mjs` | **PASS (0 findings)** | （跑） | All upstream DSH `LlmRequestPurposeMap` values, no-header compaction/title-update prompts, Responses `previous_response_id`, and INV-3 1-message compaction shrink verified. |
| `poc-inv4-job-output.mjs` | **PASS (0 findings)** | （跑） | Snake/camelCase `job_output`, exact `maxJobWaitPolls` bound, parallel tools, undeclared guard, trailing `<system-reminder>`, `started background job`, multi-poll `[status: running]`, and prose false-positive suppression verified. |
| `poc-inv5-tools-paths-args.mjs` | **PASS (0 findings)** | （跑） | Path hygiene (`..`, Windows drive/backslash, `\0`, bare `/tmp`, `bash.workdir`), `str_replace_editor` dispatch, 256 KiB hard byte cap, and zero-match graceful `stop` verified. |
| `poc-inv6-chaining.mjs` | **PASS (0 findings)** | （跑） | Stale Turn-1 tag isolation (`consumedTagKeys`), trailing `<system-reminder>` chaining preservation, 404 isolation, explicit switch, and checkpoint/job-notice non-chaining verified. |
| `poc-inv7-catalog-lru.mjs` | **PASS** | （跑） | 1,213/1,213 unique IDs (`byId.size === 1213`), 1,000 weighted draws within ±1.2% of 7-category weights, all 9 datasets replayed (`memmate-tools` `avgRounds=18.9`, 269 tool calls), expired-first LRU+TTL eviction, and `RangeError` fail-loud on `NaN` config verified. |
| `poc-round2-ingestor.py` | **PASS (0 findings)** | （跑） | `widesearch-swarm-dsh.jsonl.gz` 92/92 unique IDs, duplicate rejection + zero leftover temp files, UTF-8 128k arg cap, multi-paragraph `<system-reminder>` strip, and tool-count tie-break verified. |
| Diff inspection (`4db5618..53a3b5c`) | **PASS (0 regressions)** | （读） | Clean, linear-time regexes (no ReDoS), `resolveAndTransformToolCall` preserves exact direct-match and alias semantics, `traceHasCompatibleTools` handles empty/omitted `toolNames` fallback safely. |

---

## 3. Cumulative L3 Audit Closure Summary (Rounds 1–3)
- **Round 1**: 4 P0, 7 P1, 5 P2 found → **16/16 fixed** in `mock-llm@4db5618` and `dsh-server@ded9eaf`.
- **Round 2**: 0 P0, 3 P1, 0 P2 found → **3/3 fixed** in `mock-llm@53a3b5c`.
- **Round 3**: **0 P0, 0 P1, 0 P2** → **OVERALL VERDICT: PASS**. Ready to proceed to Block 4 (GCP live deployment & C5 self-falsifying E2E verification).
