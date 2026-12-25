import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Compatibility defaults for standalone controllers. In Actions, context freezes
// the caller's configuration once and every subsequent job uses its outputs.
export const defaults = Object.freeze({
  codex: "gpt-6.3-astra", fallback: "gpt-6.2-sol", deepseek: "deepseek-flash",
});

export function modelId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
    && !/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)/iu.test(value) ? value : null;
}

export function telemetry(requested, observed) {
  const models = [...new Set(observed.map(modelId).filter(Boolean))];
  const confirmed = models.length === 1 && observed.every(modelId) ? models[0] : null;
  return { requested_model: requested, actual_models: models, confirmed_model: confirmed,
    warning: !confirmed ? "unconfirmed" : confirmed !== requested ? "different" : null };
}

export function warnModel(role, warning) {
  if (warning) console.warn(`::warning::${role} - ${warning === "different"
    ? "подтверждённая модель отличается от запрошенной" : "модель автора не подтверждена однозначно"}.`);
}

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function runContext(env) {
  return { repository: env.GITHUB_REPOSITORY, pr: env.PR_NUMBER,
    base: env.BASE_SHA, head: env.HEAD_SHA, runId: env.GITHUB_RUN_ID, runAttempt: Number(env.GITHUB_RUN_ATTEMPT) };
}

export function verifyRun(snapshot, env) {
  const expected = runContext(env);
  // A publication-only retry consumes the successful producer's original output.
  const producer = env.REVIEW_ANALYSIS_ATTEMPT ?? env.GITHUB_RUN_ATTEMPT;
  if (!/^[1-9]\d*$/u.test(producer) || Number(producer) > expected.runAttempt) {
    throw new Error("Не совпала попытка анализа.");
  }
  if (![expected.pr, expected.runId, expected.runAttempt].every(id => /^[1-9][0-9]*$/u.test(String(id)))) {
    throw new Error("Недопустимый идентификатор запуска ревью.");
  }
  for (const [field, value] of Object.entries({ ...expected, runAttempt: Number(producer) })) {
    // Earlier producers also accepted a numeric PR. Compare canonical IDs
    // without coercing arbitrary JSON or changing the original receipt.
    const raw = snapshot?.[field];
    const actual = field === "pr" && Number.isSafeInteger(raw) ? String(raw) : raw;
    if (!value || actual !== value) throw new Error("Не совпал снимок запуска ревью.");
  }
}

// The digest travels through a trusted job output, separately from the artifact.
export function saveProfile(path, profile, env = process.env) {
  const data = JSON.stringify(profile, null, 2) + "\n";
  writeFileSync(path, data, { mode: 0o600, flag: "wx" });
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `profile_sha256=${digest(data)}\n`);
  warnModel(profile.role, profile.warning);
}

export function readEvidence(path, hash) {
  const bytes = readFileSync(path);
  if (digest(bytes) !== hash) throw new Error("Повреждён профиль ревью.");
  return JSON.parse(bytes);
}

export function verifyProfile(report, env = process.env) {
  const profile = readEvidence(env.REVIEW_PROFILE_FILE, env.REVIEW_PROFILE_SHA256);
  verifyRun(profile.snapshot, env);
  if (!["codex", "claude"].includes(env.REVIEW_ROLE) || profile.role !== env.REVIEW_ROLE ||
      profile.reportHash !== digest(report) || !modelId(profile.requested_model) ||
      profile.requested_effort !== "xhigh" || profile.fast !== false ||
      typeof profile.automatic_fallback !== "boolean" ||
      (profile.automatic_fallback && (profile.role !== "codex" || env.CODEX_FALLBACK_ENABLED !== "true"))) {
    throw new Error("Не подтверждены роль, режим или содержимое отчёта.");
  }
  return profile;
}

function claudeModels(path) {
  if (!path) return [];
  let events;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return [];
    events = JSON.parse(readFileSync(path, "utf8"));
  } catch { return []; }
  const results = Array.isArray(events) ? events.filter(item => item?.type === "result") : [];
  const result = results.at(-1);
  if (result?.is_error === true || (result?.subtype && result.subtype !== "success")) {
    throw new Error("Claude завершился с ошибкой.");
  }
  return results.flatMap(({ modelUsage }) => {
    if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage) ||
        !Object.keys(modelUsage).length) return [null];
    return Object.entries(modelUsage).map(([key, value]) =>
      value && typeof value === "object" && !Array.isArray(value) ? value.canonicalModel ?? key : null);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const root = join(env.REVIEW_ROOT, "output");
  const requested = modelId(env.CLAUDE_REVIEW_MODEL);
  if (!requested) throw new Error("Недопустимая модель Claude.");
  saveProfile(join(root, "profile.json"), {
    role: "claude", snapshot: runContext(env), reportHash: digest(readFileSync(join(root, "review.json"))),
    ...telemetry(requested, claudeModels(env.EXECUTION_FILE)),
    requested_effort: "xhigh", fast: false, automatic_fallback: false,
  });
}
