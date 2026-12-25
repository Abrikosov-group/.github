import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(".github/workflows/review-all.yml", "utf8");
const codexController = readFileSync(".github/review/run-codex-review.mjs", "utf8");
const caller = readFileSync("workflow-templates/review-all.yml", "utf8");
const organizationCaller = readFileSync(".github/workflows/review-all-trigger.yml", "utf8");
const contributing = readFileSync("CONTRIBUTING.md", "utf8");
const pullRequestTemplate = readFileSync(".github/pull_request_template.md", "utf8");
const reviewedWorkflowSha = "ce8a887cbb97fd01afcc65384d34046431613dd9";
const organizationWorkflowSha = "b1172d4e62e14898ac9deaa56ed4e6ad42bee5f2";
const reviewToolsAction = "Abrikosov-group/.github/.github/actions/review-tools@a159ff2d43c4ac52e35aceca7d9f2f602156095a";
const reviewToolsDigest = createHash("sha256")
  .update(readFileSync(".github/actions/review-tools/tools.sha256"))
  .digest("hex");
const emptyManifestHash = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

function binaryCoverageMarker(files = 0, hash = emptyManifestHash) {
  return `<!-- review-binary-coverage:sha256=${hash};files=${files} -->`;
}

function extractJob(source, jobId) {
  const match = source.match(new RegExp(`\\n  ${jobId}:[\\s\\S]*?(?=\\n  [a-z][a-z0-9-]*:|$)`, "u"));
  assert.ok(match, `job ${jobId} не найден`);
  return match[0];
}

function extractRunScript(source, stepName) {
  const lines = source.split("\n");
  const nameIndex = lines.findIndex((line) => line === `      - name: ${stepName}`);
  assert.notEqual(nameIndex, -1, `step ${stepName} не найден`);

  const runIndex = lines.findIndex((line, index) => index > nameIndex && line === "        run: |");
  assert.notEqual(runIndex, -1, `run-блок step ${stepName} не найден`);

  const body = [];
  for (const line of lines.slice(runIndex + 1)) {
    if (line.startsWith("          ")) {
      body.push(line.slice(10));
    } else if (line === "") {
      body.push("");
    } else {
      break;
    }
  }
  return body.join("\n");
}

function executeRunScript({
  source = workflow,
  stepName,
  env,
  event = {},
  ghMock,
  commandMocks = {},
  files = {},
}) {
  const root = mkdtempSync(join(tmpdir(), "organizational-review-test-"));
  try {
    const bin = join(root, "bin");
    const eventPath = join(root, "event.json");
    const outputPath = join(root, "output.txt");
    const summaryPath = join(root, "summary.md");
    const ghLogPath = join(root, "gh.log");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), ghMock, "utf8");
    chmodSync(join(bin, "gh"), 0o755);
    for (const [name, script] of Object.entries(commandMocks)) {
      writeFileSync(join(bin, name), script, "utf8");
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(eventPath, JSON.stringify(event), "utf8");
    writeFileSync(outputPath, "", "utf8");
    writeFileSync(summaryPath, "", "utf8");
    writeFileSync(ghLogPath, "", "utf8");
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }

    const result = spawnSync("bash", ["-c", extractRunScript(source, stepName)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_WORKSPACE: root,
        RUNNER_TEMP: root,
        REVIEW_TOOLS_DIR: join(process.cwd(), ".github/review"),
        MOCK_NODE_BIN: process.execPath,
        GITHUB_REPOSITORY: "Abrikosov-group/project",
        GITHUB_RUN_ID: "15", GITHUB_RUN_ATTEMPT: "1", PR_NUMBER: "17",
        BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40),
        CODEX_FALLBACK_MODEL: "reserve-test", DEEPSEEK_MODEL: "deepseek-other",
        MOCK_GH_LOG: ghLogPath,
        TRUSTED_WORKFLOW_REPOSITORY: "Abrikosov-group/.github",
        TRUSTED_WORKFLOW_SHA: reviewedWorkflowSha,
        BINARY_MANIFEST_SHA256: emptyManifestHash,
        BINARY_FILES: "0",
        CODEX_BINARY_FILES: "0",
        CODEX_BINARY_SUMMARY: "Исключённых бинарных файлов нет.",
        CODEX_BINARY_MANIFEST_SHA256: emptyManifestHash,
        CLAUDE_BINARY_FILES: "0",
        CLAUDE_BINARY_SUMMARY: "Исключённых бинарных файлов нет.",
        CLAUDE_BINARY_MANIFEST_SHA256: emptyManifestHash,
        CLAUDE_REVIEW_MODEL: "claude-sonnet-5",
        CLAUDE_MODEL_LABEL: "Claude Sonnet 5",
        CODEX_REQUESTED_MODEL: "gpt-6.3-astra",
        CODEX_MODEL_LABEL: "GPT-6.3 Astra",
        CODEX_REQUESTED_MODEL_LABEL: "GPT-6.3 Astra",
        CODEX_FALLBACK_ENABLED: "false",
        CODEX_ACCOUNT_PROFILE_ROOT: "",
        PROFILE_CHECK: "ok",
        EXECUTION_FILE: join(root, "execution.json"),
        REVIEW_ROOT: join(root, "review"),
        ...env,
      },
    });

    return {
      ...result,
      outputs: readFileSync(outputPath, "utf8"),
      summary: readFileSync(summaryPath, "utf8"),
      ghLog: readFileSync(ghLogPath, "utf8"),
      reviewProfile: existsSync(join(root, "review/output/profile.json"))
        ? JSON.parse(readFileSync(join(root, "review/output/profile.json"), "utf8"))
        : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const contextGhMock = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "\${MOCK_GH_LOG}"
case "$*" in
  *"/issues/comments/"*) printf '%s\n' "\${MOCK_COMMENT_JSON}" ;;
  *"/collaborators/"*"/permission"*) printf '%s\n' "\${MOCK_PERMISSION:-write}" ;;
  *"/pulls/"*) printf '%s\n' "\${MOCK_PR_JSON}" ;;
  *) echo "unexpected gh call: $*" >&2; exit 64 ;;
esac
`;

const acknowledgementGhMock = `#!/usr/bin/env bash
set -uo pipefail
printf '%s\n' "$*" >> "\${MOCK_GH_LOG}"
args="$*"
if [[ "\${args}" == *"--method DELETE"* ]]; then
  if [[ -n "\${MOCK_DELETE_FAILURE_ID:-}" &&
        "\${args}" == *"/reactions/\${MOCK_DELETE_FAILURE_ID}"* ]]; then
    exit 1
  fi
elif [[ "\${args}" == *"--method POST"* && "\${args}" == *"/reactions"* ]]; then
  if [[ -n "\${MOCK_POST_FAILURE_CONTENT:-}" &&
        "\${args}" == *"content=\${MOCK_POST_FAILURE_CONTENT}"* ]]; then
    exit 1
  fi
  printf '{}\n'
elif [[ "\${args}" == *"/reactions"* ]]; then
  printf '%s\n' "\${MOCK_REACTIONS_JSON:-[[]]}"
elif [[ "\${args}" == *"/issues/comments/"* ]]; then
  printf '%s\n' "\${MOCK_COMMENT_JSON}"
elif [[ "\${args}" == *"/collaborators/"*"/permission"* ]]; then
  printf '%s\n' "\${MOCK_PERMISSION:-write}"
elif [[ "\${args}" == *"/pulls/"* ]]; then
  printf '%s\n' "\${MOCK_PR_JSON}"
else
  echo "unexpected gh call: \${args}" >&2
  exit 64
fi
`;

const statusGhMock = `#!/usr/bin/env bash
set -uo pipefail
printf '%s\n' "$*" >> "\${MOCK_GH_LOG}"
args="$*"
if [[ "\${args}" == *"--method DELETE"* ]]; then
  if [[ -n "\${MOCK_DELETE_FAILURE_ID:-}" &&
        "\${args}" == *"/reactions/\${MOCK_DELETE_FAILURE_ID}"* ]]; then
    exit 1
  fi
elif [[ "\${args}" == *"--method POST"* && "\${args}" == *"/reactions"* ]]; then
  printf '{}\n'
elif [[ "\${args}" == *"/reactions"* ]]; then
  printf '%s\n' "\${MOCK_REACTIONS_JSON:-[[]]}"
elif [[ "\${args}" == *"/issues/17/comments?"* ]]; then
  printf '%s\n' "\${MOCK_STATUS_COMMENTS_JSON:-[[]]}"
elif [[ "\${args}" == *"--method POST"* && "\${args}" == *"/issues/17/comments"* ]]; then
  printf '{"id":99}\n'
elif [[ "\${args}" == *"--method PATCH"* && "\${args}" == *"/issues/comments/"* ]]; then
  printf '{}\n'
elif [[ "\${args}" == *"--method POST"* && "\${args}" == *"/statuses/"* ]]; then
  printf '{}\n'
else
  echo "unexpected gh call: \${args}" >&2
  exit 64
fi
`;

const markerGhMock = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "\${MOCK_GH_LOG}"
if [[ "$*" == "auth setup-git" ]]; then
  exit 0
elif [[ "$*" == *"/reviews?"* ]]; then
  printf '%s\n' "\${MOCK_REVIEWS_JSON}"
elif [[ "$*" == *"/pulls/17"* ]]; then
  printf '%s\n' "\${MOCK_PR_JSON}"
else
  echo "unexpected gh call: $*" >&2
  exit 64
fi
`;

const finishStatusGhMock = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "\${MOCK_GH_LOG}"
if [[ "$*" == *"/pulls/17"* ]]; then
  count_file="\${RUNNER_TEMP}/finish-pr-read-count"
  read_count=0
  [[ ! -f "\${count_file}" ]] || read_count="$(<"\${count_file}")"
  read_count=$((read_count + 1))
  printf '%s\n' "\${read_count}" > "\${count_file}"
  changed=false
  if [[ -n "\${MOCK_PR_CHANGE_AFTER_READS:-}" &&
        "\${read_count}" -gt "\${MOCK_PR_CHANGE_AFTER_READS}" ]]; then
    changed=true
  fi
  state="\${MOCK_PR_STATE:-open}"
  draft="\${MOCK_PR_DRAFT:-false}"
  base_sha="\${MOCK_CURRENT_BASE_SHA:-\${BASE_SHA}}"
  head_sha="\${MOCK_CURRENT_HEAD_SHA:-\${HEAD_SHA}}"
  if [[ "\${changed}" == "true" ]]; then
    state="\${MOCK_CHANGED_PR_STATE:-closed}"
    draft="\${MOCK_CHANGED_PR_DRAFT:-false}"
    base_sha="\${MOCK_CHANGED_BASE_SHA:-\${base_sha}}"
    head_sha="\${MOCK_CHANGED_HEAD_SHA:-\${head_sha}}"
  fi
  printf '{"state":"%s","draft":%s,"base":{"sha":"%s"},"head":{"sha":"%s"}}\n' \
    "\${state}" "\${draft}" "\${base_sha}" "\${head_sha}"
elif [[ "$*" == *"--method PATCH"* && "$*" == *"/issues/comments/99"* ]]; then
  printf '{}\n'
elif [[ "$*" == *"--method POST"* && "$*" == *"/statuses/"* ]]; then
  printf '{}\n'
else
  echo "unexpected gh call: $*" >&2
  exit 64
fi
`;

const gitHeadMock = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  "rev-parse HEAD") printf '%s\n' "\${BASE_SHA}" ;;
  "rev-parse FETCH_HEAD") printf '%s\n' "\${HEAD_SHA}" ;;
  fetch*) ;;
  "merge-base --is-ancestor "*) ;;
  "merge-base "*) printf '%s\n' "\${BASE_SHA}" ;;
  diff*) printf '%s\n' 'diff --git a/file.txt b/file.txt' ;;
  *) echo "unexpected git call: $*" >&2; exit 64 ;;
esac
`;

const codexInputNodeMock = `#!/usr/bin/env bash
set -euo pipefail
script="$1"
shift
case "\${script}" in
  *review-history.mjs) exec "$MOCK_NODE_BIN" "$script" "$@" ;;
  *prepare-codex-input.mjs)
    diff_path=''
    manifest_path=''
    while (( $# > 0 )); do
      case "$1" in
        --base-sha|--merge-base-sha|--head-sha) shift 2 ;;
        --diff-path) diff_path="$2"; shift 2 ;;
        --manifest-path) manifest_path="$2"; shift 2 ;;
        *) echo "unexpected node argument: $1" >&2; exit 64 ;;
      esac
    done
    mkdir -p "$(dirname "\${diff_path}")" "$(dirname "\${manifest_path}")"
    printf '%s\n' 'diff --git a/file.txt b/file.txt' > "\${diff_path}"
    printf '{"schemaVersion":2,"baseSha":"%s","mergeBaseSha":"%s","headSha":"%s","binaryManifestSha256":"%s","files":[]}\n' \
      "\${BASE_SHA}" "\${BASE_SHA}" "\${HEAD_SHA}" '${emptyManifestHash}' > "\${manifest_path}"
    printf '{"diffBytes":%s,"manifestBytes":%s,"binaryFiles":0,"binaryManifestSha256":"%s"}\n' \
      "$(wc -c < "\${diff_path}")" "$(wc -c < "\${manifest_path}")" '${emptyManifestHash}'
    ;;
  *) echo "unexpected node script: \${script}" >&2; exit 64 ;;
esac
`;

function contextEnv(overrides = {}) {
  return {
    CALLER_REPOSITORY: "Abrikosov-group/project",
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    COMMENT_ID: "0",
    COMMAND: "/review-all",
    AUTHOR_ASSOCIATION: "",
    EXPECTED_HEAD_SHA: "",
    TRIGGER: "automatic",
    TRIGGER_ACTOR: "alice",
    EVENT_NAME: "pull_request_target",
    EVENT_ACTION: "synchronize",
    AUTOMATIC_BASE_REFS: "main",
    MANUAL_BASE_REFS: "*",
    TRUSTED_AUTOMATIC_BOT_LOGINS: "",
    MOCK_PERMISSION: "write",
    ...overrides,
  };
}

function prFixture({
  baseRef = "main",
  baseSha = "a".repeat(40),
  headSha = "b".repeat(40),
  headRepository = "Abrikosov-group/project",
  state = "open",
  draft = false,
  authorLogin = "pr-author",
  authorId = 101,
} = {}) {
  return JSON.stringify({
    state,
    draft,
    user: { login: authorLogin, id: authorId },
    base: { ref: baseRef, sha: baseSha },
    head: { sha: headSha, repo: { full_name: headRepository } },
  });
}

function automaticEvent(headSha, baseRef = "main", changes, headRepository = "Abrikosov-group/project") {
  const event = {
    pull_request: {
      number: 17,
      base: { ref: baseRef },
      head: { sha: headSha, repo: { full_name: headRepository } },
      draft: false,
    },
  };
  if (changes !== undefined) {
    event.changes = changes;
  }
  return event;
}

function reaction(id, content, login = "github-actions[bot]") {
  return { id, content, user: { login } };
}

function slurpedReactions(...reactions) {
  return JSON.stringify([reactions]);
}

function commandCommentFixture() {
  return JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "alice" },
    author_association: "MEMBER",
  });
}

function acknowledgementEnv(overrides = {}) {
  return {
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    COMMENT_ID: "91",
    TRIGGER_ACTOR: "alice",
    AUTHOR_ASSOCIATION: "MEMBER",
    RUN_ATTEMPT: "1",
    MOCK_COMMENT_JSON: commandCommentFixture(),
    MOCK_PR_JSON: prFixture(),
    MOCK_REACTIONS_JSON: slurpedReactions(),
    ...overrides,
  };
}

function statusEnv(overrides = {}) {
  return {
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    COMMAND_COMMENT_ID: "91",
    COMMENT_ID: "91",
    TRIGGER: "manual",
    MODE: "all",
    HEAD_SHA: "b".repeat(40),
    RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
    REACTION_GH_TOKEN: "test-reaction-token",
    REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
    REUSE_EXISTING_REVIEWS: "true",
    REVIEW_GATE_CONTEXT: "",
    ...overrides,
  };
}

test("организационный workflow запускает только Codex и Claude", () => {
  assert.match(workflow, /codex_model:[\s\S]*?default: gpt-6\.3-astra\n/u);
  assert.match(workflow, /claude_model:[\s\S]*?default: claude-opus-5-6\n/u);
  assert.doesNotMatch(workflow, /@codex review/u);
  assert.doesNotMatch(workflow, /\/gemini\s+review/iu);
  assert.doesNotMatch(workflow, /gemini_url|dispatch-gemini/iu);
  assert.match(workflow, /\/review-all/u);
  assert.match(workflow, /\/review-claude/u);
});

test("Codex использует подписочный вход и xhigh на настраиваемом защищённом Runner", () => {
  const codexJob = extractJob(workflow, "analyze-codex");
  assert.match(codexJob, /runs-on:\n\s+group: \$\{\{ inputs\.(?:codex_runner_group \|\| inputs\.)?review_runner_group \}\}\n\s+labels: \$\{\{ inputs\.codex_runner_label \}\}/u);
  assert.match(workflow, /EXPECTED_RUNNER_NAME: \$\{\{ inputs\.expected_codex_runner_name \}\}/u);
  assert.match(workflow, /codex login status/u);
  assert.match(codexController, /primaryModel: process\.env\.REVIEW_MODEL/u);
  assert.match(codexController, /model_reasoning_effort="xhigh"/u);
  assert.match(codexController, /web_search="disabled"/u);
  assert.match(codexJob, /REVIEW_MODEL: \$\{\{ needs\.context\.outputs\.codex_model \}\}/u);
  assert.match(workflow, /codex_runner_group:[\s\S]*?default: ""/u);
  assert.match(workflow, /expected_codex_runner_names:[\s\S]*?default: ""/u);
  assert.match(workflow, /command -v flock/u);
  assert.match(workflow, /test "\$\{REPOSITORY\}" != "Abrikosov-group\/\.github"/u);
  assert.doesNotMatch(workflow, /OPENAI_API_KEY/u);
  assert.match(
    workflow,
    /REVIEW_DISPATCH_TOKEN:\n\s+description: Устаревший совместимый секрет; новое ревью его не использует\n\s+required: false/u,
  );
  assert.doesNotMatch(workflow, /secrets\.REVIEW_DISPATCH_TOKEN/u);
});

test("jobs подписочных CLI и оркестрации закреплены за group, label и точным именем", () => {
  const serviceJobs = [
    "context",
    "start-status",
    "prepare-codex",
    "publish-codex",
    "publish-claude",
    "finish-status",
  ];
  const modelJobs = [
    ["analyze-codex", "codex_runner_label", "expected_codex_runner_name", "Codex"],
    ["analyze-claude", "claude_runner_label", "expected_claude_runner_name", "Claude"],
  ];

  for (const input of [
    "review_runner_group",
    "orchestration_runner_label",
    "codex_runner_label",
    "claude_runner_label",
    "expected_orchestration_runner_name",
    "expected_codex_runner_name",
    "expected_claude_runner_name",
  ]) {
    assert.match(
      workflow,
      new RegExp(`${input}:\\n\\s+description: [^\\n]+\\n\\s+required: true\\n\\s+type: string`, "u"),
    );
  }

  for (const jobId of serviceJobs) {
    const job = extractJob(workflow, jobId);
    assert.match(job, /runs-on:\n\s+group: \$\{\{ inputs\.review_runner_group \}\}\n\s+labels: \$\{\{ inputs\.orchestration_runner_label \}\}/u);
    assert.match(job, /steps:\n\s+- name: Проверить доверенный Runner оркестрации/u);
    assert.match(job, /EXPECTED_RUNNER_NAME: \$\{\{ inputs\.expected_orchestration_runner_name \}\}/u);
  }

  for (const [jobId, labelInput, nameInput, displayName] of modelJobs) {
    const job = extractJob(workflow, jobId);
    assert.match(
      job,
      new RegExp(`runs-on:\\n\\s+group: \\$\\{\\{ inputs\\.(?:codex_runner_group \\|\\| inputs\\.)?review_runner_group \\}\\}\\n\\s+labels: \\$\\{\\{ inputs\\.${labelInput} \\}\\}`, "u"),
    );
    assert.match(job, new RegExp(`steps:\\n\\s+- name: Проверить доверенный Runner ${displayName}`, "u"));
    assert.match(job, new RegExp(`EXPECTED_RUNNER_NAME: \\$\\{\\{ inputs\\.${nameInput} \\}\\}`, "u"));
  }

  assert.doesNotMatch(workflow, /runs-on: \$\{\{ inputs\.[a-z_]+_runner_label \}\}/u);
  for (const jobId of [...serviceJobs, ...modelJobs.map(([jobId]) => jobId)]) {
    assert.doesNotMatch(extractJob(workflow, jobId), /runs-on: (?:ubuntu|windows|macos)-/u);
  }
});

test("DeepSeek изолирован от подписочных ролей и не добавляет ожидание в парный статус", () => {
  const analyze = extractJob(workflow, "analyze-deepseek");
  const publish = extractJob(workflow, "publish-deepseek");
  assert.match(workflow, /deepseek_enabled:[\s\S]*?default: false\n\s+type: boolean/u);
  assert.match(workflow, /DEEPSEEK_API_KEY:[\s\S]*?required: false/u);
  assert.match(analyze, /if: inputs.deepseek_enabled && needs.context.outputs.mode == 'all'/u);
  assert.match(analyze, /needs: \[context, start-status, prepare-codex\]/u);
  for (const job of [analyze, publish]) {
    assert.match(job, /runs-on:\n\s+group: \$\{\{ inputs\.review_runner_group \}\}\n\s+labels: \$\{\{ inputs\.orchestration_runner_label \}\}/u);
    assert.match(job, /steps:\n\s+- name: Проверить доверенный Runner оркестрации/u);
    assert.match(job, /EXPECTED_RUNNER_NAME: \$\{\{ inputs\.expected_orchestration_runner_name \}\}/u);
    assert.doesNotMatch(job, /runs-on: (?:ubuntu|windows|macos)-/u);
  }
  assert.doesNotMatch(analyze, /pull-requests: write|issues: write|contents: write|CLAUDE_CODE_OAUTH_TOKEN/u);
  assert.ok(analyze.includes("uses: " + reviewToolsAction));
  assert.doesNotMatch(analyze, /ref:.*head_sha|npm |\.\/pr-head|run-codex-review/u);
  assert.match(publish, /if: needs.analyze-deepseek.outputs.state == 'completed'/u);
  assert.doesNotMatch(publish, /DEEPSEEK_API_KEY/u);
  assert.doesNotMatch(extractJob(workflow, "finish-status").split("    env:")[0], /deepseek/u);
  assert.match(extractJob(workflow, "prepare-codex"), /if: steps.input.outputs.needed == 'true' \|\| inputs.deepseek_enabled/u);
});

test("повторно используемый Codex не запускается снова, но готовит полный вход третьей роли", () => {
  const baseSha = "a".repeat(40), headSha = "b".repeat(40);
  const result = executeRunScript({
    stepName: "Проверить дубликат и подготовить вход модели",
    ghMock: markerGhMock,
    commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    env: {
      REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", BASE_SHA: baseSha, HEAD_SHA: headSha,
      TRIGGER: "automatic", REVIEW_PUBLISHER_LOGIN: "github-actions[bot]", REUSE_EXISTING_REVIEWS: "true", DEEPSEEK_ENABLED: "true",
      MOCK_PR_JSON: prFixture({ baseSha, headSha }),
      MOCK_REVIEWS_JSON: JSON.stringify([[{ id: 101, commit_id: headSha, user: { login: "github-actions[bot]" },
        body: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}` }]]),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.outputs, /^needed=false$/mu);
  assert.doesNotMatch(result.outputs, /^needed=true$/mu);
  assert.match(result.summary, /Итоговый prompt:/u);
});

test("безопасный вход Codex строится от доказанного merge base", () => {
  const prepareJob = extractJob(workflow, "prepare-codex");
  assert.match(workflow, /git fetch --no-tags --no-recurse-submodules/u);
  assert.match(workflow, /origin "refs\/pull\/\$\{PR_NUMBER\}\/head"/u);
  assert.match(workflow, /merge_base="\$\(git merge-base "\$\{BASE_SHA\}" "\$\{HEAD_SHA\}"\)"/u);
  assert.match(workflow, /git merge-base --is-ancestor/u);
  assert.match(workflow, /prepare-codex-input\.mjs/u);
  assert.match(workflow, /--base-sha "\$\{BASE_SHA\}"/u);
  assert.match(workflow, /--merge-base-sha "\$\{merge_base\}"/u);
  assert.match(workflow, /--head-sha "\$\{HEAD_SHA\}"/u);
  assert.ok(prepareJob.includes("uses: " + reviewToolsAction));
  assert.doesNotMatch(workflow, /job\.workflow_repository|job\.workflow_sha/u);
  assert.doesNotMatch(workflow, /git diff --binary/u);
  assert.match(workflow, /"\$\{merge_base\}" "\$\{HEAD_SHA\}"/u);
  assert.match(workflow, /BEGIN UNTRUSTED BINARY MANIFEST/u);
  assert.match(workflow, /binary-manifest\.json/u);
  assert.match(workflow, /prompt_size="\$\(wc -c < "\$\{input_dir\}\/prompt\.txt" \| tr -d '\[:space:\]'\)"/u);
  assert.match(workflow, /if \(\( projected_prompt_size > 524288 \)\)/u);
  assert.ok(
    workflow.indexOf("projected_prompt_size > 524288") <
      workflow.indexOf('write_prompt \\\n            "${input_dir}/binary-manifest.json"'),
  );
  assert.doesNotMatch(workflow, /application\/vnd\.github\.diff/u);
});

test("исполняемый организационный код закреплён полными SHA", () => {
  assert.doesNotMatch(workflow, /\n\s+ref: main\s*$/mu);
  const expectedJobs = ["prepare-codex", "analyze-deepseek", "publish-deepseek", "publish-codex", "analyze-claude", "publish-claude"];
  for (const jobId of expectedJobs) {
    const job = extractJob(workflow, jobId);
    assert.ok(job.includes("uses: " + reviewToolsAction));
    assert.ok(job.includes("manifest-sha256: " + reviewToolsDigest));
  }
  assert.equal(workflow.split("uses: " + reviewToolsAction).length - 1, expectedJobs.length);
  assert.doesNotMatch(workflow, /_review_infra|repository: \$\{\{ inputs\.trusted_workflow_repository/u);
  assert.doesNotMatch(workflow, /job\.workflow_repository|job\.workflow_sha/u);
  assert.match(
    caller,
    /Abrikosov-group\/\.github\/\.github\/workflows\/review-all\.yml@[0-9a-f]{40}/u,
  );
  assert.match(
    organizationCaller,
    /Abrikosov-group\/\.github\/\.github\/workflows\/review-all\.yml@[0-9a-f]{40}/u,
  );
  assert.doesNotMatch(caller, /review-all\.yml@main/u);
  assert.doesNotMatch(organizationCaller, /review-all\.yml@main/u);
  const reviewedWorkflowReference =
    `Abrikosov-group/.github/.github/workflows/review-all.yml@${reviewedWorkflowSha}`;
  const organizationWorkflowReference =
    `Abrikosov-group/.github/.github/workflows/review-all.yml@${organizationWorkflowSha}`;
  assert.equal(caller.split(reviewedWorkflowReference).length - 1, 2);
  assert.equal(organizationCaller.split(organizationWorkflowReference).length - 1, 2);
});

test("центральный caller передаёт полный контракт доверенных runner", () => {
  const expectedInputs = [
    "automatic_base_refs: main",
    'manual_base_refs: "*"',
    "review_runner_group: sawabook-review",
    "orchestration_runner_label: sawabook-review-orchestration",
    "codex_runner_label: sawabook-review-codex",
    "claude_runner_label: sawabook-review-claude",
    "expected_orchestration_runner_name: sawabook-review-orchestration-179-198-117-215",
    "expected_codex_runner_name: sawabook-review-codex-179-198-117-215",
    "expected_claude_runner_name: sawabook-review-claude-179-198-117-215",
    "trusted_workflow_repository: Abrikosov-group/.github",
    "codex_model: gpt-6.3-astra",
    "claude_model: claude-opus-5-6",
    `trusted_workflow_sha: ${organizationWorkflowSha}`,
    "codex_fallback_enabled: true",
    "deepseek_enabled: true",
    "review_gate_context: ИИ-ревью",
  ];

  for (const jobId of ["manual-review", "automatic-review"]) {
    const job = extractJob(organizationCaller, jobId);
    const lines = job.split("\n");
    for (const input of expectedInputs) {
      assert.ok(lines.includes(`      ${input}`), `${jobId}: отсутствует ${input}`);
    }
    assert.ok(job.includes('      DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}'));
  }

  const manualJob = extractJob(organizationCaller, "manual-review");
  assert.match(
    manualJob,
    new RegExp(`uses: Abrikosov-group/\\.github/\\.github/workflows/review-all\\.yml@${organizationWorkflowSha}`, "u"),
  );
  assert.match(manualJob, /trusted_workflow_repository: Abrikosov-group\/\.github/u);
  assert.match(
    manualJob,
    new RegExp(`trusted_workflow_sha: ${organizationWorkflowSha}`, "u"),
  );
  assert.match(manualJob, /reuse_existing_reviews: false/u);
  assert.doesNotMatch(manualJob, /Canary нового ИИ-ревью/u);

  const automaticJob = extractJob(organizationCaller, "automatic-review");
  assert.match(
    automaticJob,
    new RegExp(`uses: Abrikosov-group/\\.github/\\.github/workflows/review-all\\.yml@${organizationWorkflowSha}`, "u"),
  );
  assert.match(automaticJob, /reuse_existing_reviews: true/u);
  assert.doesNotMatch(automaticJob, /Canary нового ИИ-ревью/u);
});

test("центральный caller разрешает status-права reusable workflow", () => {
  const callerPermissions = organizationCaller.match(
    /\npermissions:\n([\s\S]*?)\njobs:/u,
  )?.[1];
  assert.ok(callerPermissions, "top-level permissions центрального caller не найдены");
  assert.match(callerPermissions, /^  actions: read$/mu);
  assert.match(callerPermissions, /^  statuses: write$/mu);

  for (const jobId of ["start-status", "finish-status"]) {
    const job = extractJob(workflow, jobId);
    assert.match(job, /permissions:[\s\S]*?statuses: write/u);
  }
});

test("Codex не получает shell, плагины, GitHub-токен или checkout PR", () => {
  const codexJob = workflow.match(/\n  analyze-codex:[\s\S]*?(?=\n  publish-codex:)/u)?.[0];
  const modelStep = codexJob?.match(
    /\n      - name: Выполнить изолированное ревью Codex без инструментов[\s\S]*?(?=\n      - name:)/u,
  )?.[0];

  assert.ok(codexJob);
  assert.ok(modelStep);
  assert.match(codexJob, /permissions:\n\s+pull-requests: read/u);
  assert.match(modelStep, /node "\$\{REVIEW_ROOT\}\/input\/run-codex-review\.mjs"/u);
  assert.match(codexController, /--ignore-user-config/u);
  assert.match(codexController, /--ignore-rules/u);
  assert.match(codexController, /"shell_tool"/u);
  assert.match(codexController, /"plugins"/u);
  assert.doesNotMatch(codexJob, /actions\/checkout/u);
  assert.match(codexController, /env: invocation\.env/u);
  assert.doesNotMatch(codexController.match(/const cleanEnv = \{\};[\s\S]*?const args/u)?.[0] ?? "", /GH_TOKEN|GITHUB_TOKEN/u);
});

test("Codex публикуется только после схемы и доверенного издателя", () => {
  assert.match(codexController, /"--output-schema", schemaPath/u);
  assert.match(codexController, /"--output-last-message", resultPath/u);
  assert.match(workflow, /REVIEW_JSON_FILE:/u);
  assert.match(workflow, /review-history\.mjs" codex/u);
  assert.match(workflow, /node "\$\{REVIEW_TOOLS_DIR\}\/publish-claude-review\.mjs"/u);
});

test("Claude использует подписочный OAuth и не может перейти на API-ключ", () => {
  assert.match(workflow, /claude_code_oauth_token: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/u);
  assert.match(workflow, /ANTHROPIC_API_KEY: ""/u);
  assert.match(workflow, /ANTHROPIC_AUTH_TOKEN: ""/u);
  assert.match(workflow, /--safe-mode/u);
  assert.doesNotMatch(workflow, /--bare/u);
  assert.doesNotMatch(workflow, /ANTHROPIC_API_KEY:\s*\$\{\{/u);
  assert.doesNotMatch(workflow, /ANTHROPIC_AUTH_TOKEN:\s*\$\{\{/u);
});

test("список ботов для Claude снимает суффикс и пуст без настройки", () => {
  const configured = executeRunScript({
    stepName: "Подготовить список доверенных ботов для Claude",
    ghMock: contextGhMock,
    env: { TRUSTED_AUTOMATIC_BOT_LOGINS: "claude-abot[bot],deepseek-abot[bot]" },
  });
  assert.equal(configured.status, 0, configured.stderr);
  assert.match(configured.outputs, /^allowed_bots=claude-abot,deepseek-abot$/mu);

  const withoutBots = executeRunScript({
    stepName: "Подготовить список доверенных ботов для Claude",
    ghMock: contextGhMock,
    env: { TRUSTED_AUTOMATIC_BOT_LOGINS: "" },
  });
  assert.equal(withoutBots.status, 0, withoutBots.stderr);
  assert.match(withoutBots.outputs, /^allowed_bots=$/mu);

  const malformed = executeRunScript({
    stepName: "Подготовить список доверенных ботов для Claude",
    ghMock: contextGhMock,
    env: { TRUSTED_AUTOMATIC_BOT_LOGINS: "claude-abot" },
  });
  assert.notEqual(malformed.status, 0);
  assert.match(
    malformed.stdout,
    /Список доверенных ботов автоматического запуска имеет недопустимый формат/u,
  );

  const claudeJob = extractJob(workflow, "analyze-claude");
  assert.equal(claudeJob.split("allowed_bots:").length - 1, 1);
  assert.match(
    claudeJob,
    /allowed_bots: \$\{\{ steps\.claude-bots\.outputs\.allowed_bots \}\}/u,
  );
  assert.doesNotMatch(claudeJob, /allowed_bots:[^\n]*\*/u);
});

test("в выражениях workflow используются только поддерживаемые функции", () => {
  const allowedFunctions = new Set([
    "contains",
    "startsWith",
    "endsWith",
    "format",
    "join",
    "toJSON",
    "fromJSON",
    "hashFiles",
    "case",
    "success",
    "always",
    "cancelled",
    "failure",
  ]);
  const scanned = {
    workflow,
    caller,
    organizationCaller,
  };
  const calls = new Set();
  for (const [sourceName, source] of Object.entries(scanned)) {
    for (const expression of source.matchAll(/\$\{\{([\s\S]*?)\}\}/gu)) {
      for (const call of expression[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu)) {
        calls.add(`${sourceName}:${call[1]}`);
      }
    }
  }

  assert.ok(calls.size > 0, "в workflow не найдено ни одного выражения с функцией");
  assert.deepEqual(
    [...calls].filter((entry) => !allowedFunctions.has(entry.split(":")[1])),
    [],
  );
});

test("Настройки выбираются один раз в context и передаются в анализ, публикация использует квитанцию", () => {
  const context = extractJob(workflow, "context");
  for (const [name, fallback] of [
    ["CLAUDE", "inputs.claude_model"], ["CODEX", "inputs.codex_model"],
    ["CODEX_FALLBACK", "'gpt-6.2-sol'"], ["DEEPSEEK", "'deepseek-flash'"],
  ]) {
    assert.ok(context.includes("vars.REVIEW_" + name + "_MODEL || " + fallback + " }}"));
    const output = name.toLowerCase() + "_model";
    assert.ok(context.includes(output + ": ${{ steps.pr.outputs." + output + " }}"));
    assert.ok(workflow.includes("needs.context.outputs." + output + " }}"));
  }
  assert.doesNotMatch(workflow.replace(context, ""), /vars\.REVIEW_|inputs\.(?:claude|codex)_model/u);
  for (const role of ["claude", "codex", "deepseek"]) {
    assert.ok(extractJob(workflow, "publish-" + role).includes("needs.analyze-" + role + ".outputs.profile_sha256"));
    assert.ok(extractJob(workflow, "publish-" + role).includes("needs.analyze-" + role + ".outputs.analysis_attempt"));
  }
  assert.match(workflow, /--model \$\{\{ needs\.context\.outputs\.claude_model \}\}/u);
  assert.match(workflow, /--effort xhigh/u);
  assert.match(workflow, /--settings '\{"fastMode":false\}'/u);
  assert.doesNotMatch(workflow, /--max-turns/u);
});

test("Переменные новых версий безопасно фиксируются и не включают выключенные роли", () => {
  const run = overrides => executeRunScript({
    stepName: "Проверить источник запуска", ghMock: contextGhMock, event: automaticEvent("b".repeat(40)),
    env: contextEnv({ CLAUDE_REVIEW_MODEL: "claude-next", CODEX_REQUESTED_MODEL: "test_1.2",
      EXPECTED_HEAD_SHA: "b".repeat(40), MOCK_PR_JSON: prFixture(), ...overrides }),
  });
  const accepted = run({ CODEX_FALLBACK_ENABLED: "true", DEEPSEEK_ENABLED: "true" });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.outputs, /^claude_model=claude-next$/mu);
  assert.match(accepted.outputs, /^codex_model=test_1\.2$/mu);
  assert.match(accepted.outputs, /^codex_fallback_model=reserve-test$/mu);
  assert.match(accepted.outputs, /^deepseek_model=deepseek-other$/mu);
  for (const overrides of [{}, { CODEX_FALLBACK_ENABLED: "true", CODEX_FALLBACK_MODEL: "test_1.2" },
    { CODEX_FALLBACK_ENABLED: "true", CODEX_FALLBACK_MODEL: "--option", DEEPSEEK_ENABLED: "true", DEEPSEEK_MODEL: "a\nb" }]) {
    const result = run(overrides);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^codex_fallback_model=$/mu);
    assert.match(result.outputs, /^deepseek_model=$/mu);
  }
  for (const name of ["CLAUDE_REVIEW_MODEL", "CODEX_REQUESTED_MODEL"]) {
    for (const value of ["", "a".repeat(129), "a\nx=1", "a b", "--opt", "a;cmd", "$()", "a:other"]) {
      const rejected = run({ [name]: value });
      assert.notEqual(rejected.status, 0);
      assert.equal(rejected.ghLog, "");
    }
  }
});

const academyRepository = "Abrikosov-group/abrikosoff-academy";
const sawabookRepository = "Abrikosov-group/sawabook";
const academyProfile = { CODEX_REQUESTED_MODEL: "gpt-6.3-astra", CLAUDE_ENABLED: "false",
  CODEX_FALLBACK_ENABLED: "false", CODEX_ACCOUNT_PROFILE_ROOT: "", DEEPSEEK_ENABLED: "false" };

function checkProfile(repository, profile) {
  const headSha = "b".repeat(40);
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha, "main", undefined, repository),
    env: contextEnv({ CALLER_REPOSITORY: repository, REPOSITORY: repository, EXPECTED_HEAD_SHA: headSha,
      MOCK_PR_JSON: prFixture({ headRepository: repository }), ...profile }),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = /^profile_check=(.+)$/mu.exec(result.outputs);
  assert.ok(output, result.outputs);
  return output[1];
}

test("Академия может отключить Claude, остальные ограничения не зависят от модели", () => {
  assert.equal(checkProfile(academyRepository, academyProfile), "ok");
  assert.equal(checkProfile(academyRepository, { ...academyProfile, CLAUDE_ENABLED: "true", CLAUDE_REVIEW_MODEL: "claude-opus-5-6" }), "ok");
  assert.equal(checkProfile(sawabookRepository, { CLAUDE_REVIEW_MODEL: "claude-opus-5-6" }), "ok");
  assert.equal(checkProfile("Abrikosov-group/project", {}), "ok");
  for (const overrides of [
    { CODEX_FALLBACK_ENABLED: "true" }, { CODEX_ACCOUNT_PROFILE_ROOT: "/profiles" },
    { DEEPSEEK_ENABLED: "true" },
  ]) {
    assert.notEqual(checkProfile(academyRepository, { ...academyProfile, ...overrides }), "ok");
  }
  for (const repository of ["Abrikosov-group/.github", "Abrikosov-group/project"]) {
    assert.notEqual(checkProfile(repository, { CLAUDE_ENABLED: "false" }), "ok");
    assert.equal(checkProfile(repository, { CODEX_REQUESTED_MODEL: "next-version" }), "ok");
  }
});

test("Claude сохраняет отдельное подтверждение, предупреждает о расхождении или неполной телеметрии", () => {
  for (const [modelUsage, confirmed, warning] of [
    [{ "claude-opus-5-6": {} }, "claude-opus-5-6", null],
    [{ "alias": { canonicalModel: "claude-opus-5-6" } }, "claude-opus-5-6", null],
    [{ "claude-sonnet-5": {} }, "claude-sonnet-5", "different"],
    [{ "claude-haiku-4-5": {}, "claude-opus-5-6": {} }, null, "unconfirmed"],
    [{}, null, "unconfirmed"],
  ]) {
    const result = executeRunScript({
      stepName: "Сохранить результат Claude для доверенного издателя",
      ghMock: contextGhMock,
      env: { REVIEW_JSON: '{"findings":[]}', CLAUDE_REVIEW_MODEL: "claude-opus-5-6" },
      files: { "execution.json": JSON.stringify([{ type: "result", modelUsage, result: "Не включать сырой вывод" }]) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.reviewProfile.confirmed_model, confirmed);
    assert.equal(result.reviewProfile.warning, warning);
    assert.equal(result.stderr.includes("::warning::"), Boolean(warning));
    assert.match(result.outputs, /^profile_sha256=[a-f0-9]{64}$/mu);
    assert.equal(result.reviewProfile.requested_model, "claude-opus-5-6");
    assert.equal(result.reviewProfile.requested_effort, "xhigh");
    assert.equal(result.reviewProfile.fast, false);
    assert.equal(result.reviewProfile.automatic_fallback, false);
    assert.equal(JSON.stringify(result.reviewProfile).includes("сырой вывод"), false);
  }
});

test("Модель первого хода не подтверждает автора последнего ответа без эха", () => {
  const result = executeRunScript({
    stepName: "Сохранить результат Claude для доверенного издателя", ghMock: contextGhMock,
    env: { REVIEW_JSON: '{"findings":[]}', CLAUDE_REVIEW_MODEL: "requested" },
    files: { "execution.json": JSON.stringify([{ type: "result", modelUsage: { earlier: {} } },
      { type: "result", modelUsage: {} }]) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reviewProfile.confirmed_model, null);
  assert.equal(result.reviewProfile.warning, "unconfirmed");
});

test("стандартный caller Sonnet сохраняет прежнее поведение без обязательного modelUsage", () => {
  const result = executeRunScript({
    stepName: "Сохранить результат Claude для доверенного издателя",
    ghMock: contextGhMock,
    env: { REVIEW_JSON: '{"findings":[]}' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.reviewProfile.actual_models, []);
});

test("Claude не получает инструменты записи, shell или сеть", () => {
  assert.match(workflow, /--tools "Read"/u);
  assert.match(workflow, /--disallowedTools "[^"]*Bash[^"]*WebFetch[^"]*WebSearch"/u);
  assert.match(
    extractJob(workflow, "analyze-claude"),
    /permissions:\n\s+actions: read\n\s+contents: read\n\s+issues: read\n\s+pull-requests: read/u,
  );
  assert.match(workflow, /Не включай HTML-теги, HTML-комментарии или служебные маркеры/u);
  assert.equal(workflow.split("фактические форматирующие Unicode-символы").length - 1, 2);
  assert.doesNotMatch(extractJob(workflow, "analyze-claude"), /path: pr-head|--add-dir|Read\(\.\/pr-head/u);
});

test("перед каждой моделью повторно требует открытый Ready PR точного снимка", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const guards = [
    {
      stepName: "Повторно проверить PR перед запуском Codex",
      jobId: "analyze-codex",
      modelStep: "Выполнить изолированное ревью Codex без инструментов",
    },
    {
      stepName: "Повторно проверить PR перед запуском Claude",
      jobId: "analyze-claude",
      modelStep: "Выполнить изолированное review-only ревью",
    },
  ];

  for (const { stepName, jobId, modelStep } of guards) {
    const job = extractJob(workflow, jobId);
    assert.ok(job.indexOf(stepName) < job.indexOf(modelStep));
    assert.match(job, /pull-requests: read/u);

    const commonEnv = {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
    };
    const open = executeRunScript({
      stepName,
      ghMock: markerGhMock,
      env: {
        ...commonEnv,
        MOCK_PR_JSON: prFixture({ baseSha, headSha }),
      },
    });
    assert.equal(open.status, 0, open.stderr);

    for (const unavailable of [
      prFixture({ baseSha, headSha, state: "closed" }),
      prFixture({ baseSha, headSha, draft: true }),
    ]) {
      const rejected = executeRunScript({
        stepName,
        ghMock: markerGhMock,
        env: { ...commonEnv, MOCK_PR_JSON: unavailable },
      });
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stdout, /PR закрыт, переведён в Draft/u);
    }
  }
});

test("помечает итог устаревшим для закрытого или возвращённого в Draft PR", () => {
  for (const overrides of [
    { MOCK_PR_STATE: "closed" },
    { MOCK_PR_DRAFT: "true" },
  ]) {
    const finish = executeRunScript({
      stepName: "Показать результат обоих ревьюеров",
      ghMock: finishStatusGhMock,
      env: {
        REPOSITORY: "Abrikosov-group/project",
        PR_NUMBER: "17",
        STATUS_COMMENT_ID: "99",
        BASE_SHA: "a".repeat(40),
        HEAD_SHA: "b".repeat(40),
        MODE: "all",
        RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
        REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
        ...overrides,
      },
    });
    assert.notEqual(finish.status, 0);
    assert.match(finish.stdout, /результат помечен устаревшим/u);
    assert.match(finish.ghLog, /Результат ИИ-ревью устарел/u);
    assert.match(finish.ghLog, /--raw-field state=failure/u);
    assert.doesNotMatch(finish.ghLog, /--raw-field state=success/u);
  }
});

test("помечает итог устаревшим после изменения Base SHA", () => {
  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: "b".repeat(40),
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
      MOCK_CURRENT_BASE_SHA: "c".repeat(40),
    },
  });
  assert.notEqual(finish.status, 0);
  assert.match(finish.stdout, /результат помечен устаревшим/u);
  assert.match(finish.ghLog, /Результат ИИ-ревью устарел/u);
  assert.match(finish.ghLog, /--raw-field state=failure/u);
  assert.doesNotMatch(finish.ghLog, /--raw-field state=success/u);
});

test("компенсирует результат, если PR закрылся после публикации комментария", () => {
  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: "b".repeat(40),
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
      CODEX_PREPARE_RESULT: "success",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "0",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "false",
      CLAUDE_PUBLISH_RESULT: "skipped",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "0",
      MOCK_PR_CHANGE_AFTER_READS: "2",
    },
  });
  assert.notEqual(finish.status, 0);
  assert.match(finish.stdout, /результат помечен устаревшим/u);
  assert.match(finish.ghLog, /Двойное ИИ-ревью завершено без блокеров/u);
  assert.match(finish.ghLog, /Результат ИИ-ревью устарел/u);
  assert.match(finish.ghLog, /--raw-field state=failure/u);
  assert.doesNotMatch(finish.ghLog, /--raw-field state=success/u);
});

test("компенсирует зелёный gate, если PR закрылся сразу после его публикации", () => {
  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: "b".repeat(40),
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
      CODEX_PREPARE_RESULT: "success",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "0",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "false",
      CLAUDE_PUBLISH_RESULT: "skipped",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "0",
      MOCK_PR_CHANGE_AFTER_READS: "3",
    },
  });
  assert.notEqual(finish.status, 0);
  assert.match(finish.stdout, /результат помечен устаревшим/u);
  const successIndex = finish.ghLog.indexOf("--raw-field state=success");
  const failureIndex = finish.ghLog.lastIndexOf("--raw-field state=failure");
  assert.ok(successIndex >= 0, finish.ghLog);
  assert.ok(failureIndex > successIndex, finish.ghLog);
  assert.match(finish.ghLog, /Результат ИИ-ревью устарел/u);
});

test("обе модели получают один безопасный diff и exact binary manifest без ручного гейта", () => {
  const prepareCodexJob = extractJob(workflow, "prepare-codex");

  assert.equal(workflow.split("prepare-codex-input.mjs").length - 1, 3);
  assert.equal(workflow.split("BINARY_MANIFEST_PATH:").length - 1, 2);
  assert.ok(prepareCodexJob.includes('BINARY_MANIFEST_SHA256="${binary_manifest_sha256}" BINARY_FILES="${binary_files}"'));
  assert.match(prepareCodexJob, /review-history\.mjs" codex/u);
  assert.match(workflow, /CODEX_BINARY_MANIFEST_SHA256/u);
  assert.match(workflow, /CODEX_BINARY_SUMMARY/u);
  assert.match(
    prepareCodexJob,
    /name: codex-review-input\n\s+path: \.review-input\/codex\n\s+include-hidden-files: true/u,
  );
  assert.doesNotMatch(workflow, /binary-disposition|C42\.1|validate-binary-disposition/u);
  assert.doesNotMatch(workflow, /git diff[^\n]*> "\$\{GITHUB_WORKSPACE\}\/\.review-input/u);
});

test("публикация Claude получает вход и результат только через artifacts", () => {
  const analyzeJob = extractJob(workflow, "analyze-claude");
  const publishJob = extractJob(workflow, "publish-claude");
  assert.match(
    analyzeJob,
    /- name: Передать безопасный вход издателю\n\s+if: steps\.existing\.outputs\.needed == 'true'/u,
  );
  assert.match(
    analyzeJob,
    /name: claude-review-input\n\s+path: \.review-input\n\s+include-hidden-files: true/u,
  );
  assert.match(
    analyzeJob,
    /- name: Передать результат Claude доверенному издателю[\s\S]*?name: claude-review-output[\s\S]*?\/output\/review\.json/u,
  );
  assert.doesNotMatch(analyzeJob, /review_json: \$\{\{ steps\.claude\.outputs\.structured_output \}\}/u);
  assert.match(
    publishJob,
    /if: inputs\.claude_enabled && needs\.analyze-claude\.outputs\.review_needed == 'true'/u,
  );
  assert.match(publishJob, /name: claude-review-input/u);
  assert.match(publishJob, /name: claude-review-output/u);
  assert.match(
    publishJob,
    /REVIEW_JSON_FILE: \$\{\{ github\.workspace \}\}\/\.review-output\/claude\/review\.json/u,
  );
  assert.doesNotMatch(publishJob, /REVIEW_JSON: \$\{\{ needs\.analyze-claude\.outputs\.review_json \}\}/u);
  assert.ok(
    analyzeJob.indexOf("Передать безопасный вход издателю") <
      analyzeJob.indexOf("Выполнить изолированное review-only ревью"),
  );
  assert.ok(
    analyzeJob.indexOf("Выполнить изолированное review-only ревью") <
      analyzeJob.indexOf("Передать результат Claude доверенному издателю"),
  );
});

test("издатель Claude независимо пересобирает и сверяет exact вход", () => {
  const publishJob = extractJob(workflow, "publish-claude");

  assert.match(publishJob, /- name: Получить точный Base для независимой проверки/u);
  assert.match(publishJob, /ref: \$\{\{ needs\.context\.outputs\.base_sha \}\}/u);
  assert.match(publishJob, /fetch-depth: 0/u);
  assert.match(publishJob, /path: \.review-input\/claude/u);
  assert.match(publishJob, /prepare-codex-input\.mjs/u);
  assert.match(publishJob, /cmp --silent/u);
  assert.match(publishJob, /Вход Claude \$\{input_name\} не совпадает с независимо пересобранным exact PR/u);
  assert.match(publishJob, /DIFF_PATH: \$\{\{ github\.workspace \}\}\/\.review-input\/trusted\/pull-request\.diff/u);
  assert.match(publishJob, /BINARY_MANIFEST_PATH: \$\{\{ github\.workspace \}\}\/\.review-input\/trusted\/binary-manifest\.json/u);
  assert.ok(
    publishJob.indexOf("Получить точный Base для независимой проверки") <
      publishJob.indexOf("Получить вход, который анализировал Claude"),
  );
  assert.ok(
    publishJob.indexOf("Независимо проверить вход Claude") <
      publishJob.indexOf("Опубликовать атомарное ревью"),
  );
});

test("Claude запускается из точного доверенного Base checkout", () => {
  const baseCheckout = workflow.match(
    /- name: Получить точный Base в защищённый корень[\s\S]*?(?=\n      - name:)/u,
  )?.[0];

  assert.ok(baseCheckout);
  assert.match(baseCheckout, /repository: \$\{\{ inputs\.repository \}\}/u);
  assert.match(baseCheckout, /ref: \$\{\{ needs\.context\.outputs\.base_sha \}\}/u);
  assert.match(baseCheckout, /persist-credentials: false/u);
  assert.doesNotMatch(baseCheckout, /\n\s+path:/u);
  assert.match(workflow, /"\$\(git rev-parse HEAD\)" != "\$\{BASE_SHA\}"/u);
  assert.ok(
    workflow.indexOf("Получить точный Base в защищённый корень") <
      workflow.indexOf("Выполнить изолированное review-only ревью"),
  );
});

test("ручной источник проверяется без хрупких сравнений URL, регистра и API-снимков роли", () => {
  assert.match(workflow, /TRIGGER_ACTOR: \$\{\{ github\.actor \}\}/u);
  assert.match(workflow, /capture\("\/issues\/\(\?<number>\[1-9\]\[0-9\]\*\)\$"\)/u);
  assert.match(
    workflow,
    /"\$\{comment_author_normalized\}" != "\$\{trigger_actor_normalized\}"/u,
  );
  assert.match(workflow, /tr '\[:upper:\]' '\[:lower:\]'/u);
  assert.doesNotMatch(workflow, /comment_author_association=/u);
  assert.match(workflow, /require_write_permission "\$\{comment_author\}"/u);
  assert.doesNotMatch(workflow, /expected_issue_url/u);
  assert.doesNotMatch(
    workflow,
    /"\$\{comment_author_association\}" != "\$\{AUTHOR_ASSOCIATION\}"/u,
  );
});

test("[1] актуальный и устаревший SHA события выбирают текущий Head", () => {
  const eventHeadSha = "b".repeat(40);
  for (const { currentHeadSha, noticeExpected } of [
    { currentHeadSha: eventHeadSha, noticeExpected: false },
    { currentHeadSha: "c".repeat(40), noticeExpected: true },
  ]) {
    const result = executeRunScript({
      stepName: "Проверить источник запуска",
      ghMock: contextGhMock,
      event: automaticEvent(eventHeadSha),
      env: contextEnv({
        EXPECTED_HEAD_SHA: eventHeadSha,
        MOCK_PR_JSON: prFixture({ headSha: currentHeadSha }),
      }),
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, new RegExp(`^head_sha=${currentHeadSha}$`, "mu"));
    if (noticeExpected) {
      assert.match(
        result.stdout,
        new RegExp(`::notice::.*${eventHeadSha}.*${currentHeadSha}`, "u"),
      );
    } else {
      assert.doesNotMatch(result.stdout, /::notice::/u);
    }
  }
});

test("[2] ручной запуск вне main и из форка разрешён в обоих слоях", () => {
  const headSha = "d".repeat(40);
  const comment = JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "alice" },
    author_association: "MEMBER",
  });
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    env: contextEnv({
      COMMENT_ID: "91",
      AUTHOR_ASSOCIATION: "MEMBER",
      TRIGGER: "manual",
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      MOCK_COMMENT_JSON: comment,
      MOCK_PR_JSON: prFixture({
        baseRef: "develop",
        headSha,
        headRepository: "contributor/project",
      }),
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.outputs, /^base_ref=develop$/mu);
  assert.match(result.outputs, new RegExp(`^head_sha=${headSha}$`, "mu"));

  const acknowledgement = executeRunScript({
    source: caller,
    stepName: "Проверить и подтвердить ручную команду",
    ghMock: acknowledgementGhMock,
    env: acknowledgementEnv({
      MOCK_PR_JSON: prFixture({
        baseRef: "develop",
        headSha,
        headRepository: "contributor/project",
      }),
    }),
  });
  assert.equal(acknowledgement.status, 0, acknowledgement.stderr);
  assert.match(acknowledgement.outputs, /^accepted=true$/mu);
  assert.match(acknowledgement.ghLog, /--raw-field content=eyes/u);

  for (const source of [caller, organizationCaller]) {
    const acknowledgeJob = extractJob(source, "acknowledge-manual");
    const manualJob = extractJob(source, "manual-review");
    assert.doesNotMatch(acknowledgeJob, /base\.ref|head\.repo/u);
    assert.doesNotMatch(manualJob, /base\.ref|head\.repo|draft/u);
  }
});

test("ручной запуск допускает регистр логина и разные доверенные снимки роли", () => {
  const headSha = "d".repeat(40);
  const comment = JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "Alice" },
    author_association: "COLLABORATOR",
  });
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    env: contextEnv({
      COMMENT_ID: "91",
      AUTHOR_ASSOCIATION: "MEMBER",
      TRIGGER: "manual",
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      TRIGGER_ACTOR: "alice",
      MOCK_COMMENT_JSON: comment,
      MOCK_PR_JSON: prFixture({ headSha }),
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.outputs, new RegExp(`^head_sha=${headSha}$`, "mu"));
});

test("API-снимок association NONE не отменяет фактический write-доступ", () => {
  const comment = JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "alice" },
    author_association: "NONE",
  });
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    env: contextEnv({
      COMMENT_ID: "91",
      AUTHOR_ASSOCIATION: "MEMBER",
      TRIGGER: "manual",
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      MOCK_COMMENT_JSON: comment,
      MOCK_PR_JSON: prFixture(),
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.outputs, /^head_sha=/mu);
  assert.match(result.ghLog, /\/collaborators\/alice\/permission/u);
});

test("caller подтверждает MEMBER из события при API-снимке association NONE", () => {
  const apiComment = JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "alice" },
    author_association: "NONE",
  });

  for (const source of [caller, organizationCaller]) {
    const result = executeRunScript({
      source,
      stepName: "Проверить и подтвердить ручную команду",
      ghMock: acknowledgementGhMock,
      env: acknowledgementEnv({
        AUTHOR_ASSOCIATION: "MEMBER",
        MOCK_COMMENT_JSON: apiComment,
      }),
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^accepted=true$/mu);
  }
});

test("ручной запуск отклоняет инициатора без фактического write-доступа", () => {
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    env: contextEnv({
      COMMENT_ID: "91",
      AUTHOR_ASSOCIATION: "MEMBER",
      TRIGGER: "manual",
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      MOCK_COMMENT_JSON: commandCommentFixture(),
      MOCK_PR_JSON: prFixture(),
      MOCK_PERMISSION: "read",
    }),
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /не имеет доступа write/u);
});

test("[3] автоматический запуск вне разрешённых веток и из форка запрещён", () => {
  const headSha = "e".repeat(40);
  for (const source of [caller, organizationCaller]) {
    const automaticJob = extractJob(source, "automatic-review");
    assert.match(automaticJob, /github\.event\.pull_request\.base\.ref == 'main'/u);
    assert.match(
      automaticJob,
      /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u,
    );
  }

  for (const { prJson, expectedError } of [
    {
      prJson: prFixture({ baseRef: "develop", headSha }),
      expectedError: /Base-ветка develop не разрешена/u,
    },
    {
      prJson: prFixture({ headSha, headRepository: "contributor/project" }),
      expectedError: /только для ветки этого репозитория/u,
    },
  ]) {
    const result = executeRunScript({
      stepName: "Проверить источник запуска",
      ghMock: contextGhMock,
      event: automaticEvent(headSha),
      env: contextEnv({ EXPECTED_HEAD_SHA: headSha, MOCK_PR_JSON: prJson }),
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, expectedError);
  }

  const stagingResult = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha, "staging"),
    env: contextEnv({
      EXPECTED_HEAD_SHA: headSha,
      AUTOMATIC_BASE_REFS: "main,staging",
      MOCK_PR_JSON: prFixture({ baseRef: "staging", headSha }),
    }),
  });
  assert.equal(stagingResult.status, 0, stagingResult.stderr);
  assert.match(stagingResult.outputs, /^base_ref=staging$/mu);
});

test("смена base-ветки повторно запускает ревью, а прочее edited-событие отклоняется", () => {
  const headSha = "f".repeat(40);
  const changedBase = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha, "staging", {
      base: { ref: { from: "release@2026/ветка+gate" } },
    }),
    env: contextEnv({
      EVENT_ACTION: "edited",
      EXPECTED_HEAD_SHA: headSha,
      AUTOMATIC_BASE_REFS: "main,staging",
      MOCK_PR_JSON: prFixture({ baseRef: "staging", headSha }),
    }),
  });
  assert.equal(changedBase.status, 0, changedBase.stderr);
  assert.match(changedBase.outputs, /^base_ref=staging$/mu);

  const titleOnlyEdit = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha, "staging", {
      title: { from: "Старый заголовок" },
    }),
    env: contextEnv({
      EVENT_ACTION: "edited",
      EXPECTED_HEAD_SHA: headSha,
      AUTOMATIC_BASE_REFS: "main,staging",
      MOCK_PR_JSON: prFixture({ baseRef: "staging", headSha }),
    }),
  });
  assert.notEqual(titleOnlyEdit.status, 0);
});

test("[7–10] центральная очередь едина для manual и automatic одного PR", () => {
  const concurrency = workflow.match(/\nconcurrency:\n[\s\S]*?\n\njobs:/u)?.[0];
  assert.ok(concurrency);
  assert.equal(
    concurrency.trim().replace(/\n\njobs:$/u, ""),
    [
      "concurrency:",
      "  group: organizational-review-engine-${{ inputs.repository }}-${{ inputs.pr_number }}",
      "  cancel-in-progress: false",
      "  queue: max",
    ].join("\n"),
  );
  assert.doesNotMatch(concurrency, /inputs\.trigger/u);
  assert.doesNotMatch(concurrency, /inputs\.comment_id|head_sha/u);
});

test("новый automatic-запуск не отменяет ручной review-all", () => {
  const concurrency = workflow.match(/\nconcurrency:\n[\s\S]*?\n\njobs:/u)?.[0];
  assert.ok(concurrency);
  assert.match(concurrency, /cancel-in-progress: false/u);
  assert.doesNotMatch(concurrency, /cancel-in-progress:.*automatic/u);
});

test("GitHub App сам определяет login доверенного издателя", () => {
  const result = executeRunScript({
    stepName: "Определить доверенного издателя",
    ghMock: contextGhMock,
    env: {
      APP_CLIENT_ID: "Iv23example",
      APP_SLUG: "abrikosov-review-gate-publisher",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.outputs, /^login=abrikosov-review-gate-publisher\[bot\]$/mu);
  assert.match(workflow, /client-id: \$\{\{ inputs\.review_gate_app_client_id \}\}/u);

  const fallback = executeRunScript({
    stepName: "Определить доверенного издателя",
    ghMock: contextGhMock,
    env: {
      APP_CLIENT_ID: "",
      APP_SLUG: "",
    },
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.outputs, /^login=github-actions\[bot\]$/mu);
  assert.doesNotMatch(workflow, /review_publisher_login|FALLBACK_LOGIN/u);
});

test("разрешённые base-ветки параметризованы, а same-repo обязателен для автозапуска", () => {
  assert.match(
    workflow,
    /base_ref_allowed "\$\{allowed_base_refs\}" "\$\{base_ref\}"/u,
  );
  assert.match(
    workflow,
    /if \[\[ ! "\$\{base_sha\}" =~ \^\[0-9a-f\]\{40\}\$ \|\| ! "\$\{head_sha\}" =~ \^\[0-9a-f\]\{40\}\$ \]\]/u,
  );
  assert.doesNotMatch(
    workflow,
    /"\$\{base_ref\}" != "main"/u,
  );
  assert.match(workflow, /"\$\{head_repository\}" != "\$\{REPOSITORY\}"/u);
});

test("автоматический источник закрепляет точный Head готового PR", () => {
  assert.match(workflow, /EVENT_NAME: \$\{\{ github\.event_name \}\}/u);
  assert.match(workflow, /opened\|ready_for_review\|synchronize\|reopened\|edited/u);
  assert.match(workflow, /\.changes\.base\.ref\.from/u);
  assert.match(workflow, /event_head_repository/u);
  assert.match(workflow, /event_draft/u);
  assert.match(workflow, /head_sha\}" != "\$\{EXPECTED_HEAD_SHA\}/u);
  assert.match(workflow, /выбран текущий Head \$\{head_sha\}/u);
  assert.doesNotMatch(workflow, /Head PR изменился после автоматического события/u);
});

test("bot-login с фактическим write-доступом проходит проверку прав", () => {
  const headSha = "e".repeat(40);
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha),
    env: contextEnv({
      EXPECTED_HEAD_SHA: headSha,
      TRIGGER_ACTOR: "dependabot[bot]",
      MOCK_PERMISSION: "write",
      MOCK_PR_JSON: prFixture({ headSha }),
    }),
  });
  assert.equal(result.status, 0, result.stderr);
});

test("доверенный App-бот запускает автозревью без проверки write", () => {
  const headSha = "e".repeat(40);
  const trustedBots = "claude-abot[bot],deepseek-abot[bot]";
  for (const actor of ["claude-abot[bot]", "deepseek-abot[bot]", "Claude-Abot[bot]"]) {
    const result = executeRunScript({
      stepName: "Проверить источник запуска",
      ghMock: contextGhMock,
      event: automaticEvent(headSha),
      env: contextEnv({
        EXPECTED_HEAD_SHA: headSha,
        TRIGGER_ACTOR: actor,
        TRUSTED_AUTOMATIC_BOT_LOGINS: trustedBots,
        MOCK_PERMISSION: "none",
        MOCK_PR_JSON: prFixture({ headSha }),
      }),
    });

    assert.equal(result.status, 0, `${actor}: ${result.stderr}`);
    assert.match(result.outputs, /^trigger=automatic$/mu);
    assert.match(result.stdout, /входит в список доверенных ботов/u);
    assert.doesNotMatch(result.ghLog, /\/collaborators\//u);
  }
});

test("бот вне списка доверенных и пустой список требуют write как раньше", () => {
  const headSha = "e".repeat(40);
  for (const trustedBots of ["", "claude-abot[bot]"]) {
    const result = executeRunScript({
      stepName: "Проверить источник запуска",
      ghMock: contextGhMock,
      event: automaticEvent(headSha),
      env: contextEnv({
        EXPECTED_HEAD_SHA: headSha,
        TRIGGER_ACTOR: "deepseek-abot[bot]",
        TRUSTED_AUTOMATIC_BOT_LOGINS: trustedBots,
        MOCK_PERMISSION: "none",
        MOCK_PR_JSON: prFixture({ headSha }),
      }),
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /не имеет доступа write/u);
    assert.match(result.ghLog, /\/collaborators\/deepseek-abot\[bot\]\/permission/u);
  }
});

test("доверенный бот не даёт ручной команде обойти проверку write", () => {
  const comment = JSON.stringify({
    issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
    body: "/review-all",
    user: { login: "claude-abot[bot]" },
    author_association: "MEMBER",
  });
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    env: contextEnv({
      COMMENT_ID: "91",
      AUTHOR_ASSOCIATION: "MEMBER",
      TRIGGER: "manual",
      EVENT_NAME: "issue_comment",
      EVENT_ACTION: "created",
      TRIGGER_ACTOR: "claude-abot[bot]",
      TRUSTED_AUTOMATIC_BOT_LOGINS: "claude-abot[bot],deepseek-abot[bot]",
      MOCK_PERMISSION: "none",
      MOCK_COMMENT_JSON: comment,
      MOCK_PR_JSON: prFixture(),
    }),
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /не имеет доступа write/u);
  assert.match(result.ghLog, /\/collaborators\/claude-abot\[bot\]\/permission/u);
});

test("доверенный бот не открывает автозревью для fork", () => {
  const headSha = "e".repeat(40);
  const result = executeRunScript({
    stepName: "Проверить источник запуска",
    ghMock: contextGhMock,
    event: automaticEvent(headSha),
    env: contextEnv({
      EXPECTED_HEAD_SHA: headSha,
      TRIGGER_ACTOR: "deepseek-abot[bot]",
      TRUSTED_AUTOMATIC_BOT_LOGINS: "deepseek-abot[bot]",
      MOCK_PERMISSION: "none",
      MOCK_PR_JSON: prFixture({ headSha, headRepository: "contributor/project" }),
    }),
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /только для ветки этого репозитория/u);
  assert.doesNotMatch(result.ghLog, /\/collaborators\//u);
});

test("недопустимый формат списка доверенных ботов отклоняется", () => {
  const headSha = "e".repeat(40);
  for (const trustedBots of [
    "claude-abot",
    "claude-abot[bot],",
    "claude-abot[bot], deepseek-abot[bot]",
    "claude-abot[bot],deepseek",
  ]) {
    const result = executeRunScript({
      stepName: "Проверить источник запуска",
      ghMock: contextGhMock,
      event: automaticEvent(headSha),
      env: contextEnv({
        EXPECTED_HEAD_SHA: headSha,
        TRIGGER_ACTOR: "claude-abot[bot]",
        TRUSTED_AUTOMATIC_BOT_LOGINS: trustedBots,
        MOCK_PERMISSION: "none",
        MOCK_PR_JSON: prFixture({ headSha }),
      }),
    });

    assert.notEqual(result.status, 0, trustedBots);
    assert.match(result.stdout, /Список доверенных ботов автоматического запуска имеет недопустимый формат/u);
    assert.doesNotMatch(result.ghLog, /\/collaborators\//u);
  }

  assert.match(
    workflow,
    /trusted_automatic_bot_logins:\n\s+description: [^\n]+\n\s+required: false\n\s+default: ""\n\s+type: string/u,
  );
  assert.equal(
    extractRunScript(workflow, "Проверить источник запуска")
      .split('is_trusted_automatic_bot "${TRIGGER_ACTOR}"').length - 1,
    1,
  );
});

test("дорогие этапы ревью ограничены по времени", () => {
  const prepareCodex = workflow.match(/\n  prepare-codex:[\s\S]*?(?=\n  analyze-codex:)/u)?.[0];
  const analyzeCodex = workflow.match(/\n  analyze-codex:[\s\S]*?(?=\n  publish-codex:)/u)?.[0];
  const analyzeClaude = workflow.match(/\n  analyze-claude:[\s\S]*?(?=\n  publish-claude:)/u)?.[0];

  assert.ok(prepareCodex);
  assert.ok(analyzeCodex);
  assert.ok(analyzeClaude);
  assert.match(prepareCodex, /timeout-minutes: 10/u);
  assert.match(analyzeCodex, /timeout-minutes: \$\{\{ inputs\.codex_fallback_enabled && 45 \|\| 25 \}\}/u);
  assert.match(analyzeClaude, /timeout-minutes: 25/u);
});

test("шаблон запускает ревью автоматически и оставляет ручной повтор", () => {
  assert.match(caller, /issue_comment:/u);
  assert.match(caller, /pull_request_target:/u);
  assert.match(caller, /opened/u);
  assert.match(caller, /ready_for_review/u);
  assert.match(caller, /synchronize/u);
  assert.match(caller, /reopened/u);
  assert.match(caller, /edited/u);
  assert.match(caller, /github\.event\.changes\.base\.ref\.from != null/u);
  assert.match(
    caller,
    /github\.event\.changes\.base\.ref\.from != github\.event\.pull_request\.base\.ref/u,
  );
  assert.match(caller, /github\.event\.comment\.body == '\/review-all'/u);
  assert.match(caller, /trigger: manual/u);
  assert.match(caller, /trigger: automatic/u);
  assert.match(caller, /expected_head_sha: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/u);
  assert.match(
    caller,
    /group: organizational-review-caller-auto-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{\{ github\.event\.pull_request\.head\.sha \}\}/u,
  );
  assert.match(caller, /cancel-in-progress: true/u);
  assert.doesNotMatch(caller, /\/review-claude/u);
  assert.match(
    caller,
    /Abrikosov-group\/\.github\/\.github\/workflows\/review-all\.yml@[0-9a-f]{40}/u,
  );
  assert.doesNotMatch(caller, /REVIEW_DISPATCH_TOKEN/u);
  assert.match(caller, /CLAUDE_CODE_OAUTH_TOKEN: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/u);
});

test("центральный репозиторий сам слушает команду и новые снимки PR", () => {
  assert.match(organizationCaller, /issue_comment:/u);
  assert.match(organizationCaller, /pull_request_target:/u);
  assert.match(organizationCaller, /opened/u);
  assert.match(organizationCaller, /github\.event\.comment\.body == '\/review-all'/u);
  assert.match(organizationCaller, /ready_for_review/u);
  assert.match(organizationCaller, /synchronize/u);
  assert.match(organizationCaller, /reopened/u);
  assert.match(organizationCaller, /edited/u);
  assert.match(organizationCaller, /github\.event\.changes\.base\.ref\.from != null/u);
  assert.match(
    organizationCaller,
    /github\.event\.changes\.base\.ref\.from != github\.event\.pull_request\.base\.ref/u,
  );
  assert.match(organizationCaller, /trigger: manual/u);
  assert.match(organizationCaller, /trigger: automatic/u);
  assert.match(
    organizationCaller,
    /group: organizational-review-caller-auto-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{\{ github\.event\.pull_request\.head\.sha \}\}/u,
  );
  assert.match(organizationCaller, /cancel-in-progress: true/u);
  assert.doesNotMatch(organizationCaller, /\/review-claude/u);
  assert.doesNotMatch(organizationCaller, /Gemini/iu);
});

test("[4] посторонний автор, Draft и закрытый PR не запускают модели", () => {
  assert.equal(
    extractRunScript(caller, "Проверить и подтвердить ручную команду"),
    extractRunScript(organizationCaller, "Проверить и подтвердить ручную команду"),
  );
  for (const source of [caller, organizationCaller]) {
    const acknowledgeJob = extractJob(source, "acknowledge-manual");
    const manualJob = extractJob(source, "manual-review");
    assert.match(acknowledgeJob, /author_association == 'OWNER'/u);
    assert.match(acknowledgeJob, /author_association == 'MEMBER'/u);
    assert.match(acknowledgeJob, /author_association == 'COLLABORATOR'/u);
    assert.match(acknowledgeJob, /runs-on: ubuntu-24\.04/u);
    assert.match(acknowledgeJob, /timeout-minutes: 3/u);
    assert.match(acknowledgeJob, /permissions:\n\s+issues: write\n\s+pull-requests: write/u);
    assert.match(acknowledgeJob, /accepted: \$\{\{ steps\.ack\.outputs\.accepted \}\}/u);
    assert.match(manualJob, /needs: acknowledge-manual/u);
    assert.match(
      manualJob,
      /if: needs\.acknowledge-manual\.outputs\.accepted == 'true'/u,
    );
  }

  for (const prJson of [prFixture({ draft: true }), prFixture({ state: "closed" })]) {
    const result = executeRunScript({
      source: caller,
      stepName: "Проверить и подтвердить ручную команду",
      ghMock: acknowledgementGhMock,
      env: acknowledgementEnv({ MOCK_PR_JSON: prJson }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^accepted=false$/mu);
    assert.match(result.ghLog, /--raw-field content=confused/u);
  }

  const unauthorized = executeRunScript({
    source: caller,
    stepName: "Проверить и подтвердить ручную команду",
    ghMock: acknowledgementGhMock,
    env: acknowledgementEnv({
      MOCK_COMMENT_JSON: JSON.stringify({
        issue_url: "https://api.github.com/repos/Abrikosov-group/project/issues/17",
        body: "/review-all",
        user: { login: "mallory" },
        author_association: "MEMBER",
      }),
      TRIGGER_ACTOR: "mallory",
      AUTHOR_ASSOCIATION: "NONE",
    }),
  });
  assert.notEqual(unauthorized.status, 0);
  assert.doesNotMatch(unauthorized.outputs, /^accepted=true$/mu);
});

test("сбой реакции не отменяет проверенную ручную команду ревью", () => {
  for (const source of [caller, organizationCaller]) {
    const result = executeRunScript({
      source,
      stepName: "Проверить и подтвердить ручную команду",
      ghMock: acknowledgementGhMock,
      env: acknowledgementEnv({ MOCK_POST_FAILURE_CONTENT: "eyes" }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^accepted=true$/mu);
    assert.match(result.stdout, /::warning::Команда проверена/u);
  }
});

test("[11] два существующих маркера не запускают модели и дают итоговый статус", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const reviews = JSON.stringify([[
    {
      id: 101,
      commit_id: headSha, user: { login: "github-actions[bot]" },
      body: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
    },
    {
      id: 102,
      commit_id: headSha, user: { login: "github-actions[bot]" },
      body: `<!-- claude-review:${baseSha}:${headSha}:claude-sonnet-5 -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
    },
  ]]);
  const commonEnv = {
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    BASE_SHA: baseSha,
    HEAD_SHA: headSha,
    TRIGGER: "automatic",
    REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
    REUSE_EXISTING_REVIEWS: "true",
    MOCK_PR_JSON: prFixture({ baseSha, headSha }),
    MOCK_REVIEWS_JSON: reviews,
  };
  const codex = executeRunScript({
    stepName: "Проверить дубликат и подготовить вход модели",
    ghMock: markerGhMock,
    commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    env: commonEnv,
  });
  const claude = executeRunScript({
    stepName: "Не расходовать квоту повторно для того же снимка",
    ghMock: markerGhMock,
    env: commonEnv,
  });

  assert.equal(codex.status, 0, JSON.stringify({ stderr: codex.stderr, stdout: codex.stdout, outputs: codex.outputs }));
  assert.equal(claude.status, 0, claude.stderr);
  assert.match(codex.outputs, /^needed=false$/mu);
  assert.match(claude.outputs, /^needed=false$/mu);
  assert.match(
    extractJob(workflow, "analyze-codex"),
    /if: needs\.prepare-codex\.outputs\.review_needed == 'true'/u,
  );
  assert.match(
    extractJob(workflow, "analyze-claude"),
    /if: steps\.existing\.outputs\.needed == 'true'/u,
  );

  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      CODEX_PREPARE_RESULT: "success",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "0",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "false",
      CLAUDE_PUBLISH_RESULT: "skipped",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "0",
      REVIEW_GATE_CONTEXT: "",
    },
  });
  assert.equal(finish.status, 0, finish.stderr);
  assert.match(finish.ghLog, /Двойное ИИ-ревью завершено/u);
  assert.match(finish.ghLog, /Codex.*актуальное ревью уже существует/u);
  assert.match(finish.ghLog, /Claude.*актуальное ревью уже существует/u);
});

test("повторно использованное ревью с P0–P2 не может сделать gate зелёным", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const reviews = JSON.stringify([[
    {
      id: 201,
      commit_id: headSha, user: { login: "github-actions[bot]" },
      body: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->\n<!-- review-findings:P0=0;P1=1;P2=0 -->\n${binaryCoverageMarker()}`,
    },
    {
      id: 202,
      commit_id: headSha, user: { login: "github-actions[bot]" },
      body: `<!-- claude-review:${baseSha}:${headSha}:claude-sonnet-5 -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
    },
  ]]);
  const commonEnv = {
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    BASE_SHA: baseSha,
    HEAD_SHA: headSha,
    TRIGGER: "automatic",
    REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
    REUSE_EXISTING_REVIEWS: "true",
    MOCK_PR_JSON: prFixture({ baseSha, headSha }),
    MOCK_REVIEWS_JSON: reviews,
  };
  const codex = executeRunScript({
    stepName: "Проверить дубликат и подготовить вход модели",
    ghMock: markerGhMock,
    commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    env: commonEnv,
  });
  const claude = executeRunScript({
    stepName: "Не расходовать квоту повторно для того же снимка",
    ghMock: markerGhMock,
    env: commonEnv,
  });
  assert.match(codex.outputs, /^blocking_findings=1$/mu);
  assert.match(claude.outputs, /^blocking_findings=0$/mu);

  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      CODEX_PREPARE_RESULT: "success",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "1",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "false",
      CLAUDE_PUBLISH_RESULT: "skipped",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "0",
      REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
    },
  });
  assert.equal(finish.status, 0, finish.stderr);
  assert.match(finish.ghLog, /Блокирующих замечаний P0–P2: \*\*1\*\*/u);
  assert.match(finish.ghLog, /--raw-field state=failure/u);
  assert.doesNotMatch(finish.ghLog, /--raw-field state=success/u);
});

test("ручное ревью Claude с P0–P2 не показывает зелёный итог", () => {
  const headSha = "b".repeat(40);
  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: headSha,
      MODE: "claude",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      CODEX_PREPARE_RESULT: "skipped",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "true",
      CLAUDE_PUBLISH_RESULT: "success",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "1",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "",
      REVIEW_GATE_CONTEXT: "",
    },
  });

  assert.equal(finish.status, 0, finish.stderr);
  assert.match(finish.ghLog, /ИИ-ревью требует внимания/u);
  assert.match(finish.ghLog, /Блокирующих замечаний P0–P2: \*\*1\*\*/u);
  assert.doesNotMatch(finish.ghLog, /✅ Ручное ревью Claude завершено/u);
});

test("список бинарных файлов остаётся информационным и не требует owner-подписи", () => {
  const headSha = "b".repeat(40);
  const manifestHash = "c".repeat(64);
  const binarySummary = "- `assets/font.woff2` — после: 1024 байт; font/woff2; SHA-256 `" +
    `${"d".repeat(64)}\`; источник: \`assets/README.md\`; лицензия: \`assets/OFL.txt\``;
  const finish = executeRunScript({
    stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock,
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      STATUS_COMMENT_ID: "99",
      BASE_SHA: "a".repeat(40),
      HEAD_SHA: headSha,
      MODE: "all",
      RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
      CODEX_PREPARE_RESULT: "success",
      CODEX_REVIEW_NEEDED: "false",
      CODEX_ANALYZE_RESULT: "skipped",
      CODEX_PUBLISH_RESULT: "skipped",
      CODEX_PUBLISHED_BLOCKING_FINDINGS: "",
      CODEX_REUSED_BLOCKING_FINDINGS: "0",
      CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_REVIEW_NEEDED: "false",
      CLAUDE_PUBLISH_RESULT: "skipped",
      CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "",
      CLAUDE_REUSED_BLOCKING_FINDINGS: "0",
      CODEX_BINARY_FILES: "1",
      CODEX_BINARY_SUMMARY: binarySummary,
      CODEX_BINARY_MANIFEST_SHA256: manifestHash,
      CLAUDE_BINARY_FILES: "1",
      CLAUDE_BINARY_SUMMARY: binarySummary,
      CLAUDE_BINARY_MANIFEST_SHA256: manifestHash,
      REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность",
    },
  });

  assert.equal(finish.status, 0, finish.stderr);
  assert.match(finish.ghLog, /Бинарные байты исключены из входа моделей: \*\*1\*\*/u);
  assert.match(finish.ghLog, /assets\/font\.woff2/u);
  assert.match(finish.ghLog, /--raw-field state=success/u);
  assert.doesNotMatch(finish.ghLog, /binary-disposition|C42\.1/u);
});

test("старое ревью без доверенных метрик запускает модель повторно", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const commonEnv = {
    REPOSITORY: "Abrikosov-group/project",
    PR_NUMBER: "17",
    BASE_SHA: baseSha,
    HEAD_SHA: headSha,
    TRIGGER: "automatic",
    REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
    REUSE_EXISTING_REVIEWS: "true",
    MOCK_PR_JSON: prFixture({ baseSha, headSha }),
    MOCK_REVIEWS_JSON: JSON.stringify([[
      {
        id: 301,
        commit_id: headSha, user: { login: "github-actions[bot]" },
        body: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->\n${binaryCoverageMarker()}`,
      },
    ]]),
  };
  const codex = executeRunScript({
    stepName: "Проверить дубликат и подготовить вход модели",
    ghMock: markerGhMock,
    commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    env: commonEnv,
  });
  assert.equal(codex.status, 0, JSON.stringify({ stderr: codex.stderr, stdout: codex.stdout, outputs: codex.outputs }));
  assert.match(codex.outputs, /^needed=true$/mu);
  assert.match(codex.stderr, /не содержит доверенных метрик/u);
});

test("повторяющиеся и небезопасные метрики не считаются доверенными", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const cases = [
    {
      stepName: "Проверить дубликат и подготовить вход модели",
      marker: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->`,
      commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    },
    {
      stepName: "Не расходовать квоту повторно для того же снимка",
      marker: `<!-- claude-review:${baseSha}:${headSha}:claude-sonnet-5 -->`,
      commandMocks: {},
    },
  ];
  const metricBodies = [
    "<!-- review-findings:P0=0;P1=0;P2=0 -->\n<!-- review-findings:P0=0;P1=1;P2=0 -->",
    "<!-- review-findings:P0=9007199254740992;P1=0;P2=0 -->",
  ];

  for (const { stepName, marker, commandMocks } of cases) {
    for (const metrics of metricBodies) {
      const result = executeRunScript({
        stepName,
        ghMock: markerGhMock,
        commandMocks,
        env: {
          REPOSITORY: "Abrikosov-group/project",
          PR_NUMBER: "17",
          BASE_SHA: baseSha,
          HEAD_SHA: headSha,
          TRIGGER: "automatic",
          REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
          REUSE_EXISTING_REVIEWS: "true",
          MOCK_PR_JSON: prFixture({ baseSha, headSha }),
          MOCK_REVIEWS_JSON: JSON.stringify([[
            {
              id: 302,
              commit_id: headSha, user: { login: "github-actions[bot]" },
              body: `${marker}\n${metrics}\n${binaryCoverageMarker()}`,
            },
          ]]),
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.outputs, /^needed=true$/mu);
      assert.doesNotMatch(result.outputs, /^blocking_findings=/mu);
    }
  }
});

test("из нескольких ручных ревью одного SHA gate берёт самое новое", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const codexMarker = `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->`;
  const codex = executeRunScript({
    stepName: "Проверить дубликат и подготовить вход модели",
    ghMock: markerGhMock,
    commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
    env: {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
      TRIGGER: "automatic",
      REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
      REUSE_EXISTING_REVIEWS: "true",
      MOCK_PR_JSON: prFixture({ baseSha, headSha }),
      MOCK_REVIEWS_JSON: JSON.stringify([[
        {
          id: 401,
          commit_id: headSha, user: { login: "github-actions[bot]" },
          body: `${codexMarker}\n<!-- review-findings:P0=0;P1=1;P2=0 -->\n${binaryCoverageMarker()}`,
        },
        {
          id: 402,
          commit_id: headSha, user: { login: "github-actions[bot]" },
          body: `${codexMarker}\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
        },
      ]]),
    },
  });
  assert.equal(codex.status, 0, codex.stderr);
  assert.match(codex.outputs, /^blocking_findings=0$/mu);
});

test("ручной запуск и отключённое переиспользование принудительно публикуют новое ревью", () => {
  for (const jobId of ["publish-codex", "publish-claude"]) {
    assert.match(
      extractJob(workflow, jobId),
      /FORCE_REVIEW: \$\{\{ needs\.context\.outputs\.trigger == 'manual' \|\| inputs\.reuse_existing_reviews == false \}\}/u,
    );
  }
});

test("[12] любой один маркер запускает только отсутствующую модель", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const cases = [
    {
      marker: `<!-- codex-review:${baseSha}:${headSha}:gpt-6.3-astra -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
      codexNeeded: "false",
      claudeNeeded: "true",
    },
    {
      marker: `<!-- claude-review:${baseSha}:${headSha}:claude-sonnet-5 -->\n<!-- review-findings:P0=0;P1=0;P2=0 -->\n${binaryCoverageMarker()}`,
      codexNeeded: "true",
      claudeNeeded: "false",
    },
  ];

  for (const { marker, codexNeeded, claudeNeeded } of cases) {
    const commonEnv = {
      REPOSITORY: "Abrikosov-group/project",
      PR_NUMBER: "17",
      BASE_SHA: baseSha,
      HEAD_SHA: headSha,
      TRIGGER: "automatic",
      REVIEW_PUBLISHER_LOGIN: "github-actions[bot]",
      REUSE_EXISTING_REVIEWS: "true",
      MOCK_PR_JSON: prFixture({ baseSha, headSha }),
      MOCK_REVIEWS_JSON: JSON.stringify([[
        { id: 101, commit_id: headSha, user: { login: "github-actions[bot]" }, body: marker },
      ]]),
    };
    const codex = executeRunScript({
      stepName: "Проверить дубликат и подготовить вход модели",
      ghMock: markerGhMock,
      commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
      env: commonEnv,
    });
    const claude = executeRunScript({
      stepName: "Не расходовать квоту повторно для того же снимка",
      ghMock: markerGhMock,
      env: commonEnv,
    });

    assert.equal(codex.status, 0, codex.stderr);
    assert.equal(claude.status, 0, claude.stderr);
    assert.match(codex.outputs, new RegExp(`^needed=${codexNeeded}$`, "mu"));
    assert.match(claude.outputs, new RegExp(`^needed=${claudeNeeded}$`, "mu"));
  }

  assert.match(
    extractJob(workflow, "analyze-codex"),
    /if: needs\.prepare-codex\.outputs\.review_needed == 'true'/u,
  );
  assert.match(
    extractJob(workflow, "analyze-claude"),
    /if: steps\.existing\.outputs\.needed == 'true'/u,
  );
});

test("[13] ручная команда проходит переходы 👀 → 🚀 и 👀 → 😕", () => {
  const acknowledge = executeRunScript({
    source: caller,
    stepName: "Проверить и подтвердить ручную команду",
    ghMock: acknowledgementGhMock,
    env: acknowledgementEnv(),
  });
  assert.equal(acknowledge.status, 0, acknowledge.stderr);
  assert.match(acknowledge.outputs, /^accepted=true$/mu);
  assert.match(acknowledge.ghLog, /--raw-field content=eyes/u);

  const start = executeRunScript({
    stepName: "Поставить 🚀 и опубликовать статус запуска",
    ghMock: statusGhMock,
    env: statusEnv({
      MOCK_REACTIONS_JSON: slurpedReactions(
        reaction(11, "eyes"),
        reaction(12, "eyes", "alice"),
      ),
    }),
  });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.ghLog, /--raw-field content=rocket/u);
  assert.match(start.ghLog, /--method DELETE.*\/issues\/comments\/91\/reactions\/11/u);
  assert.doesNotMatch(start.ghLog, /\/issues\/comments\/91\/reactions\/12/u);

  const finalize = executeRunScript({
    source: caller,
    stepName: "Завершить отображение ручной команды",
    ghMock: acknowledgementGhMock,
    env: statusEnv({
      MOCK_REACTIONS_JSON: slurpedReactions(
        reaction(21, "eyes"),
        reaction(22, "eyes", "alice"),
      ),
    }),
  });
  assert.equal(finalize.status, 0, finalize.stderr);
  assert.match(finalize.ghLog, /--method DELETE.*\/issues\/comments\/91\/reactions\/21/u);
  assert.doesNotMatch(finalize.ghLog, /\/issues\/comments\/91\/reactions\/22/u);
  assert.match(finalize.ghLog, /--raw-field content=confused/u);
});

test("[14] ошибка удаления 👀 в start-status не блокирует модели", () => {
  const result = executeRunScript({
    stepName: "Поставить 🚀 и опубликовать статус запуска",
    ghMock: statusGhMock,
    env: statusEnv({
      MOCK_REACTIONS_JSON: slurpedReactions(reaction(31, "eyes")),
      MOCK_DELETE_FAILURE_ID: "31",
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::warning::/u);
  assert.match(result.outputs, /^comment_id=99$/mu);
});

test("[15][18] финализатор имеет точный гейт и идемпотентно обеспечивает 😕", () => {
  assert.equal(
    extractRunScript(caller, "Завершить отображение ручной команды"),
    extractRunScript(organizationCaller, "Завершить отображение ручной команды"),
  );
  for (const source of [caller, organizationCaller]) {
    const finalizer = extractJob(source, "finalize-manual-ack");
    assert.match(finalizer, /needs: \[acknowledge-manual, manual-review\]/u);
    assert.match(
      finalizer,
      /if: \$\{\{ always\(\) && needs\.acknowledge-manual\.result != 'skipped' \}\}/u,
    );
    assert.match(finalizer, /runs-on: ubuntu-24\.04/u);
    assert.match(finalizer, /timeout-minutes: 3/u);
    assert.match(finalizer, /permissions:\n\s+issues: write\n\s+pull-requests: write/u);
  }

  for (const reactions of [
    slurpedReactions(),
    slurpedReactions(reaction(41, "eyes")),
    slurpedReactions(reaction(42, "confused")),
  ]) {
    const result = executeRunScript({
      source: caller,
      stepName: "Завершить отображение ручной команды",
      ghMock: acknowledgementGhMock,
      env: statusEnv({ MOCK_REACTIONS_JSON: reactions }),
    });
    assert.equal(result.status, 0, result.stderr);
    const confusedPosts = result.ghLog.match(/--raw-field content=confused/gu) ?? [];
    assert.equal(confusedPosts.length, reactions.includes('"content":"confused"') ? 0 : 1);
  }

  for (const env of [
    statusEnv({
      MOCK_REACTIONS_JSON: slurpedReactions(reaction(43, "eyes")),
      MOCK_DELETE_FAILURE_ID: "43",
    }),
    statusEnv({
      MOCK_REACTIONS_JSON: slurpedReactions(),
      MOCK_POST_FAILURE_CONTENT: "confused",
    }),
  ]) {
    const result = executeRunScript({
      source: caller,
      stepName: "Завершить отображение ручной команды",
      ghMock: acknowledgementGhMock,
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /::warning::/u);
  }
});

test("[16] полный повтор очищает только старые реакции бота", () => {
  const result = executeRunScript({
    source: caller,
    stepName: "Проверить и подтвердить ручную команду",
    ghMock: acknowledgementGhMock,
    env: acknowledgementEnv({
      RUN_ATTEMPT: "2",
      MOCK_REACTIONS_JSON: slurpedReactions(
        reaction(51, "eyes"),
        reaction(52, "rocket"),
        reaction(53, "confused"),
        reaction(54, "eyes", "alice"),
      ),
    }),
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.ghLog, /--method DELETE.*\/issues\/comments\/91\/reactions\/51/u);
  assert.match(result.ghLog, /--method DELETE.*\/issues\/comments\/91\/reactions\/52/u);
  assert.match(result.ghLog, /--method DELETE.*\/issues\/comments\/91\/reactions\/53/u);
  assert.doesNotMatch(result.ghLog, /\/issues\/comments\/91\/reactions\/54/u);

  const cleanupFailure = executeRunScript({
    source: caller,
    stepName: "Проверить и подтвердить ручную команду",
    ghMock: acknowledgementGhMock,
    env: acknowledgementEnv({
      RUN_ATTEMPT: "2",
      MOCK_REACTIONS_JSON: slurpedReactions(reaction(55, "eyes")),
      MOCK_DELETE_FAILURE_ID: "55",
    }),
  });
  assert.notEqual(cleanupFailure.status, 0);
  assert.doesNotMatch(cleanupFailure.outputs, /^accepted=true$/mu);
});

test("workflow сразу показывает запуск и обновляет единый статусный комментарий", () => {
  const startStatus = workflow.match(/\n  start-status:[\s\S]*?(?=\n  prepare-codex:)/u)?.[0];
  const finishStatus = workflow.match(/\n  finish-status:[\s\S]*$/u)?.[0];

  assert.ok(startStatus);
  assert.ok(finishStatus);
  assert.match(startStatus, /Поставить 🚀 и опубликовать статус запуска/u);
  assert.match(startStatus, /--raw-field content='rocket'/u);
  assert.match(startStatus, /<!-- organizational-review-status -->/u);
  assert.match(startStatus, /\$\{CODEX_MODEL_LABEL\} \(\\`xhigh\\`\) — запущен/u);
  assert.match(startStatus, /\$\{CLAUDE_MODEL_LABEL\} \(\\`xhigh\\`\) — запущен/u);
  assert.match(startStatus, /echo "comment_id=\$\{comment_id\}"/u);
  assert.match(finishStatus, /always\(\)/u);
  assert.match(finishStatus, /Двойное ИИ-ревью завершено/u);
  assert.match(finishStatus, /ИИ-ревью требует внимания/u);
  assert.match(finishStatus, /Блокирующих замечаний P0–P2/u);
  assert.match(finishStatus, /statuses\/\$\{HEAD_SHA\}/u);
  assert.match(finishStatus, /current_base_sha/u);
  assert.match(finishStatus, /current_head_sha/u);
  assert.match(finishStatus, /Снимок PR изменился до финализации/u);
  assert.match(finishStatus, /mark_result_stale/u);
  assert.match(finishStatus, /--method PATCH/u);
  assert.match(workflow, /needs: \[context, start-status\]/u);
  assert.ok(workflow.indexOf("  start-status:") < workflow.indexOf("  prepare-codex:"));
  assert.doesNotMatch(workflow, /\n  acknowledge:/u);
});

test("пользовательская документация описывает ровно два ревью", () => {
  assert.match(contributing, /проверку двумя ревьюерами/u);
  assert.doesNotMatch(contributing, /тремя ревьюерами/u);
  assert.match(contributing, /после каждого нового коммита/u);
  assert.match(contributing, /реакц/u);
  assert.match(contributing, /статусн/u);
  assert.doesNotMatch(contributing, /\/review-claude/u);
  assert.match(contributing, /REVIEW_CODEX_FALLBACK_MODEL/u);
  assert.match(pullRequestTemplate, /Codex и Claude/u);
  assert.doesNotMatch(pullRequestTemplate, /Codex, Claude и Gemini/u);
});

test("[17] README и CONTRIBUTING описывают очередь и реакции R4", () => {
  for (const document of [readFileSync("README.md", "utf8"), contributing]) {
    assert.match(document, /👀/u);
    assert.match(document, /🚀/u);
    assert.match(document, /😕/u);
    assert.match(document, /очеред/u);
    assert.doesNotMatch(document, /сразу ставит[^\n]*🚀/u);
  }
});


test("Draft opt-in допускает только булевый Draft и сохраняет проверки источника", () => {
  const headSha = "b".repeat(40);
  for (const reviewDrafts of ["false", "true"]) {
    for (const draft of [false, true, null, "false", "true", 0, 1]) {
      const event = automaticEvent(headSha);
      event.pull_request.draft = draft;
      const result = executeRunScript({
        stepName: "Проверить источник запуска",
        ghMock: contextGhMock,
        event,
        env: contextEnv({
          REVIEW_DRAFTS: reviewDrafts, EXPECTED_HEAD_SHA: headSha,
          MOCK_PR_JSON: prFixture({ draft }),
        }),
      });
      const expected = draft === false || (draft === true && reviewDrafts === "true");
      assert.equal(result.status === 0, expected, `${reviewDrafts}/${draft}: ${result.stdout} ${result.stderr}`);
    }
  }
  for (const overrides of [
    { MOCK_PERMISSION: "read" },
    { MOCK_PR_JSON: prFixture({ draft: true, headRepository: "external/fork" }) },
    { MOCK_PR_JSON: prFixture({ draft: true, state: "closed" }) },
    { MOCK_PR_JSON: prFixture({ draft: true, baseRef: "untrusted" }) },
  ]) {
    const event = automaticEvent(headSha);
    event.pull_request.draft = true;
    const result = executeRunScript({
      stepName: "Проверить источник запуска", ghMock: contextGhMock, event,
      env: contextEnv({ EXPECTED_HEAD_SHA: headSha, REVIEW_DRAFTS: "true", MOCK_PR_JSON: prFixture({ draft: true }), ...overrides }),
    });
    assert.notEqual(result.status, 0);
  }
});

test("проверки перед обеими моделями допускают Draft opt-in и отсекают устаревший снимок", () => {
  for (const stepName of ["Повторно проверить PR перед запуском Codex", "Повторно проверить PR перед запуском Claude"]) {
    for (const draft of [false, true, null, "false"]) {
      const result = executeRunScript({ stepName, ghMock: markerGhMock,
        env: { REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", REVIEW_DRAFTS: "true",
          BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40), MOCK_PR_JSON: prFixture({ draft }) } });
      assert.equal(result.status === 0, typeof draft === "boolean", result.stdout + result.stderr);
    }
    for (const changed of [{ state: "closed" }, { headSha: "c".repeat(40) }, { baseSha: "c".repeat(40) }]) {
      const result = executeRunScript({ stepName, ghMock: markerGhMock,
        env: { REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", REVIEW_DRAFTS: "true",
          BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40), MOCK_PR_JSON: prFixture({ draft: true, ...changed }) } });
      assert.notEqual(result.status, 0);
    }
  }
});


test("Draft opt-in сохраняет актуальный итог и проверяет состояние после записи", () => {
  const commonEnv = {
    REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", STATUS_COMMENT_ID: "99",
    BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40), MODE: "all",
    RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1",
    REVIEW_GATE_CONTEXT: "ИИ-ревью / Готовность", REVIEW_DRAFTS: "true", MOCK_PR_DRAFT: "true",
    CODEX_ANALYZE_RESULT: "success", CODEX_PUBLISH_RESULT: "success",
    CLAUDE_ANALYZE_RESULT: "success", CLAUDE_PUBLISH_RESULT: "success",
    CODEX_PREPARE_RESULT: "success", CODEX_REVIEW_NEEDED: "true", CLAUDE_REVIEW_NEEDED: "true",
    CODEX_PUBLISHED_BLOCKING_FINDINGS: "0", CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "0",
  };
  const result = executeRunScript({ stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock, env: commonEnv });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.ghLog, /Результат ИИ-ревью устарел/u);
  assert.match(result.ghLog, /--raw-field state=success/u);
  const changed = executeRunScript({ stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock, env: { ...commonEnv, MOCK_PR_CHANGE_AFTER_READS: "2", MOCK_CHANGED_PR_STATE: "closed" } });
  assert.notEqual(changed.status, 0);
  assert.match(changed.ghLog, /Результат ИИ-ревью устарел/u);
  assert.match(changed.ghLog, /--raw-field state=failure/u);
});

test("Terra распознаётся по первой строке опубликованного отзыва", () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const body = [
    `<!-- codex-review:${baseSha}:${headSha}:gpt-5.6-terra -->`,
    "<!-- review-findings:P0=0;P1=0;P2=0 -->",
    binaryCoverageMarker(),
  ].join("\n");
  for (const [headerPrefix, needed] of [["", false], ["\n", true]]) {
    const review = { id: 110, commit_id: headSha, user: { login: "github-actions[bot]" }, body: headerPrefix + body };
    const result = executeRunScript({
      stepName: "Проверить дубликат и подготовить вход модели", ghMock: markerGhMock,
      commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
      env: {
        REPOSITORY: academyRepository, PR_NUMBER: "17", BASE_SHA: baseSha, HEAD_SHA: headSha,
        TRIGGER: "automatic", REVIEW_PUBLISHER_LOGIN: review.user.login, REUSE_EXISTING_REVIEWS: "true",
        ...academyProfile, MOCK_PR_JSON: prFixture({ baseSha, headSha, headRepository: academyRepository }),
        MOCK_REVIEWS_JSON: JSON.stringify([[review]]),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, new RegExp(`^needed=${needed}$`, "mu"));
    assert.doesNotMatch(result.outputs, /^review_model=/mu);
  }
});

test("Sol повторно используется только при opt-in и совпадении профиля", () => {
  const baseSha = "a".repeat(40), headSha = "b".repeat(40);
  for (const enabled of ["true", "false"]) for (const profile of ["", "<!-- codex-fallback-profile:sol-xhigh-standard-v1 -->"]) {
    const result = executeRunScript({
      stepName: "Проверить дубликат и подготовить вход модели", ghMock: markerGhMock,
      commandMocks: { git: gitHeadMock, node: codexInputNodeMock },
      env: { REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", BASE_SHA: baseSha, HEAD_SHA: headSha,
        TRIGGER: "automatic", REVIEW_PUBLISHER_LOGIN: "github-actions[bot]", REUSE_EXISTING_REVIEWS: "true",
        CODEX_FALLBACK_ENABLED: enabled, MOCK_PR_JSON: prFixture({ baseSha, headSha }),
        MOCK_REVIEWS_JSON: JSON.stringify([[{ id: 110, commit_id: headSha, user: { login: "github-actions[bot]" },
          body: [`<!-- codex-review:${baseSha}:${headSha}:gpt-6.2-sol -->`, profile, "<!-- review-findings:P0=0;P1=0;P2=0 -->", binaryCoverageMarker()].filter(Boolean).join("\n") }]]) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, enabled === "true" && profile ? /^needed=false$/mu : /^needed=true$/mu);
    assert.doesNotMatch(result.outputs, /^review_model=/mu);
  }
});

test("старый издатель Opus 5.5 без отдельной метки профиля сохраняет отзыв только для того же снимка", () => {
  // Формат github-actions[bot] из .github#56 (отзыв 6498811051) и abrikosoff-academy#137.
  const baseSha = "7c7f48b2f26ae0eecab9a57cd9d573bba3d01a16";
  const headSha = "e7e20158473e54c1f5d8fefba24b75b27a494711";
  const login = "github-actions[bot]";
  const body = [
    "<!-- claude-review:7c7f48b2f26ae0eecab9a57cd9d573bba3d01a16:e7e20158473e54c1f5d8fefba24b75b27a494711:claude-opus-5-5 -->",
    "<!-- review-findings:P0=0;P1=0;P2=0 -->",
    "<!-- review-binary-coverage:sha256=4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945;files=0 -->",
    "### Ревью Claude",
    "",
    "**Модель:** Claude Opus 5.5, усилие `xhigh`.",
    "",
    "Существенных проблем не найдено.",
    "",
    "### Граница анализа бинарных файлов",
    "",
    "Исключённых бинарных файлов нет.",
    "",
    "_Проверен commit `e7e20158473e54c1f5d8fefba24b75b27a494711`._",
  ].join("\n");
  const review = { id: 6498811051, state: "COMMENTED", user: { login, id: 41898282 }, commit_id: headSha, body };
  const run = (patch = {}, overrides = {}) => {
    const result = executeRunScript({
      stepName: "Не расходовать квоту повторно для того же снимка",
      ghMock: markerGhMock,
      env: { REPOSITORY: "Abrikosov-group/.github", PR_NUMBER: "56", BASE_SHA: baseSha, HEAD_SHA: headSha,
        TRIGGER: "automatic", REVIEW_PUBLISHER_LOGIN: login, REUSE_EXISTING_REVIEWS: "true",
        CLAUDE_REVIEW_MODEL: "claude-opus-5-6", MOCK_REVIEWS_JSON: JSON.stringify([[{ ...review, ...patch }]]),
        ...overrides },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.outputs;
  };
  assert.match(run(), /^needed=false\nblocking_findings=0$/mu);
  assert.match(run({ body: body.replace("P1=0", "P1=2") }, { REPOSITORY: academyRepository }),
    /^needed=false\nblocking_findings=2$/mu);
  for (const patch of [
    { user: { login, id: 1 } }, { user: { login: "other", id: 41898282 } },
    { state: "DISMISSED" }, { commit_id: baseSha },
    { body: body.replace(baseSha, headSha) }, { body: body.replace(headSha, baseSha) },
    { body: body.replace("xhigh", "high") }, { body: body.replace("5.5", "5.6") },
    { body: body.replace("opus-5-5", "opus-5-6") }, { body: body.replace("P1=0", "P1=?") },
    { body: body.replace("Существенных", "<!-- claude-profile:other -->\nСущественных") },
    { body: body.replace("Существенных", binaryCoverageMarker(1) + "\nСущественных") },
    { body: body.split("\n").slice(0, 3).join("\n") },
  ]) assert.match(run(patch), /^needed=true$/mu, JSON.stringify(patch));
  for (const env of [
    { REPOSITORY: "Abrikosov-group/sawabook" }, { REVIEW_PUBLISHER_LOGIN: "other" },
    { BINARY_FILES: "1" }, { BINARY_MANIFEST_SHA256: "a".repeat(64) },
    { TRIGGER: "manual" }, { REUSE_EXISTING_REVIEWS: "false" },
  ]) assert.match(run({}, env), /^needed=true$/mu, JSON.stringify(env));
});

test("повторный отзыв Opus требует издателя, commit_id и подтверждённого профиля", () => {
  const baseSha = "a".repeat(40), headSha = "b".repeat(40);
  const marker = `<!-- claude-review:${baseSha}:${headSha}:claude-opus-5-6 -->`;
  const profile = "<!-- claude-profile:opus-5-6-xhigh-standard-v1 -->";
  const body = [marker, profile, "<!-- review-findings:P0=0;P1=0;P2=0 -->", binaryCoverageMarker()].join("\n");
  const login = "github-actions[bot]";
  const trusted = { id: 11, user: { login }, commit_id: headSha, body };
  const previous = { ...trusted, body: body.replaceAll("opus-5-6", "opus-5-5") };
  for (const [review, needed] of [
    [previous, false],
    [{ ...previous, user: { login: "other" } }, true],
    [{ ...previous, commit_id: baseSha }, true],
    [{ ...previous, body: previous.body.replace("opus-5-5-xhigh", "opus-5-6-xhigh") }, true],
    [trusted, false],
    [{ ...trusted, user: { login: "other" } }, true],
    [{ ...trusted, commit_id: baseSha }, true],
    [{ ...trusted, body: body.replace(profile, "") }, true],
  ]) {
    const result = executeRunScript({
      stepName: "Не расходовать квоту повторно для того же снимка",
      ghMock: markerGhMock,
      env: { REPOSITORY: "Abrikosov-group/sawabook", PR_NUMBER: "17", BASE_SHA: baseSha,
        HEAD_SHA: headSha, TRIGGER: "automatic", REVIEW_PUBLISHER_LOGIN: login,
        REUSE_EXISTING_REVIEWS: "true", CLAUDE_REVIEW_MODEL: "claude-opus-5-6",
        BINARY_FILES: "0", MOCK_REVIEWS_JSON: JSON.stringify([[review]]) },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.outputs.includes(`needed=${needed}`), result.outputs);
  }
});

test("итог показывает Sol и различает технический сбой и замечания", () => {
  const common = { REPOSITORY: "Abrikosov-group/project", PR_NUMBER: "17", STATUS_COMMENT_ID: "99",
    BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40), MODE: "all",
    RUN_URL: "https://github.com/Abrikosov-group/project/actions/runs/1", REVIEW_GATE_CONTEXT: "Двойное ИИ-ревью",
    CODEX_PREPARE_RESULT: "success", CODEX_REVIEW_NEEDED: "true", CODEX_ANALYZE_RESULT: "success", CODEX_PUBLISH_RESULT: "success",
    CODEX_PUBLISHED_BLOCKING_FINDINGS: "0", CODEX_REVIEW_MODEL: "gpt-6.2-sol", CODEX_FALLBACK_USED: "true",
    CLAUDE_ANALYZE_RESULT: "success", CLAUDE_REVIEW_NEEDED: "true", CLAUDE_PUBLISH_RESULT: "success", CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "0" };
  const run = changes => executeRunScript({ stepName: "Показать результат обоих ревьюеров", ghMock: finishStatusGhMock, env: { ...common, ...changes } });
  const success = run({});
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.ghLog, /Codex, запрос gpt-6\.2-sol.*ревью опубликовано/u);
  assert.match(success.ghLog, /state=success/u);
  const failure = run({ CODEX_ANALYZE_RESULT: "failure", CODEX_PUBLISH_RESULT: "skipped", CODEX_PUBLISHED_BLOCKING_FINDINGS: "" });
  assert.equal(failure.status, 0, failure.stderr);
  assert.match(failure.ghLog, /state=failure/u);
  assert.match(failure.ghLog, /Ревью не получено: техническая ошибка/u);
  const findings = run({ CODEX_PUBLISHED_BLOCKING_FINDINGS: "1" });
  assert.equal(findings.status, 0, findings.stderr);
  assert.match(findings.ghLog, /state=failure/u);
  assert.match(findings.ghLog, /Найдены замечания P0–P2/u);
});

test("Claude включён по умолчанию; отключение исключает модель и OAuth", () => {
  assert.match(workflow, /claude_enabled:\n\s+description: [^\n]+\n\s+required: false\n\s+default: true\n\s+type: boolean/u);
  assert.match(workflow, /CLAUDE_CODE_OAUTH_TOKEN:\n\s+description: [^\n]+\n\s+required: false/u);
  assert.match(extractJob(workflow, "analyze-claude"), /\n    if: inputs\.claude_enabled && needs\.context\.outputs\.profile_check == 'ok'\n/u);
  assert.match(extractJob(workflow, "publish-claude"), /\n    if: inputs\.claude_enabled && /u);
  assert.match(extractJob(workflow, "prepare-codex"), /needs\.context\.outputs\.profile_check == 'ok'/u);
  assert.match(extractJob(workflow, "finish-status"), /PROFILE_CHECK: \$\{\{ needs\.context\.outputs\.profile_check \}\}/u);
  for (const token of ["", "test-oauth"]) {
    const result = executeRunScript({ stepName: "Проверить OAuth включённого Claude", ghMock: contextGhMock,
      env: { CLAUDE_CODE_OAUTH_TOKEN: token } });
    assert.equal(result.status === 0, token !== "", result.stdout + result.stderr);
  }
  const start = executeRunScript({ stepName: "Поставить 🚀 и опубликовать статус запуска", ghMock: statusGhMock,
    env: statusEnv({ CLAUDE_ENABLED: "false", REVIEW_GATE_CONTEXT: "ИИ-ревью" }) });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.ghLog, /Claude — отключён/u);
  assert.doesNotMatch(start.ghLog, /Claude.*— запущен|Двойное ИИ-ревью запущено/u);
});
test("review-claude при отключённой роли отклоняется после проверки автора и PR", () => {
  const comment = JSON.parse(commandCommentFixture());
  comment.body = "/review-claude";
  for (const enabled of ["false", "true"]) {
    const repository = enabled === "false" ? academyRepository : sawabookRepository;
    comment.issue_url = `https://api.github.com/repos/${repository}/issues/17`;
    const result = executeRunScript({ stepName: "Проверить источник запуска", ghMock: contextGhMock,
      env: contextEnv({ TRIGGER: "manual", EVENT_NAME: "issue_comment", EVENT_ACTION: "created",
        COMMENT_ID: "91", AUTHOR_ASSOCIATION: "MEMBER", COMMAND: comment.body,
        CALLER_REPOSITORY: repository, REPOSITORY: repository,
        ...(enabled === "false" ? academyProfile : { CLAUDE_REVIEW_MODEL: "claude-opus-5-6" }),
        MOCK_COMMENT_JSON: JSON.stringify(comment), MOCK_PR_JSON: prFixture({ headRepository: repository }) }) });
    assert.equal(result.status === 0, enabled === "true", result.stdout + result.stderr);
    if (enabled === "false") {
      assert.match(result.summary, /Claude отключён.*review-claude не выполнялась/u);
    }
  }
});
test("Codex без Claude: публикация и reuse успешны, сбои и потеря снимка не дают зелёный gate", () => {
  const common = { REPOSITORY: academyRepository, PR_NUMBER: "17", STATUS_COMMENT_ID: "99",
    BASE_SHA: "a".repeat(40), HEAD_SHA: "b".repeat(40), MODE: "all", CLAUDE_ENABLED: "false",
    RUN_URL: `https://github.com/${academyRepository}/actions/runs/1`, REVIEW_GATE_CONTEXT: "ИИ-ревью",
    CODEX_PREPARE_RESULT: "success", CODEX_REVIEW_NEEDED: "true", CODEX_ANALYZE_RESULT: "success",
    CODEX_PUBLISH_RESULT: "success", CODEX_PUBLISHED_BLOCKING_FINDINGS: "0",
    CLAUDE_ANALYZE_RESULT: "skipped", CLAUDE_REVIEW_NEEDED: "", CLAUDE_PUBLISH_RESULT: "skipped",
    CLAUDE_BINARY_MANIFEST_SHA256: "", CLAUDE_BINARY_FILES: "", CLAUDE_BINARY_SUMMARY: "",
    CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "", CLAUDE_REUSED_BLOCKING_FINDINGS: "" };
  const run = changes => executeRunScript({ stepName: "Показать результат обоих ревьюеров",
    ghMock: finishStatusGhMock, env: { ...common, ...changes } });
  for (const changes of [{}, { CODEX_REVIEW_NEEDED: "false", CODEX_ANALYZE_RESULT: "skipped",
    CODEX_PUBLISH_RESULT: "skipped", CODEX_REUSED_BLOCKING_FINDINGS: "0" }]) {
    const result = run(changes);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.ghLog, /state=success/u);
    assert.match(result.ghLog, /Claude — отключён.*ревью не выполнялось/u);
    assert.doesNotMatch(result.ghLog, /✅ Claude|Оба ревью|Двойное ИИ-ревью завершено/u);
  }
  for (const changes of [
    { PROFILE_CHECK: "" },
    { REPOSITORY: sawabookRepository, PROFILE_CHECK: checkProfile(sawabookRepository, { CLAUDE_ENABLED: "false" }) },
    { REPOSITORY: sawabookRepository, CLAUDE_ENABLED: "true", CLAUDE_ANALYZE_RESULT: "success",
      CLAUDE_PUBLISH_RESULT: "success", CLAUDE_REVIEW_NEEDED: "true", CLAUDE_PUBLISHED_BLOCKING_FINDINGS: "0",
      CLAUDE_BINARY_MANIFEST_SHA256: emptyManifestHash, CLAUDE_BINARY_FILES: "0",
      CLAUDE_BINARY_SUMMARY: "Исключённых бинарных файлов нет.",
      PROFILE_CHECK: checkProfile(sawabookRepository, { CLAUDE_ENABLED: "false" }) },
    { REPOSITORY: sawabookRepository, CLAUDE_ENABLED: "true",
      PROFILE_CHECK: checkProfile(sawabookRepository, { CLAUDE_REVIEW_MODEL: "claude-opus-5-6" }) },

    { CODEX_PREPARE_RESULT: "failure" }, { CODEX_ANALYZE_RESULT: "failure" },
    { CODEX_ANALYZE_RESULT: "cancelled" }, { CODEX_PUBLISH_RESULT: "skipped" },
    { CODEX_PUBLISHED_BLOCKING_FINDINGS: "1" }, { CODEX_PUBLISHED_BLOCKING_FINDINGS: "" },
    { CODEX_BINARY_MANIFEST_SHA256: "" }, { CLAUDE_ENABLED: "true" },
    { MOCK_CURRENT_HEAD_SHA: "c".repeat(40) }, { MOCK_PR_CHANGE_AFTER_READS: "2" },
  ]) {
    const result = run(changes);
    assert.match(result.ghLog, /state=failure/u, JSON.stringify({ changes, stderr: result.stderr }));
    if (Object.hasOwn(changes, "PROFILE_CHECK") && changes.PROFILE_CHECK !== "ok") {
      assert.notEqual(result.status, 0);
      assert.match(result.ghLog, /Не удалось подтвердить профиль ревью репозитория/u);
    }
    assert.doesNotMatch(result.ghLog, /state=success/u);
  }
});

test("После возврата прежней модели обе роли выбирают свежий P1 и не запрашивают новое ревью", () => {
  const baseSha = "a".repeat(40), headSha = "b".repeat(40);
  const reviews = [];
  for (const [role, model] of [["claude", "claude-sonnet-5"], ["codex", "gpt-6.3-astra"]]) {
    const entry = { commit_id: headSha, user: { login: "github-actions[bot]" }, state: "COMMENTED" };
    reviews.push({ ...entry, id: 100 + reviews.length, body: [
      `<!-- ${role}-review:${baseSha}:${headSha}:new-model -->`,
      `<!-- ${role}-profile:xhigh-standard-v2 -->`,
      "<!-- review-findings:P0=0;P1=1;P2=0 -->", binaryCoverageMarker(),
    ].join("\n") });
    reviews.push({ ...entry, id: 10 + reviews.length, body: [
      `<!-- ${role}-review:${baseSha}:${headSha}:${model} -->`,
      "<!-- review-findings:P0=0;P1=0;P2=0 -->", binaryCoverageMarker(),
    ].join("\n") });
  }
  for (const [stepName, commandMocks] of [
    ["Не расходовать квоту повторно для того же снимка", {}],
    ["Проверить дубликат и подготовить вход модели", { git: gitHeadMock, node: codexInputNodeMock }],
  ]) {
    const result = executeRunScript({ stepName, ghMock: markerGhMock, commandMocks, env: {
      REPOSITORY: "Abrikosov-group/project", TRIGGER: "automatic", REUSE_EXISTING_REVIEWS: "true",
      REVIEW_PUBLISHER_LOGIN: "github-actions[bot]", MOCK_PR_JSON: prFixture(),
      MOCK_REVIEWS_JSON: JSON.stringify([reviews]),
    } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^needed=false$/mu);
    assert.match(result.outputs, /^blocking_findings=1$/mu);
  }
});

test("Ошибка Claude или пустой результат не становится пригодной квитанцией", () => {
  for (const [json, event] of [
    ['{"findings":[]}', { type: "result", subtype: "success", is_error: true }],
    ['{"findings":[]}', { type: "result", subtype: "error" }], ["", {}], ["{}", {}],
  ]) {
    const result = executeRunScript({ stepName: "Сохранить результат Claude для доверенного издателя",
      ghMock: contextGhMock, env: { REVIEW_JSON: json }, files: { "execution.json": JSON.stringify([event]) } });
    assert.notEqual(result.status, 0);
    assert.equal(result.reviewProfile, null);
    assert.doesNotMatch(result.outputs, /profile_sha256=/u);
  }
});
