/**
 * Unified Deterministic Multi-Turn Trace Compiler.
 *
 * Compiles ANY synced `SyncedTaskRecord` (across all 8 categories: SWE-bench Verified,
 * Terminal-Bench 4.1/2.1/Science/3.0/Pro, SciCode, BigCodeBench, DS-1000, Design2Code,
 * HumanEval+, MBPP+, Aider Polyglot, ConvFinQA, DocFinQA, DeepResearch-9K, HotpotQA,
 * AA-LCR) into the single canonical `GoldScenario` multi-turn interface.
 */

import type { GoldScenario, GoldStep, GoldTurn, SyncedTaskRecord } from './types.js'
import { makeStandardTurn } from './datasets/builtin-starter.js'

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

/** POSIX single-quote escaping safe for arbitrary strings (prevents $(), backticks, quotes). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Enforce strict relative path containment (rejects `..`, NUL bytes, and absolute escapes). */
export function assertSafeRelPath(relPath: string): string {
  if (relPath.includes('\0')) {
    throw new Error(`Unsafe NUL byte in relative path: "${relPath}"`)
  }
  const trimmed = relPath.replace(/^\/+/, '')
  const segments = trimmed.split('/').filter((s) => s.length > 0 && s !== '.')
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Unsafe relative path traversal rejected: "${relPath}"`)
  }
  return segments.join('/')
}

function asStr(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

/**
 * 1. Classic & Data-Science Code Verification (`humaneval-plus`, `mbpp-plus`, `bigcodebench`, `ds-1000`, `aider-polyglot`).
 * Compiled into a 2-turn engineering trace:
 *   Turn 1: Unpack fixture -> stream official solution at 200 tok/s -> run official test suite.
 *   Turn 2: Inspect generated files, line count & deterministic re-verification audit.
 */
function compileCodeVerify(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const instruction = asStr(p.instruction, rec.title)
  const solutionPath = assertSafeRelPath(asStr(p.solutionPath, 'solution.py'))
  const solutionCode = asStr(p.solutionCode)
  const setupFiles = asRecord(p.setupFiles) // { relativePath: utf8Content }
  const verifyCmd = asStr(p.verifyCommand, 'python3 -m pytest -q')
  const verifierLabel = asStr(p.verifierType, 'unittest')

  const setupFileEntries = Object.entries(setupFiles).filter(([, v]) => typeof v === 'string') as [string, string][]
  const setupScript = setupFileEntries
    .map(([relPath, content]) => {
      const safeRel = assertSafeRelPath(relPath)
      const qRel = shellQuote(safeRel)
      return `mkdir -p "$(dirname -- ${qRel})" && printf '%s' '${b64(content)}' | base64 -d > ${qRel}`
    })
    .join('\n')

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Implement & Verify ${rec.officialId} (${rec.datasetId})`,
      promptBody: (_runId, _userTag, dir) =>
        `[${rec.datasetId} | ${rec.language}] Solve official task \`${rec.officialId}\` inside \`${dir}\` and pass the official ${verifierLabel} test suite.\n\n${instruction.slice(0, 2400)}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        const steps: GoldStep[] = []
        if (setupFileEntries.length > 0) {
          steps.push({
            reasoning: `Materializing the official ${rec.datasetId} test harness and starter files for "${rec.officialId}" inside isolated workspace "${dir}".`,
            assistantLead: `Setting up official ${rec.datasetId} workspace fixtures in \`${dir}\`.`,
            toolName: 'bash',
            args: {
              description: `Stage official fixtures for ${rec.officialId}`,
              command: `set -euo pipefail\nmkdir -p ${qDir}\ncd ${qDir}\n${setupScript}\necho "FIXTURE_READY"`,
            },
            // Fixture unpacking may contain large upstream EvalPlus test arrays -> unpaced
            paceArgs: false,
          })
        }
        steps.push({
          reasoning: `Authoring the verified implementation for "${rec.officialId}" in \`${dir}/${solutionPath}\` according to the problem specification and edge-case constraints.`,
          assistantLead: `Writing the implementation to \`${dir}/${solutionPath}\`.`,
          toolName: 'write',
          args: {
            file_path: `${dir}/${solutionPath}`,
            content: solutionCode,
          },
          // ALL agent-authored code strictly paces at configured tok/s!
          paceArgs: true,
        })
        steps.push({
          reasoning: `Executing the official ${verifierLabel} verification suite inside the tenant sandbox to confirm functional correctness.`,
          assistantLead: `Running the official ${verifierLabel} verification suite for \`${rec.officialId}\`.`,
          toolName: 'bash',
          args: {
            description: `Run official verifier for ${rec.officialId}`,
            command: `set -euo pipefail\ncd ${qDir}\n${verifyCmd}\necho ${shellQuote(marker)}`,
          },
          paceArgs: true,
        })
        return steps
      },
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Artifact & Complexity Audit (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `Inspect the generated files under \`${dir}\`, verify workspace hygiene and line counts, and summarize time/space complexity for \`${rec.officialId}\`.`,
      stepsBuilder: (_runId, _userTag, dir, marker) => [
        {
          reasoning: `Checking workspace artifacts, file sizes, and sandbox hygiene inside "${dir}" before delivering the final complexity summary.`,
          assistantLead: `Auditing generated artifacts under \`${dir}\`.`,
          toolName: 'bash',
          args: {
            description: `Audit workspace artifacts for ${rec.officialId}`,
            command: `set -euo pipefail && cd ${shellQuote(dir)} && wc -l -- ${shellQuote(solutionPath)} && find . -maxdepth 2 -type f | sed -n '1,20p' && echo ${shellQuote(marker)}`,
          },
          paceArgs: true,
        },
      ],
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 2. Terminal Engineering & Scientific Terminal Workflows (`terminal-bench-*`).
 * Compiled into a 2-turn multi-step trace:
 *   Turn 1: Stage task environment -> Explore directory tree -> Stream solution script -> Run official pytest verifier.
 *   Turn 2: Workspace artifact & disk footprint audit.
 */
function compileTerminalScript(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const instruction = asStr(p.instruction, rec.title)
  const envTarB64 = asStr(p.envTarB64)
  const solveSh = asStr(p.solveScript)
  const testFiles = asRecord(p.testFiles)
  const testCmd = asStr(p.testCommand, 'pytest -q tests/')

  const testEntries = Object.entries(testFiles).filter(([, v]) => typeof v === 'string') as [string, string][]
  const unpackTests = testEntries
    .map(([relPath, content]) => {
      const safeRel = assertSafeRelPath(relPath)
      const qRel = shellQuote(safeRel)
      return `mkdir -p "$(dirname -- ${qRel})" && printf '%s' '${b64(content)}' | base64 -d > ${qRel}`
    })
    .join('\n')

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Explore, Solve & Verify ${rec.officialId}`,
      promptBody: (_runId, _userTag, dir) =>
        `[${rec.datasetId}] Solve official terminal task \`${rec.officialId}\` inside \`${dir}\`. Inspect the workspace layout, apply your engineering solution, and pass the official verifier.\n\n${instruction.slice(0, 2600)}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        const steps: GoldStep[] = []
        const stageCmd = envTarB64
          ? `set -euo pipefail\nmkdir -p ${qDir}\ncd ${qDir}\nprintf '%s' ${shellQuote(envTarB64)} | base64 -d | tar -xzf -\n${unpackTests}\necho "ENV_STAGED"`
          : `set -euo pipefail\nmkdir -p ${qDir}\ncd ${qDir}\n${unpackTests}\necho "ENV_STAGED"`
        steps.push({
          reasoning: `Staging the official ${rec.datasetId} workspace fixtures for "${rec.officialId}".`,
          assistantLead: `Initializing workspace fixtures in \`${dir}\`.`,
          toolName: 'bash',
          args: { description: `Stage fixtures for ${rec.officialId}`, command: stageCmd },
          paceArgs: false,
        })
        steps.push({
          reasoning: `Inspecting the materialized workspace tree and available toolchain before executing the fix.`,
          assistantLead: `Inspecting workspace files in \`${dir}\`.`,
          toolName: 'bash',
          args: {
            description: `Explore workspace tree for ${rec.officialId}`,
            command: `cd ${qDir} && pwd && ls -la && find . -maxdepth 2 -not -path "*/.*" | sed -n '1,40p'`,
          },
          paceArgs: true,
        })
        steps.push({
          reasoning: `Writing the engineering solution script \`solve_task.sh\` for "${rec.officialId}" based on the workspace inspection.`,
          assistantLead: `Writing solution script to \`${dir}/solve_task.sh\`.`,
          toolName: 'write',
          args: { file_path: `${dir}/solve_task.sh`, content: solveSh },
          paceArgs: true,
        })
        steps.push({
          reasoning: `Executing \`solve_task.sh\` and running the official verifier inside the isolated sandbox.`,
          assistantLead: `Executing solution and running official verifier for \`${rec.officialId}\`.`,
          toolName: 'bash',
          args: {
            description: `Execute solution and verify ${rec.officialId}`,
            command: `set -euo pipefail\ncd ${qDir}\nbash solve_task.sh\n${testCmd}\necho ${shellQuote(marker)}`,
          },
          paceArgs: true,
        })
        return steps
      },
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Workspace Artifact & Disk Hygiene Audit (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `Confirm the solution artifacts persisted inside \`${dir}\` and report workspace disk usage.`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        return [
          {
            reasoning: `Verifying persisted workspace artifacts and disk footprint under "${dir}".`,
            assistantLead: `Auditing workspace artifacts and disk footprint.`,
            toolName: 'bash',
            args: {
              description: `Audit workspace artifacts for ${rec.officialId}`,
              command: `set -euo pipefail && test -d ${qDir} && test -f ${shellQuote(`${dir}/solve_task.sh`)} && du -sh -- ${qDir} && ls -la -- ${qDir} | head -n 20 && echo ${shellQuote(marker)}`,
            },
            paceArgs: true,
          },
        ]
      },
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 3. Real Open-Source Repo Bugfix (`swe-bench-verified` pure-Python repos).
 * Authentic 2-turn SWE debugging loop:
 *   Turn 1: Checkout repo @ base_commit from read-only `/opt/swe-repos` -> apply official test_patch -> run FAIL_TO_PASS test (real failure!) -> grep/read patched source file.
 *   Turn 2: Stream official gold_patch at 200 tok/s -> apply patch -> re-run official pytest (real PASS!).
 */
function compileSwePatch(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const repo = asStr(p.repo)
  const repoSlug = repo.replace(/[^a-zA-Z0-9._/-]/g, '').replace('/', '__')
  const baseCommit = asStr(p.baseCommit)
  const problemStatement = asStr(p.problemStatement, rec.title)
  const testPatch = asStr(p.testPatch)
  const goldPatch = asStr(p.goldPatch)
  const testCommand = asStr(p.testCommand, 'pytest -q')
  const patchedFiles = asStrArray(p.patchedFiles)
  const primaryFile = assertSafeRelPath(patchedFiles[0] ?? 'README.md')

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Checkout ${repo} @ ${baseCommit.slice(0, 7)}, Reproduce Failing Test & Inspect Code`,
      promptBody: (_runId, _userTag, dir) =>
        `[SWE-bench Verified | ${repo}] Investigate GitHub issue \`${rec.officialId}\` in \`${dir}\`. Checkout the repository at \`${baseCommit.slice(0, 10)}\`, reproduce the failing test case, and inspect the relevant source files.\n\n${problemStatement.slice(0, 2400)}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        return [
          {
            reasoning: `Checking out read-only cached mirror of ${repo} at base commit ${baseCommit.slice(0, 10)} into isolated workspace "${dir}" and applying the official reproduction test patch.`,
            assistantLead: `Preparing ${repo} at \`${baseCommit.slice(0, 10)}\` and staging reproduction test.`,
            toolName: 'bash',
            args: {
              description: `Checkout ${repo} at ${baseCommit.slice(0, 10)}`,
              command: `set -euo pipefail
REPO_MIRROR=${shellQuote(`/opt/swe-repos/${repoSlug}.git`)}
test -d "$REPO_MIRROR" || { echo "MISSING_SWE_REPO_MIRROR:$REPO_MIRROR"; exit 2; }
rm -rf -- ${qDir}
git -c safe.directory='*' clone --shared --no-checkout "$REPO_MIRROR" ${qDir} >/dev/null 2>&1
cd ${qDir}
git -c safe.directory='*' checkout --quiet ${shellQuote(baseCommit)}
printf '%s' '${b64(testPatch)}' | base64 -d > .swe_test.patch
git -c safe.directory='*' apply --whitespace=nowarn .swe_test.patch
echo "SWE_CHECKOUT_OK"`,
            },
            paceArgs: false,
          },
          {
            reasoning: `Running the failing test suite to confirm the reported bug reproduces before modifying repository code.`,
            assistantLead: `Reproducing the reported failure in \`${repo}\`.`,
            toolName: 'bash',
            args: {
              description: `Reproduce FAIL_TO_PASS failure for ${rec.officialId}`,
              command: `set -euo pipefail
cd ${qDir}
if (${testCommand}); then
  echo "UNEXPECTED_PRE_PASS"
  exit 1
else
  echo "SWE_REPRODUCED_FAIL_OK"
fi`,
            },
            paceArgs: true,
          },
          {
            reasoning: `Inspecting the target source file \`${primaryFile}\` implicated by the traceback.`,
            assistantLead: `Reading \`${dir}/${primaryFile}\` to pinpoint the root cause.`,
            toolName: 'bash',
            args: {
              description: `Inspect target source file ${primaryFile}`,
              command: `set -euo pipefail && cd ${qDir} && head -n 80 -- ${shellQuote(primaryFile)} && echo ${shellQuote(marker)}`,
            },
            paceArgs: true,
          },
        ]
      },
      extraRequiredStrings: () => ['SWE_REPRODUCED_FAIL_OK'],
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Apply Patch & Verify Official Test Suite Passes (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `Now apply your fix to \`${dir}\`, confirm \`git diff --stat\`, and re-run the official test suite to verify the issue is resolved.`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        return [
          {
            reasoning: `Authoring the unified diff fix for ${patchedFiles.join(', ') || primaryFile} to resolve ${rec.officialId}.`,
            assistantLead: `Writing unified patch to \`${dir}/.swe_fix.patch\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/.swe_fix.patch`,
              content: goldPatch,
            },
            paceArgs: true,
          },
          {
            reasoning: `Applying the patch cleanly with \`git apply\` and running the official test command to verify FAIL_TO_PASS now succeeds.`,
            assistantLead: `Applying fix and running official regression tests for \`${rec.officialId}\`.`,
            toolName: 'bash',
            args: {
              description: `Apply patch and verify ${rec.officialId}`,
              command: `set -euo pipefail
cd ${qDir}
git -c safe.directory='*' apply --whitespace=nowarn .swe_fix.patch
git -c safe.directory='*' diff --stat
${testCommand}
echo "SWE_PATCH_PASS_OK"
echo ${shellQuote(marker)}`,
            },
            paceArgs: true,
          },
        ]
      },
      extraRequiredStrings: () => ['SWE_PATCH_PASS_OK'],
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 4. SciCode Native Multi-Turn Scientific Computing (`scicode`).
 * Every subproblem becomes its own sequential dependent turn inside the SAME session!
 */
function compileSciCodeMultiTurn(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const rawSteps = Array.isArray(p.subproblems) ? (p.subproblems as Array<Record<string, unknown>>) : []
  const preamble = asStr(p.preamble, 'import numpy as np\n')

  const turns: GoldTurn[] = rawSteps.map((sub, idx) => {
    const stepTitle = asStr(sub.title, `Subproblem ${idx + 1}`)
    const stepPrompt = asStr(sub.prompt, stepTitle)
    const stepCode = asStr(sub.solutionCode)
    const stepTestCode = asStr(sub.testCode)
    return makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: idx,
      title: `SciCode Step ${idx + 1}/${rawSteps.length}: ${stepTitle}`,
      promptBody: (_runId, _userTag, dir) =>
        `[SciCode | ${rec.officialId} | Step ${idx + 1}/${rawSteps.length}] Continue building \`${dir}/scicode_sol.py\`.\n\n${stepPrompt.slice(0, 2200)}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        const steps: GoldStep[] = []
        if (idx === 0) {
          steps.push({
            reasoning: `Initializing \`${dir}/scicode_sol.py\` with required scientific Python imports and step 1 implementation.`,
            assistantLead: `Writing Step 1 implementation to \`${dir}/scicode_sol.py\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/scicode_sol.py`,
              content: `${preamble.trimEnd()}\n\n${stepCode.trimEnd()}\n`,
            },
            paceArgs: true,
          })
        } else {
          steps.push({
            reasoning: `Appending Step ${idx + 1} scientific implementation to \`${dir}/scicode_sol.py\`, building on prior verified functions.`,
            assistantLead: `Appending Step ${idx + 1} function to \`${dir}/scicode_sol.py\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/step_${idx + 1}.py`,
              content: `${stepCode.trimEnd()}\n`,
            },
            paceArgs: true,
          })
        }
        steps.push({
          reasoning: `Executing the official SciCode unit test for Step ${idx + 1} against \`${dir}/scicode_sol.py\`.`,
          assistantLead: `Running SciCode Step ${idx + 1} unit tests.`,
          toolName: 'bash',
          args: {
            description: `Verify SciCode ${rec.officialId} step ${idx + 1}`,
            command: `set -euo pipefail
mkdir -p ${qDir}
cd ${qDir}
${idx > 0 ? `printf '\\n' >> scicode_sol.py && cat "step_${idx + 1}.py" >> scicode_sol.py` : 'true'}
printf '%s' '${b64(stepTestCode)}' | base64 -d > "test_step_${idx + 1}.py"
PYTHONPATH=. python3 "test_step_${idx + 1}.py"
echo "SCICODE_STEP_${idx + 1}_OK"
echo ${shellQuote(marker)}`,
          },
          paceArgs: false,
        })
        return steps
      },
      extraRequiredStrings: () => [`SCICODE_STEP_${idx + 1}_OK`],
    })
  })

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 5. Design2Code Real Webpage HTML/CSS Generation (`design2code`).
 * Turn 1: Stream real official HTML/CSS webpage at 200 tok/s -> Node structural DOM/CSS verification.
 * Turn 2: Real iterative HTML update adding `data-verified-page` metadata + re-verify!
 */
function compileDesign2Code(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const htmlCode = asStr(p.htmlCode)
  const requiredTags = asStrArray(p.requiredTags)
  const summaryPrompt = asStr(p.instruction, `Build webpage ${rec.officialId} faithfully in HTML/CSS.`)

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Author Webpage HTML/CSS (${rec.officialId}) & Verify Structure`,
      promptBody: (_runId, _userTag, dir) =>
        `[Design2Code | ${rec.officialId}] Implement the complete standalone webpage in \`${dir}/index.html\` and run automated HTML/CSS structure validation.\n\n${summaryPrompt.slice(0, 1800)}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => [
        {
          reasoning: `Authoring the complete HTML/CSS layout for Design2Code page "${rec.officialId}" in \`${dir}/index.html\`.`,
          assistantLead: `Writing webpage source to \`${dir}/index.html\`.`,
          toolName: 'write',
          args: { file_path: `${dir}/index.html`, content: htmlCode },
          paceArgs: true,
        },
        {
          reasoning: `Running Node.js structural validation to confirm DOM hierarchy, CSS blocks, and non-empty body rendering.`,
          assistantLead: `Validating HTML structure for \`${rec.officialId}\`.`,
          toolName: 'bash',
          args: {
            description: `Validate HTML/CSS structure for ${rec.officialId}`,
            command: `set -euo pipefail && node - ${shellQuote(`${dir}/index.html`)} '${b64(JSON.stringify(requiredTags))}' <<'MLLM_NODE_EOF'
const fs = require('node:fs');
const html = fs.readFileSync(process.argv[2], 'utf8');
const tags = JSON.parse(Buffer.from(process.argv[3], 'base64').toString('utf8'));
const lower = html.toLowerCase();
if (html.length < 150) throw new Error('HTML too short');
if (!lower.includes('<html') && !lower.includes('<body') && !lower.includes('<div')) {
  throw new Error('Missing root HTML elements');
}
for (const t of tags) {
  if (!lower.includes('<' + t.toLowerCase())) throw new Error('Missing expected tag: ' + t);
}
console.log('DESIGN2CODE_DOM_OK bytes=' + html.length);
MLLM_NODE_EOF
echo ${shellQuote(marker)}`,
          },
          paceArgs: true,
        },
      ],
      extraRequiredStrings: () => ['DESIGN2CODE_DOM_OK'],
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Iterative Accessibility & Responsive Enhancement (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `Add a responsive print/audit metadata tag (\`<meta name="x-design2code-verified" data-verified-page="${rec.officialId}" ... />\`) to \`${dir}/index.html\` and verify clean HTML metrics.`,
      stepsBuilder: (_runId, _userTag, dir, marker) => [
        {
          reasoning: `Updating \`${dir}/index.html\` with \`x-design2code-verified\` / \`data-verified-page\` accessibility metadata and confirming asset byte footprint.`,
          assistantLead: `Applying iterative HTML enhancement and re-verifying \`${dir}/index.html\`.`,
          toolName: 'bash',
          args: {
            description: `Apply iterative HTML update and verify ${rec.officialId}`,
            command: `set -euo pipefail && node - ${shellQuote(`${dir}/index.html`)} '${b64(rec.officialId)}' <<'MLLM_NODE_EOF'
const fs = require('node:fs');
const p = process.argv[2];
const id = Buffer.from(process.argv[3], 'base64').toString('utf8').replace(/[&<>"']/g, '');
let html = fs.readFileSync(p, 'utf8');
const meta = '<meta name="x-design2code-verified" data-verified-page="' + id + '" content="' + id + '" />';
html = html.includes('</head>') ? html.replace('</head>', meta + '\\n</head>') : meta + '\\n' + html;
fs.writeFileSync(p, html, 'utf8');
const updated = fs.readFileSync(p, 'utf8');
if (!updated.includes('x-design2code-verified') || !updated.includes('data-verified-page="' + id + '"')) {
  throw new Error('Meta tag missing');
}
console.log('DESIGN2CODE_ITER_OK bytes=' + html.length);
MLLM_NODE_EOF
echo ${shellQuote(marker)}`,
          },
          paceArgs: true,
        },
      ],
      extraRequiredStrings: () => ['DESIGN2CODE_ITER_OK'],
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 6. Native Multi-Turn SEC 10-K Financial Reasoning (`convfinqa`, `docfinqa`).
 * Stages real 10-K text+table -> grep/read -> Python execution of official `turn_program` -> exact numeric tolerance verification!
 */
function compileFinanceMultiTurn(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const docMarkdown = asStr(p.documentMarkdown)
  const rawTurns = Array.isArray(p.turns) ? (p.turns as Array<Record<string, unknown>>) : []

  const turns: GoldTurn[] = rawTurns.map((t, idx) => {
    const question = asStr(t.question)
    const pythonExpr = asStr(t.pythonCheck)
    const expectedAnswer = asStr(t.expectedAnswer)
    const programStr = asStr(t.program)
    return makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: idx,
      title: `Financial Q${idx + 1}/${rawTurns.length}: ${question.slice(0, 64)}`,
      promptBody: (_runId, _userTag, dir) =>
        idx === 0
          ? `[${rec.datasetId} | SEC 10-K Analysis] Review the financial filing in \`${dir}/filing_10k.md\`, verify the exact calculation in Python, and answer:\n\n**Question 1**: ${question}`
          : `[${rec.datasetId} | Follow-Up ${idx + 1}] Continuing from the same SEC 10-K filing in \`${dir}/filing_10k.md\`, compute and explain:\n\n**Question ${idx + 1}**: ${question}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        const qFiling = shellQuote(`${dir}/filing_10k.md`)
        const verifyScript = `${dir}/verify_fin_t${idx}.py`
        const qVerifyScript = shellQuote(verifyScript)
        const steps: GoldStep[] = []
        if (idx === 0) {
          steps.push({
            reasoning: `Staging the official SEC 10-K financial document and table into \`${dir}/filing_10k.md\`.`,
            assistantLead: `Loading the 10-K financial filing into \`${dir}/filing_10k.md\`.`,
            toolName: 'bash',
            args: {
              description: `Stage SEC 10-K filing for ${rec.officialId}`,
              command: `set -euo pipefail && mkdir -p ${qDir} && printf '%s' '${b64(docMarkdown)}' | base64 -d > ${qFiling} && wc -l -- ${qFiling}`,
            },
            paceArgs: false,
          })
          steps.push({
            reasoning: `Reading the staged 10-K financial filing to locate the exact line items and reporting units.`,
            assistantLead: `Inspecting \`${dir}/filing_10k.md\`.`,
            toolName: 'bash',
            args: {
              description: `Read 10-K excerpt for ${rec.officialId}`,
              command: `head -n 60 -- ${qFiling}`,
            },
            paceArgs: true,
          })
        }
        steps.push({
          reasoning: `Executing the exact financial formula (${programStr || 'verified numeric expression'}) in Python to verify the answer "${expectedAnswer}" without arithmetic error.`,
          assistantLead: `Running Python financial verification for Turn ${idx + 1}.`,
          toolName: 'bash',
          args: {
            description: `Compute and verify financial metric for Turn ${idx + 1}`,
            command: `set -euo pipefail
mkdir -p ${qDir}
printf '%s' '${b64(pythonExpr)}' | base64 -d > ${qVerifyScript}
python3 -- ${qVerifyScript}
python3 -c 'import base64, sys; print("FIN_VERIFIED_OK answer=" + base64.b64decode(sys.argv[1]).decode("utf8"))' '${b64(expectedAnswer)}'
echo ${shellQuote(marker)}`,
          },
          paceArgs: true,
        })
        return steps
      },
      extraRequiredStrings: () => ['FIN_VERIFIED_OK'],
    })
  })

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 7. Offline Multi-Hop Search Retrieval & Cited Research Synthesis (`deepresearch-9k`, `hotpotqa`).
 * Stages supporting + distractor search snippets -> runs local retrieval -> writes cited Markdown synthesis -> verifies exact answer & citations!
 */
function compileSearchSynthesis(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const question = asStr(p.question, rec.title)
  const answer = asStr(p.answer)
  const searchQueries = asStrArray(p.searchQueries)
  const snippets = Array.isArray(p.snippets) ? (p.snippets as Array<Record<string, unknown>>) : []
  const synthesisMd = asStr(p.synthesisMarkdown)

  // Slice BEFORE regex-escaping so a trailing backslash can never be split mid-escape!
  const queryRegex = (searchQueries[0] || answer || 'summary')
    .slice(0, 60)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Search Corpus & Synthesize Cited Research Report (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `[${rec.datasetId} | Multi-Hop Search Synthesis] Search the offline search-result bundle in \`${dir}/corpus.json\`, filter distractors, answer the research query with exact source citations, and write \`${dir}/research_report.md\`.\n\n**Query**: ${question}`,
      stepsBuilder: (_runId, _userTag, dir, marker) => {
        const qDir = shellQuote(dir)
        return [
          {
            reasoning: `Materializing the offline multi-hop search corpus (${snippets.length} candidate results) into \`${dir}/corpus.json\`.`,
            assistantLead: `Loading search results bundle into \`${dir}/corpus.json\`.`,
            toolName: 'bash',
            args: {
              description: `Stage offline search corpus for ${rec.officialId}`,
              command: `set -euo pipefail && mkdir -p ${qDir} && printf '%s' '${b64(JSON.stringify(snippets, null, 2))}' | base64 -d > ${shellQuote(`${dir}/corpus.json`)} && echo "CORPUS_READY"`,
            },
            paceArgs: false,
          },
          {
            reasoning: `Searching the corpus with keyword query "${queryRegex}" to surface supporting documents and discard noisy distractors.`,
            assistantLead: `Querying offline search snippets in \`${dir}/corpus.json\`.`,
            toolName: 'grep',
            args: { pattern: queryRegex, path: `${dir}/corpus.json` },
            paceArgs: true,
          },
          {
            reasoning: `Synthesizing the retrieved evidence into a structured cited Markdown report containing the verified finding "${answer}".`,
            assistantLead: `Writing cited research synthesis to \`${dir}/research_report.md\`.`,
            toolName: 'write',
            args: {
              file_path: `${dir}/research_report.md`,
              content: synthesisMd,
            },
            paceArgs: true,
          },
          {
            reasoning: `Verifying that \`${dir}/research_report.md\` contains the exact verified answer and valid document citations.`,
            assistantLead: `Validating answer grounding and citations in \`${dir}/research_report.md\`.`,
            toolName: 'bash',
            args: {
              description: `Verify research synthesis grounding for ${rec.officialId}`,
              command: `set -euo pipefail && python3 - ${shellQuote(`${dir}/research_report.md`)} '${b64(answer)}' <<'MLLM_PY_EOF'
import base64, sys
txt = open(sys.argv[1]).read().lower()
ans = base64.b64decode(sys.argv[2]).decode('utf8').strip().lower()
assert ans in txt, f"Expected answer {ans!r} not found in synthesis"
assert "[doc-" in txt, "Missing document citation"
print("SEARCH_SYNTHESIS_OK")
MLLM_PY_EOF
echo ${shellQuote(marker)}`,
            },
            paceArgs: true,
          },
        ]
      },
      extraRequiredStrings: () => ['SEARCH_SYNTHESIS_OK'],
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Audit Citation Coverage & Extract Executive Summary (${rec.officialId})`,
      promptBody: (_runId, _userTag, dir) =>
        `Verify all citations in \`${dir}/research_report.md\` resolve against \`${dir}/corpus.json\` and summarize the conclusion in 3 bullet points.`,
      stepsBuilder: (_runId, _userTag, dir, marker) => [
        {
          reasoning: `Cross-checking every citation reference in \`${dir}/research_report.md\` against \`${dir}/corpus.json\`.`,
          assistantLead: `Auditing citation integrity against source snippets.`,
          toolName: 'bash',
          args: {
            description: `Audit citations for ${rec.officialId}`,
            command: `set -euo pipefail && python3 - ${shellQuote(dir)} <<'MLLM_PY_EOF'
import json, os, re, sys
d = sys.argv[1]
ids = {x["id"] for x in json.load(open(os.path.join(d, "corpus.json")))}
txt = open(os.path.join(d, "research_report.md")).read()
cites = set(re.findall(r"\\[(doc-\\d+)\\]", txt))
assert cites and cites.issubset(ids), (cites, ids)
print("CITATION_CHECK_OK", len(cites))
MLLM_PY_EOF
echo ${shellQuote(marker)}`,
          },
          paceArgs: true,
        },
      ],
      extraRequiredStrings: () => ['CITATION_CHECK_OK'],
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

/**
 * 8. Zero-Heavy-Sandbox Long-Context Document Synthesis (`aa-lcr` / long-doc Q&A).
 * Stresses Worker RAM, SSE streaming, WebSocket broadcast & PostgreSQL large event persistence with 0 sandbox calls!
 */
function compileLongContextQa(rec: SyncedTaskRecord): GoldScenario {
  const p = rec.payload
  const documentText = asStr(p.documentText)
  const question = asStr(p.question, rec.title)
  const answer = asStr(p.answer)
  const reasoningBody = asStr(
    p.reasoning,
    `Analyzing the long-context document (${documentText.length} chars) to locate the exact supporting passage and answer "${question}".`,
  )
  const anchor = asStr(p.promptAnchor, answer.slice(0, 24))

  const turns: GoldTurn[] = [
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 0,
      title: `Long-Context Reading & Synthesis (${rec.officialId})`,
      promptBody: () =>
        `[${rec.datasetId} | Long-Context Synthesis] Read the full source document below and provide a well-structured answer with key supporting facts.\n\n**Question**: ${question}\n\n---\n${documentText}\n---`,
      stepsBuilder: () => [],
      zeroToolSynthesis: {
        requiredPromptSubstrings: anchor ? [anchor] : [],
        buildReport: (_runId, marker) => ({
          reasoning: reasoningBody,
          content:
            `VERIFIED_PASS (${marker})\n\n` +
            `### Long-Context Synthesis — ${rec.officialId}\n` +
            `- **Verified Answer**: ${answer}\n` +
            `- **Document Length Processed**: ${documentText.length.toLocaleString()} characters\n` +
            `- **Analysis**: Cross-checked the relevant clauses in the provided source material and confirmed consistency with the question constraints.`,
        }),
      },
    }),
    makeStandardTurn({
      scenarioId: rec.id,
      turnIndex: 1,
      title: `Follow-Up Executive Summary (${rec.officialId})`,
      promptBody: () =>
        `Condense your previous finding ("${answer.slice(0, 80)}") into a concise 3-bullet executive briefing suitable for leadership review.`,
      stepsBuilder: () => [],
      zeroToolSynthesis: {
        requiredPromptSubstrings: [],
        buildReport: (_runId, marker) => ({
          reasoning: `Distilling the verified long-context answer into a concise 3-bullet executive briefing.`,
          content:
            `VERIFIED_PASS (${marker})\n\n` +
            `### Executive Briefing\n` +
            `- **Core Finding**: ${answer}\n` +
            `- **Source Scope**: Derived directly from \`${rec.officialId}\` (${rec.datasetId}).\n` +
            `- **Confidence**: Grounded directly in the supplied context with zero external assumptions.`,
        }),
      },
    }),
  ]

  return {
    id: rec.id,
    officialId: rec.officialId,
    datasetId: rec.datasetId,
    category: rec.category,
    domain: rec.domain,
    title: rec.title,
    language: rec.language,
    difficulty: rec.difficulty,
    sourceUrl: rec.sourceUrl,
    turns,
  }
}

export function compileSyncedRecord(rec: SyncedTaskRecord): GoldScenario {
  switch (rec.kind) {
    case 'code-verify':
      return compileCodeVerify(rec)
    case 'terminal-script':
      return compileTerminalScript(rec)
    case 'swe-patch':
      return compileSwePatch(rec)
    case 'scicode-multiturn':
      return compileSciCodeMultiTurn(rec)
    case 'design2code-html':
      return compileDesign2Code(rec)
    case 'finance-multiturn':
      return compileFinanceMultiTurn(rec)
    case 'search-synthesis':
      return compileSearchSynthesis(rec)
    case 'long-context-qa':
      return compileLongContextQa(rec)
  }
}
