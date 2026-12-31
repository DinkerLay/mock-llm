# Independent Adversarial L2 Review — Round 2 Findings

- **Reviewer**: Subagent `3d4bf142bfa584dd0ec9c2dc125ed22f`
- **Verdict**: `FAIL` (0 P0, 2 P1, 2 P2 — all 16 Round-1 bugs verified FIXED)
- **Date**: 2026-12-31

## Round-2 Findings (All Fixed & Converted to C5 Regressions)
- **P1-R2-1**: False-green verification assertions in `tests/multi-protocol.test.ts` (asserted `includes(expectedMarker)` without `includes('VERIFIED_PASS')`; Test 8 Gemini `stderr` omitted `LRU_TESTS_OK`). Fixed across all 5 positive verification assertions + added `LRU_TESTS_OK` to Test 8.
- **P1-R2-2**: Gemini empty stream (`reasoning=""`, `content=""`, no tools) had `framesEmitted === 0` before `maybeAbort(true)`, bypassing `rateMidstreamAbort: 1.0`. Fixed by emitting an initial empty text chunk (`parts: [{ text: '' }]`) before `maybeAbort(true)`, matching `openai-chat.ts`.
- **P2-R2-1**: `:countTokens` passed `altParam: null` instead of `url.searchParams.get('alt')` in `src/server.ts`. Fixed.
- **P2-R2-2**: `openai-chat.ts` checked `maybeAbort()` before `if (!ok)`, potentially misclassifying simultaneous client disconnects as injected aborts. Fixed to short-circuit `if (!ok) return disconnectedStats(false)` first.
