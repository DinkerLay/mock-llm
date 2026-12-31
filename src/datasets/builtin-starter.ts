/**
 * Zero-download Built-In Starter Scenarios covering ALL 8 real-world categories
 * (5 Coding + 3 Non-Coding) so `mock-llm` is immediately runnable & verifiable
 * out of the box before syncing full multi-thousand-task public datasets.
 */

import type { GoldScenario, GoldStep, GoldTurn, TurnVerificationResult } from '../types.js'

export function safeToken(id: string): string {
  return id
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28)
}

export function workspaceDirSlug(id: string, runId: string): string {
  return `mllm_${id.replace(/[^a-z0-9]/gi, '_').slice(0, 26)}_${runId}`
}

export function makeStandardTurn(opts: {
  scenarioId: string
  turnIndex: number
  title: string
  promptBody: (runId: string, userTag: string, dir: string) => string
  stepsBuilder: (runId: string, userTag: string, dir: string, marker: string) => readonly GoldStep[]
  extraRequiredStrings?: (runId: string) => readonly string[]
  zeroToolSynthesis?: {
    requiredPromptSubstrings?: readonly string[]
    buildReport: (runId: string, marker: string) => { reasoning: string; content: string }
  }
}): GoldTurn {
  const markerFn = (runId: string) => `MLLM_${safeToken(opts.scenarioId)}_T${opts.turnIndex}_PASS_${runId}`
  return {
    turnIndex: opts.turnIndex,
    title: opts.title,
    buildPrompt: (runId, userTag) => {
      const dir = workspaceDirSlug(opts.scenarioId, runId)
      return `[MOCK|${opts.scenarioId}|${runId}|${userTag}|${opts.turnIndex}]\n${opts.promptBody(runId, userTag, dir)}`
    },
    expectedMarker: markerFn,
    buildSteps: (runId, userTag) => {
      const dir = workspaceDirSlug(opts.scenarioId, runId)
      return opts.stepsBuilder(runId, userTag, dir, markerFn(runId))
    },
    verifyToolOutputs: (runId, allToolText, promptText): TurnVerificationResult => {
      const marker = markerFn(runId)
      const tail = allToolText.replace(/\s+/g, ' ').trim().slice(-240)
      if (opts.zeroToolSynthesis) {
        const missing = (opts.zeroToolSynthesis.requiredPromptSubstrings ?? []).filter(
          (sub) => !promptText.includes(sub),
        )
        if (missing.length > 0) {
          return {
            passed: false,
            reason: `Prompt missing expected context anchors: ${missing.join(', ')}`,
            observedTail: promptText.slice(-180),
          }
        }
        return {
          passed: true,
          reason: `Zero-tool long-context synthesis completed (${marker})`,
          observedTail: `promptChars=${promptText.length}`,
        }
      }
      if (!allToolText.includes(marker)) {
        return {
          passed: false,
          reason: `Missing required sandbox verification marker "${marker}"`,
          observedTail: tail,
        }
      }
      const extras = opts.extraRequiredStrings?.(runId) ?? []
      for (const req of extras) {
        if (!allToolText.includes(req)) {
          return {
            passed: false,
            reason: `Missing required semantic verification token "${req}"`,
            observedTail: tail,
          }
        }
      }
      return {
        passed: true,
        reason: `Verified marker "${marker}" in sandbox tool output`,
        observedTail: tail,
      }
    },
    buildFinalResponse: (runId, verification) => {
      const marker = markerFn(runId)
      const dir = workspaceDirSlug(opts.scenarioId, runId)
      if (opts.zeroToolSynthesis && verification.passed) {
        return opts.zeroToolSynthesis.buildReport(runId, marker)
      }
      if (verification.passed) {
        return {
          reasoning: `Turn ${opts.turnIndex} ("${opts.title}") for "${opts.scenarioId}" passed all sandbox tool checks (${verification.reason}). Summarizing verified results cleanly.`,
          content:
            `VERIFIED_PASS (${marker})\n\n` +
            `### Turn ${opts.turnIndex + 1} Complete — ${opts.title}\n` +
            `- **Scenario**: \`${opts.scenarioId}\` | **Workspace**: \`${dir}\`\n` +
            `- **Verification**: ${verification.reason}\n` +
            `- **Observed Tail**: \`${verification.observedTail.slice(-180)}\``,
        }
      }
      return {
        reasoning: `Turn ${opts.turnIndex} ("${opts.title}") for "${opts.scenarioId}" failed verification: ${verification.reason}. Reporting VERIFIED_FAIL truthfully.`,
        content:
          `VERIFIED_FAIL (${verification.reason})\n\n` +
          `- **Scenario**: \`${opts.scenarioId}\` | **Turn**: ${opts.turnIndex + 1} (${opts.title})\n` +
          `- **Observed Tail**: \`${verification.observedTail}\``,
      }
    },
  }
}

export function buildBuiltinStarterScenarios(): readonly GoldScenario[] {
  const sweId = 'builtin-starter:swe-py-dag-debug'
  const sweScenario: GoldScenario = {
    id: sweId,
    officialId: 'swe-py-dag-debug',
    datasetId: 'builtin-starter',
    category: 'swe-repo',
    domain: 'coding',
    title: 'Multi-File Python DAG Scheduler Bugfix (Fail -> Edit -> Fix -> Stress)',
    language: 'python',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: sweId,
        turnIndex: 0,
        title: 'Reproduce Failing DAG Tests, Diagnose & Fix',
        promptBody: (_runId, _userTag, dir) =>
          `Work inside \`${dir}\`. Initialize a multi-file Python DAG task scheduler (\`dag/graph.py\`, \`tests/test_dag.py\`) with a known cycle/tie-break bug, run pytest to reproduce the failure, inspect the code, fix the root cause, and verify all tests pass.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Creating the multi-file Python repository fixture with a deliberate topological tie-break and cycle detection bug.',
            assistantLead: `Seeding multi-file Python repository under \`${dir}\`.`,
            toolName: 'bash',
            args: {
              description: 'Initialize Python DAG repository with intentional bug',
              command: `set -euo pipefail
mkdir -p "${dir}/dag" "${dir}/tests"
cat <<'PY' > "${dir}/dag/__init__.py"
from .graph import topo_sort, CycleError
__all__ = ["topo_sort", "CycleError"]
PY
cat <<'PY' > "${dir}/dag/graph.py"
class CycleError(ValueError):
    pass

def topo_sort(edges: dict[str, list[str]]) -> list[str]:
    # BUG: non-deterministic set pop and ignores cycles
    nodes = set(edges.keys())
    for deps in edges.values():
        nodes.update(deps)
    return list(nodes)
PY
cat <<'PY' > "${dir}/tests/test_dag.py"
import pytest
from dag import topo_sort, CycleError

def test_deterministic_order():
    g = {"deploy": ["build", "lint"], "build": ["install"], "lint": ["install"], "install": []}
    assert topo_sort(g) == ["install", "build", "lint", "deploy"]

def test_cycle_raises():
    with pytest.raises(CycleError):
        topo_sort({"a": ["b"], "b": ["a"]})
PY
echo "SEEDED_OK"`,
            },
          },
          {
            reasoning: 'Running pytest first to confirm the bug actually fails before editing any source code.',
            assistantLead: 'Running `pytest` to reproduce the failing test cases.',
            toolName: 'bash',
            args: {
              description: 'Reproduce initial failure with pytest',
              command: `cd "${dir}" && PYTHONPATH=. python3 -m pytest -q && echo "UNEXPECTED_PASS" || echo "REPRODUCED_FAILURE_OK"`,
            },
          },
          {
            reasoning: 'Reading `dag/graph.py` to inspect the buggy implementation before applying a deterministic Kahn heap-based topological sort.',
            assistantLead: 'Inspecting `dag/graph.py`.',
            toolName: 'read',
            args: { file_path: `${dir}/dag/graph.py` },
          },
          {
            reasoning: 'Replacing `topo_sort` with a deterministic heapq Kahn algorithm that tracks in-degrees and raises `CycleError` when processed nodes are fewer than total nodes.',
            assistantLead: 'Fixing `dag/graph.py` with deterministic Kahn topological sort and cycle check.',
            toolName: 'write',
            args: {
              file_path: `${dir}/dag/graph.py`,
              content: `import heapq

class CycleError(ValueError):
    pass

def topo_sort(edges: dict[str, list[str]]) -> list[str]:
    nodes: set[str] = set(edges.keys())
    for deps in edges.values():
        nodes.update(deps)
    indegree: dict[str, int] = {n: 0 for n in nodes}
    dependents: dict[str, list[str]] = {n: [] for n in nodes}
    for node, deps in edges.items():
        for dep in deps:
            dependents[dep].append(node)
            indegree[node] += 1
    heap = [n for n, d in indegree.items() if d == 0]
    heapq.heapify(heap)
    order: list[str] = []
    while heap:
        cur = heapq.heappop(heap)
        order.append(cur)
        for nxt in dependents[cur]:
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                heapq.heappush(heap, nxt)
    if len(order) != len(nodes):
        raise CycleError("Cycle detected in DAG")
    return order
`,
            },
          },
          {
            reasoning: 'Re-running pytest to verify both deterministic ordering and cycle detection pass.',
            assistantLead: 'Running `pytest` after the fix.',
            toolName: 'bash',
            args: {
              description: 'Verify DAG fix with pytest',
              command: `set -euo pipefail && cd "${dir}" && PYTHONPATH=. python3 -m pytest -q && echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['REPRODUCED_FAILURE_OK', '2 passed'],
      }),
      makeStandardTurn({
        scenarioId: sweId,
        turnIndex: 1,
        title: 'Add Critical-Path Length & 400-Node Stress Test',
        promptBody: (_runId, _userTag, dir) =>
          `Now add \`critical_path_length(edges, durations)\` to \`${dir}/dag/graph.py\`, add a 400-node stress test, and verify everything passes.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Appending `critical_path_length` using DP over the verified topological order and validating on a 400-node synthetic graph.',
            assistantLead: 'Implementing `critical_path_length` and running a 400-node stress verification.',
            toolName: 'bash',
            args: {
              description: 'Add critical_path_length and run 400-node stress test',
              command: `set -euo pipefail
cat <<'PY' >> "${dir}/dag/graph.py"

def critical_path_length(edges: dict[str, list[str]], durations: dict[str, int]) -> int:
    order = topo_sort(edges)
    dp: dict[str, int] = {}
    for node in order:
        deps = edges.get(node, [])
        best_prev = max((dp[d] for d in deps), default=0)
        dp[node] = best_prev + int(durations.get(node, 1))
    return max(dp.values(), default=0)
PY
cd "${dir}" && PYTHONPATH=. python3 - <<'PY'
from dag.graph import critical_path_length, topo_sort
edges = {f"n{i:03d}": ([f"n{i-1:03d}"] if i > 0 else []) for i in range(400)}
durs = {f"n{i:03d}": (i % 5) + 1 for i in range(400)}
assert len(topo_sort(edges)) == 400
cp = critical_path_length(edges, durs)
assert cp == sum(durs.values()), cp
print("CRITICAL_PATH_400_OK", cp)
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['CRITICAL_PATH_400_OK'],
      }),
    ],
  }

  const termId = 'builtin-starter:terminal-log-forensics'
  const termScenario: GoldScenario = {
    id: termId,
    officialId: 'terminal-log-forensics',
    datasetId: 'builtin-starter',
    category: 'terminal',
    domain: 'coding',
    title: 'Terminal Log Forensics & SQLite Incident Aggregation',
    language: 'bash',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: termId,
        turnIndex: 0,
        title: 'Parse Multi-Service Logs & Compute Error Rates',
        promptBody: (_runId, _userTag, dir) =>
          `In \`${dir}\`, generate a realistic 2,000-line multi-service access log, aggregate HTTP 5xx counts and p95 latency per service into \`summary.json\`, and validate invariants.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Creating synthetic production logs and computing deterministic per-service p95 latency and 5xx counts using Python.',
            assistantLead: `Generating access logs and computing per-service SLA report in \`${dir}\`.`,
            toolName: 'bash',
            args: {
              description: 'Generate logs and run forensics aggregation',
              command: `set -euo pipefail
mkdir -p "${dir}"
python3 - <<'PY' > "${dir}/access.jsonl"
import json
services = ["gateway", "worker", "sandbox", "auth"]
for i in range(2000):
    svc = services[i % 4]
    status = 503 if (svc == "worker" and i % 40 == 1) else (500 if i % 250 == 0 else 200)
    lat = 12 + (i * 17) % 180 + (320 if status >= 500 else 0)
    print(json.dumps({"seq": i, "service": svc, "status": status, "latency_ms": lat}))
PY
python3 - "${dir}/access.jsonl" "${dir}/summary.json" <<'PY'
import json, sys
from collections import defaultdict
by_svc = defaultdict(list)
err_svc = defaultdict(int)
with open(sys.argv[1]) as f:
    for line in f:
        r = json.loads(line)
        by_svc[r["service"]].append(r["latency_ms"])
        if r["status"] >= 500:
            err_svc[r["service"]] += 1
out = {}
for svc, lats in sorted(by_svc.items()):
    lats.sort()
    p95 = lats[int(len(lats) * 0.95)]
    out[svc] = {"count": len(lats), "errors_5xx": err_svc[svc], "p95_ms": p95}
with open(sys.argv[2], "w") as f:
    json.dump(out, f, indent=2)
assert out["worker"]["errors_5xx"] > out["gateway"]["errors_5xx"]
print("FORENSICS_SUMMARY_OK", json.dumps(out))
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['FORENSICS_SUMMARY_OK'],
      }),
      makeStandardTurn({
        scenarioId: termId,
        turnIndex: 1,
        title: 'Sandbox Isolation & Disk Footprint Audit',
        promptBody: (_runId, _userTag, dir) =>
          `Verify \`${dir}/summary.json\` is valid JSON, check sandbox boundaries, and report workspace disk usage.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Verifying output artifact integrity and checking workspace disk footprint.',
            assistantLead: 'Auditing output integrity and disk usage.',
            toolName: 'bash',
            args: {
              description: 'Audit JSON summary and disk usage',
              command: `set -euo pipefail && python3 -c "import json; d=json.load(open('${dir}/summary.json')); assert len(d)==4" && du -sh "${dir}" && echo "${marker}"`,
            },
          },
        ],
      }),
    ],
  }

  const feId = 'builtin-starter:frontend-ops-widget'
  const feScenario: GoldScenario = {
    id: feId,
    officialId: 'frontend-ops-widget',
    datasetId: 'builtin-starter',
    category: 'frontend',
    domain: 'coding',
    title: 'Interactive HTML/CSS/JS Cluster Dashboard (Build -> Light Theme Upgrade)',
    language: 'html',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: feId,
        turnIndex: 0,
        title: 'Author Interactive HTML Cluster Monitor & Validate DOM/JS',
        promptBody: (_runId, _userTag, dir) =>
          `Create \`${dir}/index.html\` implementing a responsive cluster status dashboard with KPI cards, search filter, and inline SVG sparkline, then verify the HTML structure and JS syntax with Node.js.`,
        stepsBuilder: (runId, userTag, dir, marker) => [
          {
            reasoning: 'Writing a self-contained HTML/CSS/JS operations dashboard with interactive filtering and SVG sparkline rendering.',
            assistantLead: `Creating \`${dir}/index.html\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/index.html`,
              content: `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cluster Telemetry — ${userTag.replace(/[&<>"']/g, '')} (${runId})</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --text: #f8fafc; --accent: #38bdf8; --border: #334155; }
    body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); }
    .grid { display: grid; grid-template-columns: repeat(3, minmax(180px, 1fr)); gap: 16px; margin: 16px 0; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    input { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); }
  </style>
</head>
<body>
  <h1>Cluster Telemetry</h1>
  <input id="filter" placeholder="Filter nodes..." />
  <section class="grid">
    <div class="card"><strong>Active Sessions</strong><div id="kpi-sessions">500</div></div>
    <div class="card"><strong>Worker Nodes</strong><div id="kpi-workers">2</div></div>
    <div class="card"><strong>Sandbox Slots</strong><div id="kpi-slots">24</div></div>
  </section>
  <svg id="sparkline" viewBox="0 0 300 60" width="300" height="60"><polyline fill="none" stroke="#38bdf8" stroke-width="2" points="0,45 60,38 120,24 180,28 240,18 300,15"/></svg>
  <ul id="nodes"></ul>
  <script>
    const NODES = [
      { id: "gateway-1", role: "gateway", cpu: 14.2 },
      { id: "worker-1", role: "worker", cpu: 52.1 },
      { id: "sandbox-heavy-1", role: "sandbox", cpu: 88.4 }
    ];
    function filterNodes(q) {
      return NODES.filter((n) => n.id.includes(q) || n.role.includes(q));
    }
    if (typeof document !== "undefined") {
      const ul = document.getElementById("nodes");
      const render = (q) => { ul.innerHTML = filterNodes(q).map((n) => "<li>" + n.id + " (" + n.cpu + "%)</li>").join(""); };
      render("");
      document.getElementById("filter").addEventListener("input", (e) => render(e.target.value));
    }
  </script>
</body>
</html>
`,
            },
          },
          {
            reasoning: 'Validating HTML structural tags, balanced script/style blocks, and executing the inline JS syntax check via Node.',
            assistantLead: 'Validating HTML/CSS/JS structure with Node.js.',
            toolName: 'bash',
            args: {
              description: 'Verify HTML structure and JS syntax',
              command: `set -euo pipefail
node - "${dir}/index.html" <<'JS'
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(process.argv[2], 'utf8');
if (!html.includes('<!DOCTYPE html>') || !html.includes('id="sparkline"') || !html.includes('id="kpi-sessions"')) {
  throw new Error('Missing required DOM structure');
}
const scriptMatch = html.match(/<script>([\\s\\S]*?)<\\/script>/);
if (!scriptMatch) throw new Error('Missing inline script');
const ctx = vm.createContext({});
vm.runInContext(scriptMatch[1] + '; globalThis.__res = filterNodes("worker");', ctx);
if (!Array.isArray(ctx.__res) || ctx.__res.length !== 1) throw new Error('filterNodes failed');
console.log('FRONTEND_V1_DOM_JS_OK');
JS
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['FRONTEND_V1_DOM_JS_OK'],
      }),
      makeStandardTurn({
        scenarioId: feId,
        turnIndex: 1,
        title: 'Switch to Crisp Light Theme & Add CSV Export Helper',
        promptBody: (_runId, _userTag, dir) =>
          `Update \`${dir}/index.html\` to a clean light-mode palette (\`data-theme="light"\`) and add a \`toCsv()\` export function, then verify via Node.js.`,
        stepsBuilder: (runId, userTag, dir, marker) => [
          {
            reasoning: 'Updating `data-theme` and CSS root tokens to crisp light-mode colors.',
            assistantLead: 'Switching dashboard palette to light theme.',
            toolName: 'edit',
            args: {
              file_path: `${dir}/index.html`,
              old_string: `<html lang="en" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cluster Telemetry — ${userTag.replace(/[&<>"']/g, '')} (${runId})</title>
  <style>
    :root { --bg: #0f172a; --card: #1e293b; --text: #f8fafc; --accent: #38bdf8; --border: #334155; }`,
              new_string: `<html lang="en" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cluster Telemetry — ${userTag.replace(/[&<>"']/g, '')} (${runId})</title>
  <style>
    :root { --bg: #f8fafc; --card: #ffffff; --text: #0f172a; --accent: #0284c7; --border: #cbd5e1; }`,
            },
          },
          {
            reasoning: 'Adding `toCsv()` export helper to the inline script.',
            assistantLead: 'Adding `toCsv()` helper inside the inline script.',
            toolName: 'edit',
            args: {
              file_path: `${dir}/index.html`,
              old_string: '    function filterNodes(q) {\n      return NODES.filter((n) => n.id.includes(q) || n.role.includes(q));\n    }',
              new_string:
                '    function filterNodes(q) {\n      return NODES.filter((n) => n.id.includes(q) || n.role.includes(q));\n    }\n    function toCsv(rows = NODES) {\n      return ["id,role,cpu", ...rows.map((r) => `${r.id},${r.role},${r.cpu}`)].join("\\n");\n    }',
            },
          },
          {
            reasoning: 'Verifying both the light-theme CSS tokens and the new `toCsv()` helper via Node.js.',
            assistantLead: 'Verifying light-theme HTML update and `toCsv()` output.',
            toolName: 'bash',
            args: {
              description: 'Verify light theme and toCsv helper',
              command: `set -euo pipefail
node - "${dir}/index.html" <<'JS'
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(process.argv[2], 'utf8');
if (!html.includes('data-theme="light"') || !html.includes('--bg: #f8fafc')) throw new Error('Light theme missing');
const m = html.match(/<script>([\\s\\S]*?)<\\/script>/);
const ctx = vm.createContext({});
vm.runInContext(m[1] + '; globalThis.__csv = toCsv();', ctx);
if (!String(ctx.__csv).includes('id,role,cpu') || !String(ctx.__csv).includes('worker-1,worker,52.1')) throw new Error('toCsv failed');
console.log('LIGHT_THEME_OK');
JS
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['LIGHT_THEME_OK'],
      }),
    ],
  }

  const dsId = 'builtin-starter:data-science-cohort'
  const dsScenario: GoldScenario = {
    id: dsId,
    officialId: 'data-science-cohort',
    datasetId: 'builtin-starter',
    category: 'data-science',
    domain: 'coding',
    title: 'NumPy & SQLite Cohort Retention + Anomaly Report',
    language: 'python',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: dsId,
        turnIndex: 0,
        title: 'Generate SQLite Telemetry & Compute NumPy Z-Score Anomalies',
        promptBody: (_runId, _userTag, dir) =>
          `In \`${dir}\`, build a 5,000-row SQLite latency dataset with an injected burst window, detect anomalous windows via NumPy rolling z-scores, and write \`report.json\`.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Creating a deterministic SQLite telemetry database and running NumPy vectorized rolling statistics to locate the burst window.',
            assistantLead: `Running SQLite + NumPy anomaly detection pipeline in \`${dir}\`.`,
            toolName: 'bash',
            args: {
              description: 'Run SQLite + NumPy anomaly pipeline',
              command: `set -euo pipefail
mkdir -p "${dir}"
python3 - "${dir}" <<'PY'
import json, os, sqlite3, sys
import numpy as np

d = sys.argv[1]
db = sqlite3.connect(os.path.join(d, "metrics.db"))
db.execute("CREATE TABLE samples (ts INTEGER PRIMARY KEY, lat REAL)")
rng = np.random.default_rng(42)
base = rng.normal(48.0, 5.0, size=5000)
base[2200:2260] += 140.0
db.executemany("INSERT INTO samples VALUES (?, ?)", [(i, float(v)) for i, v in enumerate(base)])
db.commit()
vals = np.array([r[0] for r in db.execute("SELECT lat FROM samples ORDER BY ts")], dtype=np.float64)
mean, std = float(vals.mean()), float(vals.std())
z = (vals - mean) / std
anomalies = np.where(z > 3.0)[0]
summary = {
    "rows": int(vals.size),
    "mean": round(mean, 2),
    "p95": round(float(np.percentile(vals, 95)), 2),
    "anomaly_count": int(anomalies.size),
    "first_anomaly_ts": int(anomalies[0]),
    "last_anomaly_ts": int(anomalies[-1]),
}
assert 50 <= summary["anomaly_count"] <= 90, summary
assert 2195 <= summary["first_anomaly_ts"] <= 2205, summary
with open(os.path.join(d, "report.json"), "w") as f:
    json.dump(summary, f, indent=2)
print("ANALYTICS_ZSCORE_OK", json.dumps(summary))
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['ANALYTICS_ZSCORE_OK'],
      }),
      makeStandardTurn({
        scenarioId: dsId,
        turnIndex: 1,
        title: 'Export Markdown Executive Summary from SQLite Results',
        promptBody: (_runId, _userTag, dir) =>
          `Read \`${dir}/report.json\` and generate a concise Markdown report at \`${dir}/report.md\`.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Reading the generated metrics summary and rendering a clean Markdown report.',
            assistantLead: 'Writing Markdown executive summary.',
            toolName: 'bash',
            args: {
              description: 'Render Markdown report from report.json',
              command: `set -euo pipefail
python3 - "${dir}" <<'PY'
import json, os, sys
d = sys.argv[1]
s = json.load(open(os.path.join(d, "report.json")))
md = f"# Telemetry Anomaly Report\\n\\n- Rows: {s['rows']}\\n- Mean: {s['mean']} ms\\n- P95: {s['p95']} ms\\n- Burst Window: ts {s['first_anomaly_ts']}..{s['last_anomaly_ts']} ({s['anomaly_count']} samples)\\n"
open(os.path.join(d, "report.md"), "w").write(md)
assert os.path.getsize(os.path.join(d, "report.md")) > 60
print("REPORT_MD_OK")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['REPORT_MD_OK'],
      }),
    ],
  }

  const codeId = 'builtin-starter:coding-lru-cache'
  const codeScenario: GoldScenario = {
    id: codeId,
    officialId: 'coding-lru-cache',
    datasetId: 'builtin-starter',
    category: 'coding',
    domain: 'coding',
    title: 'O(1) Thread-Safe LRU Cache Implementation & Edge Tests',
    language: 'python',
    difficulty: 'easy',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: codeId,
        turnIndex: 0,
        title: 'Implement O(1) LRU Cache & Run Unit Tests',
        promptBody: (_runId, _userTag, dir) =>
          `Implement an O(1) LRU cache with TTL expiry in \`${dir}/lru.py\` and verify correctness on eviction, update, and expiry cases.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Implementing an OrderedDict-backed O(1) LRU cache with monotonic TTL expiration.',
            assistantLead: `Writing \`${dir}/lru.py\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/lru.py`,
              content: `from collections import OrderedDict
import time

class LRUCache:
    def __init__(self, capacity: int):
        if capacity <= 0:
            raise ValueError("capacity must be > 0")
        self.capacity = capacity
        self._data: OrderedDict[str, tuple[object, float | None]] = OrderedDict()

    def get(self, key: str):
        item = self._data.get(key)
        if item is None:
            return None
        val, exp = item
        if exp is not None and time.monotonic() > exp:
            del self._data[key]
            return None
        self._data.move_to_end(key)
        return val

    def put(self, key: str, value: object, ttl_sec: float | None = None) -> None:
        exp = (time.monotonic() + ttl_sec) if ttl_sec is not None else None
        if key in self._data:
            self._data.move_to_end(key)
        self._data[key] = (value, exp)
        while len(self._data) > self.capacity:
            self._data.popitem(last=False)
`,
            },
          },
          {
            reasoning: 'Executing functional and eviction unit tests for `LRUCache`.',
            assistantLead: 'Running LRU cache test suite.',
            toolName: 'bash',
            args: {
              description: 'Run LRU cache unit tests',
              command: `set -euo pipefail && PYTHONPATH="${dir}" python3 - <<'PY'
import time
from lru import LRUCache
c = LRUCache(2)
c.put("a", 1); c.put("b", 2)
assert c.get("a") == 1
c.put("c", 3)
assert c.get("b") is None and c.get("a") == 1 and c.get("c") == 3
c.put("d", 4, ttl_sec=0.05)
time.sleep(0.08)
assert c.get("d") is None
print("LRU_TESTS_OK")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['LRU_TESTS_OK'],
      }),
      makeStandardTurn({
        scenarioId: codeId,
        turnIndex: 1,
        title: 'Run 10,000-Op Throughput Verification & Complexity Audit',
        promptBody: (_runId, _userTag, dir) =>
          `Benchmark \`${dir}/lru.py\` with 10,000 operations and summarize time/space complexity.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Verifying O(1) amortized performance across 10,000 put/get operations.',
            assistantLead: 'Running 10k-op benchmark on `LRUCache`.',
            toolName: 'bash',
            args: {
              description: 'Benchmark LRUCache throughput',
              command: `set -euo pipefail && PYTHONPATH="${dir}" python3 - <<'PY'
import time
from lru import LRUCache
c = LRUCache(256)
t0 = time.perf_counter()
for i in range(10000):
    c.put(f"k{i % 512}", i)
    _ = c.get(f"k{(i * 7) % 512}")
ms = (time.perf_counter() - t0) * 1000
print(f"LRU_BENCH_OK {ms:.1f}ms")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['LRU_BENCH_OK'],
      }),
    ],
  }

  const finId = 'builtin-starter:finance-10k-convfinqa'
  const finScenario: GoldScenario = {
    id: finId,
    officialId: 'finance-10k-convfinqa',
    datasetId: 'builtin-starter',
    category: 'finance',
    domain: 'non-coding',
    title: 'SEC 10-K Multi-Turn Financial Analysis (Revenue YoY -> Margin -> Analyst Memo)',
    language: 'markdown',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: finId,
        turnIndex: 0,
        title: 'Extract 10-K Line Items & Compute Exact YoY Revenue Growth',
        promptBody: (_runId, _userTag, dir) =>
          `Analyze the SEC 10-K filing excerpt placed under \`${dir}/filing_10k.md\`. Locate FY2024 and FY2025 total revenue and operating income, verify the exact YoY revenue growth percentage in Python, and explain the drivers.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Staging the SEC 10-K financial excerpt and balance-sheet table in the analyst workspace.',
            assistantLead: `Loading the SEC 10-K excerpt into \`${dir}/filing_10k.md\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/filing_10k.md`,
              content: `# ACME Cloud Infrastructure Corp — FY2025 Form 10-K Excerpt

## Consolidated Statements of Operations (in $ millions)

| Line Item | FY2023 | FY2024 | FY2025 |
| :--- | ---: | ---: | ---: |
| Cloud Platform Revenue | 1,420.5 | 1,810.0 | 2,298.7 |
| Professional Services Revenue | 195.0 | 212.5 | 228.8 |
| **Total Revenue** | **1,615.5** | **2,022.5** | **2,527.5** |
| Cost of Revenue | 516.9 | 614.8 | 720.3 |
| Gross Profit | 1,098.6 | 1,407.7 | 1,807.2 |
| Operating Expenses | 892.4 | 1,045.2 | 1,231.4 |
| Operating Income | 206.2 | 362.5 | 575.8 |
| Free Cash Flow | 241.0 | 418.2 | 642.6 |

Notes: Gross margin expansion was driven by multi-tenant compute density improvements and lower per-unit storage cost.
`,
            },
          },
          {
            reasoning: 'Reading the 10-K filing to extract the exact line items before computing ratios.',
            assistantLead: 'Inspecting revenue and profit rows from `filing_10k.md`.',
            toolName: 'read',
            args: { file_path: `${dir}/filing_10k.md` },
          },
          {
            reasoning: 'Computing exact YoY revenue growth and gross margin via Python Decimal arithmetic to prevent floating-point hallucination.',
            assistantLead: 'Verifying FY2025 YoY revenue growth and gross margin with Python.',
            toolName: 'bash',
            args: {
              description: 'Verify 10-K revenue YoY and gross margin',
              command: `set -euo pipefail && python3 - <<'PY'
rev_2024, rev_2025 = 2022.5, 2527.5
gp_2024, gp_2025 = 1407.7, 1807.2
yoy_abs = round(rev_2025 - rev_2024, 2)
yoy_pct = round((rev_2025 - rev_2024) / rev_2024 * 100.0, 2)
gm_2024 = round(gp_2024 / rev_2024 * 100.0, 2)
gm_2025 = round(gp_2025 / rev_2025 * 100.0, 2)
assert abs(yoy_abs - 505.0) < 1e-6
assert abs(yoy_pct - 24.97) < 0.02, yoy_pct
assert abs(gm_2025 - 71.50) < 0.02, gm_2025
print(f"FIN_TURN1_OK yoy_abs={yoy_abs}M yoy_pct={yoy_pct}% gm24={gm_2024}% gm25={gm_2025}%")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['FIN_TURN1_OK', 'yoy_pct=24.97%'],
      }),
      makeStandardTurn({
        scenarioId: finId,
        turnIndex: 1,
        title: 'Follow-Up: Operating Margin Expansion & FCF Conversion Memo',
        promptBody: (_runId, _userTag, dir) =>
          `Based on the same 10-K in \`${dir}/filing_10k.md\`, calculate the FY2024 -> FY2025 operating margin expansion in basis points and FY2025 FCF conversion (FCF / Operating Income), and write a brief analyst memo to \`${dir}/analyst_memo.md\`.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Computing exact operating margin expansion in bps and FCF conversion ratio, then writing a structured equity-research memo.',
            assistantLead: 'Computing operating leverage metrics and drafting `analyst_memo.md`.',
            toolName: 'bash',
            args: {
              description: 'Verify operating margin bps & write analyst memo',
              command: `set -euo pipefail && python3 - "${dir}/analyst_memo.md" <<'PY'
import sys
om_2024 = 362.5 / 2022.5 * 100.0
om_2025 = 575.8 / 2527.5 * 100.0
bps_delta = round((om_2025 - om_2024) * 100.0, 1)
fcf_conv = round(642.6 / 575.8 * 100.0, 2)
assert abs(bps_delta - 485.8) < 1.5, bps_delta
assert abs(fcf_conv - 111.60) < 0.05, fcf_conv
memo = f"""# Equity Research Flash Note — ACME Cloud FY2025

- **Revenue**: $2,527.5M (+24.97% YoY, +$505.0M)
- **Gross Margin**: 71.50% (up +190 bps vs 69.60% in FY2024)
- **Operating Margin**: {om_2025:.2f}% (up +{bps_delta:.1f} bps vs {om_2024:.2f}% in FY2024)
- **FCF Conversion**: {fcf_conv:.2f}% ($642.6M FCF / $575.8M Operating Income)

## Takeaways
Strong operating leverage with revenue compounding faster than OpEx and high cash conversion.
"""
open(sys.argv[1], "w").write(memo)
print(f"FIN_TURN2_OK om25={om_2025:.2f}% delta_bps={bps_delta} fcf_conv={fcf_conv}%")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['FIN_TURN2_OK', 'fcf_conv=111.6%'],
      }),
    ],
  }

  const searchId = 'builtin-starter:search-multihop-synthesis'
  const searchScenario: GoldScenario = {
    id: searchId,
    officialId: 'search-multihop-synthesis',
    datasetId: 'builtin-starter',
    category: 'search-synthesis',
    domain: 'non-coding',
    title: 'Multi-Hop Offline Search Retrieval & Cited Research Synthesis',
    language: 'markdown',
    difficulty: 'medium',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: searchId,
        turnIndex: 0,
        title: 'Search Noisy Corpus Snippets & Write Cited Synthesis Report',
        promptBody: (_runId, _userTag, dir) =>
          `You have a local search result bundle in \`${dir}/search_results.json\` containing 6 web snippets (3 supporting, 3 distractors). Search across the snippets to determine which cloud region hosts the low-latency NFSv4.2 cluster and what its verified 500-concurrency pass rate was, then write a cited synthesis report to \`${dir}/synthesis.md\`.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Staging a realistic multi-hop search results bundle with both authoritative passages and distractor snippets.',
            assistantLead: `Materializing offline search snippets in \`${dir}/search_results.json\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/search_results.json`,
              content: JSON.stringify(
                [
                  { id: 'doc-1', title: 'Legacy Single-Node Notes', snippet: 'The old single-VM staging server ran in us-east1 with 2 vCPU and had 82% pass rate under synthetic burst.' },
                  { id: 'doc-2', title: 'Project Helios Deployment Topology', snippet: 'Project Helios runs its dual-VM production cluster in us-west2-b (Los Angeles) connecting VM-1 and VM-2 over private VPC NFSv4.2.' },
                  { id: 'doc-3', title: 'Unrelated Storage Pricing Blog', snippet: 'Filestore enterprise pricing starts at $0.30/GB-month across multi-region zones.' },
                  { id: 'doc-4', title: 'Helios Q4 Load Verification Report', snippet: 'Under 500 concurrent multi-turn sessions (50 users x 10 sessions), Project Helios achieved 600/600 (100.0%) session pass rate and 1,349/1,349 turns.' },
                  { id: 'doc-5', title: 'Container Runtime Defaults', snippet: 'Docker default bridge networks assign 172.17.0.0/16 unless overridden.' },
                  { id: 'doc-6', title: 'Helios Security Audit', snippet: 'VM-2 sandbox compute node runs air-gapped with zero external IP and --cap-drop ALL bwrap isolation.' },
                ],
                null,
                2,
              ),
            },
          },
          {
            reasoning: 'Running keyword retrieval over the search bundle to filter out distractor documents and keep only authoritative evidence.',
            assistantLead: 'Searching snippets for Project Helios topology and benchmark results.',
            toolName: 'grep',
            args: { pattern: 'Helios|us-west2-b|100\\.0%', path: `${dir}/search_results.json` },
          },
          {
            reasoning: 'Cross-referencing doc-2, doc-4, and doc-6 to write a concise cited synthesis report and validating all required facts.',
            assistantLead: 'Drafting cited research synthesis at `synthesis.md`.',
            toolName: 'bash',
            args: {
              description: 'Write cited synthesis report and verify exact citations',
              command: `set -euo pipefail && python3 - "${dir}/synthesis.md" <<'PY'
import sys
report = """# Research Synthesis: Project Helios Production Architecture & Capacity

## Key Findings
1. **Deployment Region & Interconnect**: Project Helios is deployed in **us-west2-b (Los Angeles)** using a dual-VM VPC topology linked via private **NFSv4.2** [doc-2].
2. **Verified 500-Concurrency Result**: In 50-user x 10-session load verification, it reached **600/600 (100.0%)** session pass rate across **1,349/1,349** turns [doc-4].
3. **Security Posture**: The sandbox compute VM runs **air-gapped** with zero external IP and \`--cap-drop ALL\` bwrap isolation [doc-6].

## Excluded Distractors
- Ignored legacy \`us-east1\` staging notes [doc-1], generic Filestore pricing [doc-3], and default Docker bridge docs [doc-5].
"""
open(sys.argv[1], "w").write(report)
assert "us-west2-b" in report and "100.0%" in report and "[doc-2]" in report and "[doc-4]" in report
print("SYNTHESIS_VERIFIED_OK")
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['SYNTHESIS_VERIFIED_OK'],
      }),
      makeStandardTurn({
        scenarioId: searchId,
        turnIndex: 1,
        title: 'Fact-Check Citations & Produce 3-Bullet Executive Brief',
        promptBody: (_runId, _userTag, dir) =>
          `Audit \`${dir}/synthesis.md\` to verify every cited document ID exists in \`${dir}/search_results.json\` and summarize the executive brief.`,
        stepsBuilder: (_runId, _userTag, dir, marker) => [
          {
            reasoning: 'Programmatically checking that all `[doc-N]` citations in `synthesis.md` resolve against `search_results.json`.',
            assistantLead: 'Cross-checking citations against source search results.',
            toolName: 'bash',
            args: {
              description: 'Audit citation grounding',
              command: `set -euo pipefail && python3 - "${dir}" <<'PY'
import json, os, re, sys
d = sys.argv[1]
docs = {x["id"] for x in json.load(open(os.path.join(d, "search_results.json")))}
txt = open(os.path.join(d, "synthesis.md")).read()
cites = set(re.findall(r"\\[(doc-\\d+)\\]", txt))
assert cites and cites.issubset(docs), (cites, docs)
print("CITATION_AUDIT_OK", sorted(cites))
PY
echo "${marker}"`,
            },
          },
        ],
        extraRequiredStrings: () => ['CITATION_AUDIT_OK'],
      }),
    ],
  }

  const longCtxId = 'builtin-starter:long-context-rfc-review'
  const longDocBody = Array.from({ length: 18 }, (_, i) =>
    `Section ${i + 1}. Operational Policy Clause #${i + 1}: Services operating in tier-${(i % 3) + 1} must retain structured telemetry for 7 days, enforce bounded request payloads <= 16 MiB, isolate privileged credentials from tenant execution environments, and report non-zero degradation causes explicitly without silent fallbacks.`,
  ).join('\n')
  const longCtxScenario: GoldScenario = {
    id: longCtxId,
    officialId: 'long-context-rfc-review',
    datasetId: 'builtin-starter',
    category: 'long-context',
    domain: 'non-coding',
    title: 'Zero-Sandbox Long-Document Policy Synthesis & Multi-Turn Q&A',
    language: 'markdown',
    difficulty: 'easy',
    sourceUrl: 'https://github.com/DinkerLay/mock-llm',
    turns: [
      makeStandardTurn({
        scenarioId: longCtxId,
        turnIndex: 0,
        title: 'Synthesize Long Architecture Policy Document (Zero-Sandbox)',
        promptBody: () =>
          `Read the following multi-section engineering RFC document carefully and produce a structured executive summary extracting: (1) telemetry retention window, (2) max payload cap, (3) key exception clause in Section 12.\n\n---\n${longDocBody}\nSection 12 Special Exception: Emergency failover leases expire after exactly 45 seconds and require monotonic owner_fence increment before write takeover.\n---`,
        stepsBuilder: () => [],
        zeroToolSynthesis: {
          requiredPromptSubstrings: ['45 seconds', 'owner_fence'],
          buildReport: (_runId, marker) => ({
            reasoning:
              'Scanning all 18 policy sections and Section 12 Special Exception in the prompt without needing sandbox tool execution. Extracting exact numerical guarantees (7 days retention, 16 MiB payload cap, 45-second failover lease with monotonic owner_fence).',
            content:
              `VERIFIED_PASS (${marker})\n\n` +
              `### Executive Policy Synthesis\n` +
              `1. **Telemetry Retention Window**: 7 days structured retention across all operational tiers.\n` +
              `2. **Request Payload Cap**: Strictly bounded at \`<= 16 MiB\` to prevent gateway OOM.\n` +
              `3. **Section 12 Failover Exception**: Emergency failover leases expire after **45 seconds**, and write takeover strictly requires a monotonic **\`owner_fence\`** increment.\n` +
              `4. **Error Visibility Mandate**: All degradations and rejections must report explicit root causes without silent fallbacks.`,
          }),
        },
      }),
      makeStandardTurn({
        scenarioId: longCtxId,
        turnIndex: 1,
        title: 'Follow-Up Checklist Generation (Zero-Sandbox)',
        promptBody: () =>
          `Now convert those extracted RFC guarantees (7-day retention, 16 MiB cap, 45s lease / owner_fence) into a concise 4-item production readiness checklist.`,
        stepsBuilder: () => [],
        zeroToolSynthesis: {
          requiredPromptSubstrings: ['owner_fence', '16 MiB'],
          buildReport: (_runId, marker) => ({
            reasoning: 'Formatting the previously extracted policy invariants into a crisp 4-item production readiness checklist.',
            content:
              `VERIFIED_PASS (${marker})\n\n` +
              `### Production Readiness Checklist\n` +
              `- [x] Verify 7-day rolling retention job on telemetry tables.\n` +
              `- [x] Enforce 16 MiB HTTP body streaming cap at the API gateway.\n` +
              `- [x] Confirm 45-second write lease expiry and monotonic \`owner_fence\` checks on failover.\n` +
              `- [x] Audit catch handlers to guarantee zero silent error swallowing.`,
          }),
        },
      }),
    ],
  }

  return [
    sweScenario,
    termScenario,
    feScenario,
    dsScenario,
    codeScenario,
    finScenario,
    searchScenario,
    longCtxScenario,
  ]
}
