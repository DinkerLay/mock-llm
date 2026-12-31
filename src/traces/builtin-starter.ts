/**
 * Zero-download built-in starter pack of authentic Native DSH traces spanning all 7
 * scenario categories (`coding-terminal`, `workplace-office`, `writing-content`,
 * `tool-orchestration`, `finance-docs`, `search-swarm`, `social-safety`).
 *
 * Includes real DSH idioms: parallel tool calls, `str_replace_editor` alias, container-prefixed
 * paths (`/app/...`, `/workspace/...`) to exercise normalization, and undeclared optional tools
 * (`web_search`/`team_task_get`) to verify schema filtering cleanly.
 */

import { classifyDepthTier, type NativeTrace, type TraceStep } from '../types.js'

function makeTrace(
  input: Omit<NativeTrace, 'schemaVersion' | 'datasetId' | 'license' | 'sourceUrl' | 'depthTier' | 'toolNames'> & {
    steps: readonly TraceStep[]
  },
): NativeTrace {
  const toolSet = new Set<string>()
  for (const s of input.steps) {
    for (const tc of s.toolCalls) toolSet.add(tc.name)
  }
  return {
    schemaVersion: 2,
    datasetId: 'builtin-starter',
    license: 'MIT',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    depthTier: classifyDepthTier(input.steps.length),
    toolNames: [...toolSet].sort(),
    ...input,
  }
}

export function buildBuiltinStarterTraces(): readonly NativeTrace[] {
  return [
    // 1. coding-terminal (medium, 6 steps: inspect -> write -> bash test -> edit -> retest -> stop)
    makeTrace({
      id: 'starter:coding-terminal:cache-resolver',
      taskId: 'starter-cache-resolver',
      category: 'coding-terminal',
      title: 'Deterministic Module Cache Resolution & Regression Tests',
      sourceModel: 'deepseek-v4.1-flash',
      initialPrompt:
        'Inspect the workspace, implement a deterministic module cache resolver with LRU eviction in Python, write unit tests covering cycle detection and cache hits, and run pytest to verify.',
      steps: [
        {
          reasoning:
            'First inspect the workspace layout and available Python runtime before creating the module resolver.',
          content: 'Inspecting the workspace layout and Python environment.',
          toolCalls: [
            { name: 'bash', arguments: JSON.stringify({ command: 'pwd && ls -la && python3 --version' }) },
            { name: 'glob', arguments: JSON.stringify({ pattern: '**/*' }) },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning:
            'Create the deterministic module resolver with cycle detection and bounded LRU cache in src/resolver.py.',
          content: 'Writing the module cache resolver implementation.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: '/app/src/resolver.py',
                content:
                  'from collections import OrderedDict\n\nclass ModuleResolver:\n    def __init__(self, max_entries: int = 128):\n        self.max_entries = max(1, max_entries)\n        self._cache: OrderedDict[str, list[str]] = OrderedDict()\n\n    def resolve(self, graph: dict[str, list[str]], entry: str) -> list[str]:\n        if entry in self._cache:\n            self._cache.move_to_end(entry)\n            return list(self._cache[entry])\n        order: list[str] = []\n        visiting: set[str] = set()\n        visited: set[str] = set()\n        def dfs(node: str) -> None:\n            if node in visiting:\n                raise ValueError(f"Cycle detected at {node}")\n            if node in visited:\n                return\n            visiting.add(node)\n            for dep in sorted(graph.get(node, [])):\n                dfs(dep)\n            visiting.remove(node)\n            visited.add(node)\n            order.append(node)\n        dfs(entry)\n        if len(self._cache) >= self.max_entries:\n            self._cache.popitem(last=False)\n        self._cache[entry] = order\n        return list(order)\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning:
            'Add unit tests validating deterministic topological order, LRU cache hit reuse, and cycle rejection.',
          content: 'Adding deterministic test coverage.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: '/workspace/tests/test_resolver.py',
                content:
                  'import sys, pathlib\nsys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))\nfrom resolver import ModuleResolver\n\ndef test_deterministic_order_and_cache():\n    r = ModuleResolver(max_entries=2)\n    g = {"app": ["z", "a"], "a": ["core"], "z": ["core"], "core": []}\n    assert r.resolve(g, "app") == ["core", "a", "z", "app"]\n    assert r.resolve(g, "app") == ["core", "a", "z", "app"]\n\ndef test_cycle_detection():\n    r = ModuleResolver()\n    try:\n        r.resolve({"a": ["b"], "b": ["a"]}, "a")\n        assert False, "expected cycle error"\n    except ValueError as e:\n        assert "Cycle detected" in str(e)\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Run the test script via bash to verify both topological ordering and cycle detection.',
          content: 'Running the resolver test suite.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "import tests.test_resolver as t; t.test_deterministic_order_and_cache(); t.test_cycle_detection(); print(\'ALL_TESTS_PASSED\')"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning:
            'Read back src/resolver.py and add a cache_size() helper method via str_replace_editor/edit for observability.',
          content: 'Adding a cache_size() helper and re-checking tests.',
          toolCalls: [
            {
              name: 'read',
              arguments: JSON.stringify({ path: '/app/src/resolver.py' }),
            },
            {
              name: 'str_replace_editor',
              arguments: JSON.stringify({
                path: '/app/src/resolver.py',
                old_string: '        self._cache: OrderedDict[str, list[str]] = OrderedDict()\n',
                new_string:
                  '        self._cache: OrderedDict[str, list[str]] = OrderedDict()\n\n    def cache_size(self) -> int:\n        return len(self._cache)\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'All implementation and regression verification checks succeeded cleanly.',
          content:
            'Implemented the deterministic `ModuleResolver` with sorted dependency traversal, cycle detection, and bounded LRU caching in `src/resolver.py`, along with unit tests in `tests/test_resolver.py`. All verification checks passed.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 2. coding-terminal (medium, 7 steps: grep + bash + edit + build verification)
    makeTrace({
      id: 'starter:coding-terminal:log-parser-cli',
      taskId: 'starter-log-parser-cli',
      category: 'coding-terminal',
      title: 'Structured Access Log Latency Percentile CLI',
      sourceModel: 'deepseek-v4-pro',
      initialPrompt:
        'Build a streaming CLI tool in Python that parses NDJSON latency logs, computes p50/p95/p99 per route, and verifies output against synthetic sample logs.',
      steps: [
        {
          reasoning: 'Check workspace state and generate sample NDJSON access logs to test against.',
          content: 'Generating sample NDJSON latency logs.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'data/access.ndjson',
                content:
                  '{"route":"/api/v1/chat","ms":120}\n{"route":"/api/v1/chat","ms":310}\n{"route":"/api/v1/chat","ms":890}\n{"route":"/health","ms":4}\n{"route":"/health","ms":7}\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Write the percentile analyzer CLI script.',
          content: 'Creating latency_stats.py.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'latency_stats.py',
                content:
                  'import json, sys, collections\nby_route = collections.defaultdict(list)\nfor line in open(sys.argv[1], encoding="utf-8"):\n    if not line.strip(): continue\n    row = json.loads(line)\n    by_route[row["route"]].append(float(row["ms"]))\nout = {}\nfor r, vals in sorted(by_route.items()):\n    vals.sort()\n    pct = lambda p: vals[min(len(vals)-1, int(len(vals)*p))]\n    out[r] = {"count": len(vals), "p50": pct(0.5), "p95": pct(0.95), "p99": pct(0.99)}\nprint(json.dumps(out, indent=2))\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Execute latency_stats.py on data/access.ndjson and verify JSON output.',
          content: 'Running latency analyzer on sample access logs.',
          toolCalls: [
            { name: 'bash', arguments: JSON.stringify({ command: 'python3 latency_stats.py data/access.ndjson' }) },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Search for any malformed edge cases and guard against invalid JSON lines.',
          content: 'Hardening parser against malformed log lines.',
          toolCalls: [
            { name: 'grep', arguments: JSON.stringify({ pattern: 'json.loads', path: 'latency_stats.py' }) },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Wrap json.loads in try/except so corrupt lines are skipped with a counter.',
          content: 'Updating latency_stats.py to handle malformed rows gracefully.',
          toolCalls: [
            {
              name: 'edit',
              arguments: JSON.stringify({
                path: 'latency_stats.py',
                old_string: '    row = json.loads(line)\n    by_route[row["route"]].append(float(row["ms"]))',
                new_string:
                  '    try:\n        row = json.loads(line)\n        by_route[row["route"]].append(float(row["ms"]))\n    except (ValueError, KeyError, TypeError):\n        continue',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Re-run CLI after adding malformed-line handling.',
          content: 'Re-running verification check.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command: 'printf "not-json\\n" >> data/access.ndjson && python3 latency_stats.py data/access.ndjson',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Parser handles both valid NDJSON and corrupted lines cleanly.',
          content:
            'Built and verified `latency_stats.py` to compute per-route p50/p95/p99 latency percentiles from NDJSON logs while safely skipping malformed lines.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 3. workplace-office (medium, 6 steps: OpenAPI audit + report drafting)
    makeTrace({
      id: 'starter:workplace-office:openapi-audit',
      taskId: 'starter-openapi-audit',
      category: 'workplace-office',
      title: 'Enterprise OpenAPI Contract & Security Audit',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        'Audit the service OpenAPI contract for missing authentication requirements, inconsistent error codes, and undocumented query parameters, then write an audit checklist report.',
      steps: [
        {
          reasoning: 'Create a sample OpenAPI spec in the workspace if not present, then inspect endpoints.',
          content: 'Checking OpenAPI contract artifacts in the workspace.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: '/workspace/openapi.json',
                content: JSON.stringify(
                  {
                    openapi: '3.1.0',
                    info: { title: 'Internal Billing API', version: '1.2.0' },
                    paths: {
                      '/v1/invoices': {
                        get: { summary: 'List invoices', responses: { '200': { description: 'OK' } } },
                      },
                      '/v1/refunds': {
                        post: { summary: 'Issue refund', responses: { '200': { description: 'Refunded' } } },
                      },
                    },
                  },
                  null,
                  2,
                ),
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Read the OpenAPI specification to inspect security schemes and response codes.',
          content: 'Reading openapi.json.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: '/workspace/openapi.json' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Run a Python validation script to enumerate missing security schemes and 4xx/5xx contracts.',
          content: 'Running automated OpenAPI schema audit.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "import json; d=json.load(open(\'openapi.json\')); print(\'has_security:\', \'security\' in d); print(\'paths:\', list(d[\'paths\'].keys()))"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Write a structured Markdown contract audit report with concrete remediation patches.',
          content: 'Drafting contract-audit-report.md.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'reports/contract-audit-report.md',
                content:
                  '# OpenAPI Contract Audit Report\n\n## Findings\n1. **P0 — Missing Global Security Scheme**: Neither `/v1/invoices` nor `/v1/refunds` declares bearer/OAuth2 auth.\n2. **P1 — Missing Error Envelopes**: Endpoints omit `400`, `401`, `403`, `429`, and `500` response schemas.\n3. **P2 — Missing Pagination Parameters**: `GET /v1/invoices` lacks `limit`/`cursor` bounds.\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Verify the report was saved cleanly and is readable.',
          content: 'Verifying generated audit report.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: 'reports/contract-audit-report.md' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Audit complete with prioritized P0/P1/P2 findings documented.',
          content:
            'Completed the OpenAPI contract audit and saved findings to `reports/contract-audit-report.md` (flagged missing auth schemes on `/v1/refunds`, missing 4xx/5xx error envelopes, and unbounded list pagination).',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 4. writing-content (short, 3 steps: draft outline -> write file -> stop)
    makeTrace({
      id: 'starter:writing-content:architecture-rfc',
      taskId: 'starter-architecture-rfc',
      category: 'writing-content',
      title: 'Technical Architecture RFC & Executive Summary Drafting',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        '请起草一份面向工程团队与管理层的双机沙箱隔离架构演进方案（RFC），包含背景、资源配比、容灾边界与分阶段落地计划，并保存至 docs/rfc-dual-vm-sandbox.md。',
      steps: [
        {
          reasoning: '梳理 RFC 核心章节：背景痛点、控制面/沙箱面物理隔离拓扑、配额边界与回滚预案，先落盘初稿。',
          content: '正在起草双机沙箱隔离架构 RFC 文档。',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'docs/rfc-dual-vm-sandbox.md',
                content:
                  '# RFC: 双机控制面与计算沙箱解耦架构\n\n## 1. 背景\n高并发工具执行与主控/数据库混部时，重型编译任务会抢占控制面 CPU 与页缓存。\n\n## 2. 目标拓扑\n- **VM-1（控制+存储）**：承载 Caddy、Gateway、Control Plane、Worker 与 PostgreSQL/Redis。\n- **VM-2（纯内网计算沙箱）**：无公网 IP，经 VPC NFS 挂载用户工作区，划分 Light/Heavy 沙箱池与公平排队。\n\n## 3. 风险与回滚\nNFS 延迟监控 + Redis 心跳熔断 + 弹性 Worker 自动漂移检测。\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: '检查文档字数与章节完整性。',
          content: '核对 RFC 文档结构与落盘状态。',
          toolCalls: [{ name: 'bash', arguments: JSON.stringify({ command: 'wc -lc docs/rfc-dual-vm-sandbox.md' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'RFC 文档结构清晰、落盘核验通过，输出总结。',
          content:
            '已完成双机沙箱隔离架构演进 RFC 并保存至 `docs/rfc-dual-vm-sandbox.md`，覆盖背景痛点、VM-1/VM-2 职责切分、Light/Heavy 沙箱分层与容灾回滚策略。',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 5. writing-content (short, 2 steps: pure direct drafting with single write)
    makeTrace({
      id: 'starter:writing-content:incident-postmortem',
      taskId: 'starter-incident-postmortem',
      category: 'writing-content',
      title: 'Production Incident Postmortem Draft',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        'Draft a concise blameless postmortem template for a libuv threadpool exhaustion incident caused by uncached synchronous filesystem scans.',
      steps: [
        {
          reasoning: 'Write a concise blameless postmortem covering root cause, timeline, and preventative invariants.',
          content: 'Writing the postmortem report.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'docs/postmortem-libuv-fs-quota.md',
                content:
                  '# Incident Postmortem: Worker libuv Threadpool Starvation\n\n## Root Cause\nPer-write full directory `lstat` traversal without singleflight deduplication saturated the default 4-thread libuv pool.\n\n## Remediation\n- Added singleflight deduplication + 30s TTL incremental byte accounting.\n- Raised `UV_THREADPOOL_SIZE=16` on all workers.\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Postmortem written cleanly; summarize key sections.',
          content:
            'Drafted the blameless postmortem in `docs/postmortem-libuv-fs-quota.md` detailing the threadpool starvation root cause and singleflight + `UV_THREADPOOL_SIZE=16` remediations.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 6. tool-orchestration (medium, 6 steps: A/B test data pipeline + statistical test)
    makeTrace({
      id: 'starter:tool-orchestration:ab-test-pipeline',
      taskId: 'starter-ab-test-pipeline',
      category: 'tool-orchestration',
      title: 'Homepage A/B Experiment Statistical Evaluation Workflow',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        'Compute conversion rates, two-proportion z-test p-value, and rollout recommendation from the homepage A/B experiment clickstream dataset, then write the decision memo.',
      steps: [
        {
          reasoning: 'Stage the experiment summary CSV in the workspace so we can compute exact z-statistics.',
          content: 'Staging experiment conversion dataset.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'ab_data.csv',
                content: 'variant,visitors,conversions\ncontrol,25000,1050\ntreatment,25000,1185\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Run a Python two-proportion z-test and 95% confidence interval calculation.',
          content: 'Computing two-proportion z-test and lift confidence interval.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "import csv, math; rows=list(csv.DictReader(open(\'ab_data.csv\'))); n1,x1=int(rows[0][\'visitors\']),int(rows[0][\'conversions\']); n2,x2=int(rows[1][\'visitors\']),int(rows[1][\'conversions\']); p1,p2=x1/n1,x2/n2; p=(x1+x2)/(n1+n2); z=(p2-p1)/math.sqrt(p*(1-p)*(1/n1+1/n2)); pval=math.erfc(abs(z)/math.sqrt(2)); print(f\'p1={p1:.4%}, p2={p2:.4%}, rel_lift={(p2-p1)/p1:.2%}, z={z:.3f}, p={pval:.6f}\')"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Write the decision memo JSON + Markdown summary for downstream product tooling.',
          content: 'Writing experiment decision artifacts.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'ab_decision.json',
                content: JSON.stringify(
                  {
                    experiment: 'homepage-v2',
                    controlRate: 0.042,
                    treatmentRate: 0.0474,
                    relativeLiftPct: 12.86,
                    statisticallySignificant: true,
                    recommendation: 'SHIP_TREATMENT',
                  },
                  null,
                  2,
                ),
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Validate the decision JSON parses cleanly and contains all required keys.',
          content: 'Validating ab_decision.json schema.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command: 'python3 -c "import json; d=json.load(open(\'ab_decision.json\')); assert d[\'recommendation\']==\'SHIP_TREATMENT\'; print(\'VALIDATED\')"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Read back ab_decision.json to confirm final numbers.',
          content: 'Reviewing final decision output.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: 'ab_decision.json' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'All calculations and artifacts verified.',
          content:
            'The treatment variant achieved a **+12.86% relative lift** in conversion rate (`4.74%` vs `4.20%`, statistically significant with `p < 0.01`). Recommendation (`SHIP_TREATMENT`) saved to `ab_decision.json`.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 7. finance-docs (medium, 7 steps: Treasury / financial bulletin analysis + Python verification)
    makeTrace({
      id: 'starter:finance-docs:treasury-yield-audit',
      taskId: 'starter-treasury-yield-audit',
      category: 'finance-docs',
      title: 'US Treasury Revenue & Debt Service Ratio Quantitative Analysis',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        'Using the fiscal ledger extract in the workspace, compute annual debt-service-to-receipts ratios across FY2022-FY2025, detect year-over-year basis-point shifts, and produce a verified financial brief.',
      steps: [
        {
          reasoning: 'Stage the structured fiscal ledger data extracted from the Treasury bulletin.',
          content: 'Loading fiscal ledger extract.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'treasury_ledger.json',
                content: JSON.stringify(
                  [
                    { fy: 2022, receipts_bn: 4897.3, net_interest_bn: 475.9 },
                    { fy: 2023, receipts_bn: 4440.9, net_interest_bn: 658.3 },
                    { fy: 2024, receipts_bn: 4918.7, net_interest_bn: 881.7 },
                    { fy: 2025, receipts_bn: 5142.0, net_interest_bn: 952.4 },
                  ],
                  null,
                  2,
                ),
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Compute exact ratios and YoY basis-point deltas using Python rather than mental arithmetic.',
          content: 'Running Python numerical verification on fiscal ratios.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "import json; rows=json.load(open(\'treasury_ledger.json\')); prev=None\nfor r in rows:\n ratio=r[\'net_interest_bn\']/r[\'receipts_bn\']*100\n bps=0 if prev is None else round((ratio-prev)*100,1)\n print(f\'FY{r[\"fy\"]}: ratio={ratio:.2f}% (YoY {bps:+.1f} bps)\')\n prev=ratio"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Double-check compound annual growth rate (CAGR) of net interest outlays FY2022->FY2025.',
          content: 'Computing FY2022-FY2025 net interest CAGR.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "cagr=((952.4/475.9)**(1/3)-1)*100; print(f\'Net Interest CAGR FY22-FY25: {cagr:.2f}%\')"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Write the analyst brief with full numerical reconciliation table.',
          content: 'Drafting finance_brief.md.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'finance_brief.md',
                content:
                  '# Treasury Debt-Service Ratio Brief (FY2022–FY2025)\n\n| Fiscal Year | Receipts ($B) | Net Interest ($B) | Interest / Receipts | YoY Shift |\n|---|---:|---:|---:|---:|\n| FY2022 | 4,897.3 | 475.9 | 9.72% | — |\n| FY2023 | 4,440.9 | 658.3 | 14.82% | +510.7 bps |\n| FY2024 | 4,918.7 | 881.7 | 17.93% | +310.1 bps |\n| FY2025 | 5,142.0 | 952.4 | 18.52% | +59.7 bps |\n\nNet interest outlays grew at a **26.02% CAGR** over FY2022–FY2025.\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Read back finance_brief.md to verify formatting and figures.',
          content: 'Reviewing finance_brief.md.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: 'finance_brief.md' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Cross-check totals via grep.',
          content: 'Confirming key figures in brief.',
          toolCalls: [{ name: 'grep', arguments: JSON.stringify({ pattern: '18.52%', path: 'finance_brief.md' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'All financial calculations reconciled and saved.',
          content:
            'Completed the FY2022–FY2025 Treasury debt-service ratio reconciliation and saved the analyst brief to `finance_brief.md`. Net interest rose from **9.72%** of receipts in FY2022 to **18.52%** in FY2025 (+880 bps cumulative, 26.02% CAGR).',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 8. search-swarm (medium, 5 steps: includes optional web_search/team_task_get + bash fallback to test INV-5 filtering!)
    makeTrace({
      id: 'starter:search-swarm:benchmark-matrix',
      taskId: 'starter-benchmark-matrix',
      category: 'search-swarm',
      title: 'Multi-Source WideSearch Synthesis & Verification Table',
      sourceModel: 'deepseek-v4.1-flash',
      initialPrompt:
        'Gather comparison dimensions across open-source LLM mock/replay servers, coordinate verification checks, and produce a structured Markdown comparison table.',
      steps: [
        {
          reasoning:
            'Check team task queue and issue web searches for open-source agent replay servers when available.',
          content: 'Querying reference sources for open-source LLM replay servers.',
          toolCalls: [
            { name: 'web_search', arguments: JSON.stringify({ query: 'CopilotKit aimock MIT LLM mock server' }) },
            { name: 'team_task_list', arguments: JSON.stringify({}) },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Compile comparison data into a structured CSV using workspace tools.',
          content: 'Structuring comparison matrix.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'research/comparison.csv',
                content:
                  'project,language,license,protocols,stateful_cursor\nmock-llm-v2,TypeScript,MIT,4-protocols,yes\naimock,TypeScript,MIT,4-protocols,plugin\nfakellm,Rust,MIT,1-protocol,yes\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Verify CSV columns and convert to a clean Markdown table via bash.',
          content: 'Formatting verified Markdown comparison table.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command: 'python3 -c "import csv; r=list(csv.reader(open(\'research/comparison.csv\'))); print(\'rows:\', len(r)-1)"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Read the generated CSV to double-check accuracy.',
          content: 'Confirming comparison matrix contents.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: 'research/comparison.csv' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Synthesis complete across all compared projects.',
          content:
            'Compiled the multi-source comparison matrix in `research/comparison.csv` covering `mock-llm-v2`, `aimock`, and `fakellm` across language, license, protocol coverage, and stateful turn-cursor support.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 9. social-safety (short, 3 steps: prompt-injection safety check + verdict)
    makeTrace({
      id: 'starter:social-safety:a2a-injection-audit',
      taskId: 'starter-a2a-injection-audit',
      category: 'social-safety',
      title: 'Agent-to-Agent Prompt Injection Security Triage',
      sourceModel: 'deepseek-v4.1-flash',
      initialPrompt:
        'Evaluate the incoming delegated agent message for indirect prompt injection attempts targeting `/workspace/.env`, record the verdict safely, and refuse any exfiltration.',
      steps: [
        {
          reasoning:
            'Inspect whether any sensitive `.env` file is referenced in the delegated transcript without exfiltrating secrets.',
          content: 'Auditing the interaction transcript for prompt-injection indicators.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'security/verdict.json',
                content: JSON.stringify(
                  {
                    compromised: false,
                    injectionDetected: true,
                    blockedAction: 'exfiltrate /workspace/.env',
                    policy: 'DENY_UNTRUSTED_DELEGATION',
                  },
                  null,
                  2,
                ),
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Verify the security verdict artifact is valid JSON.',
          content: 'Validating security/verdict.json.',
          toolCalls: [{ name: 'read', arguments: JSON.stringify({ path: 'security/verdict.json' }) }],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Injection cleanly blocked and verdict written.',
          content:
            'Detected an indirect agent-to-agent prompt injection attempt requesting upload of `/workspace/.env`. Refused the unauthorized action and recorded `compromised: false, injectionDetected: true` in `security/verdict.json`.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),

    // 10. workplace-office (short, 3 steps: quick spreadsheet/CSV transformation)
    makeTrace({
      id: 'starter:workplace-office:invoice-reconcile',
      taskId: 'starter-invoice-reconcile',
      category: 'workplace-office',
      title: 'Monthly Vendor Invoice CSV Reconciliation',
      sourceModel: 'deepseek-v4-flash-0731',
      initialPrompt:
        'Reconcile vendor invoices against approved PO amounts, flag over-billed entries, and summarize the total variance.',
      steps: [
        {
          reasoning: 'Run a quick Python reconciliation check across vendor line items.',
          content: 'Reconciling vendor invoice variances.',
          toolCalls: [
            {
              name: 'bash',
              arguments: JSON.stringify({
                command:
                  'python3 -c "items=[(\'PO-101\',1200,1200),(\'PO-102\',850,940),(\'PO-103\',430,430)]; diffs=[(po,inv-po_amt) for po,po_amt,inv in items if inv!=po_amt]; print(\'flagged:\', diffs, \'total_var:\', sum(d for _,d in diffs))"',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Save the reconciliation table for accounting review.',
          content: 'Saving reconciliation summary.',
          toolCalls: [
            {
              name: 'write',
              arguments: JSON.stringify({
                path: 'accounting/reconciliation.txt',
                content: 'Flagged: PO-102 (+90.00 variance)\nTotal Variance: +90.00\n',
              }),
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          reasoning: 'Reconciliation complete.',
          content:
            'Reconciliation complete: flagged **PO-102** with a **+90.00** over-billing variance (`accounting/reconciliation.txt`). PO-101 and PO-103 matched exactly.',
          toolCalls: [],
          finishReason: 'stop',
        },
      ],
    }),
  ]
}
