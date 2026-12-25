import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { modelId } from "./review-profile.mjs";

const markers = new Map([
  ["claude", ["claude-review", "claude-profile:xhigh-standard-v2"]],
  ["codex", ["codex-review", "codex-profile:xhigh-standard-v2"]],
  ["deepseek", ["deepseek-review-max-v1", "deepseek-profile:max-thinking-v2"]],
]);
const fallbackMarker = "codex-fallback-profile:xhigh-standard-v2";

export function markerPrefix(base, head, role) {
  if (![base, head].every(sha => /^[a-f0-9]{40}$/u.test(sha))) {
    throw new Error("Base SHA и Head SHA должны быть полными commit SHA.");
  }
  if (!markers.has(role)) throw new Error("Неизвестная роль ревью.");
  return `<!-- ${markers.get(role)[0]}:${base}:${head}:`;
}

export function reviewMarker(base, head, { role, requested_model: model, automatic_fallback: fallback }) {
  if (!modelId(model) || (fallback && role !== "codex")) throw new Error("Некорректный профиль ревью.");
  const first = markerPrefix(base, head, role);
  return `${first}${model} -->\n<!-- ${fallback ? fallbackMarker : markers.get(role)[1]} -->`;
}

const countsPattern = /^<!-- review-findings:P0=(\d+);P1=(\d+);P2=(\d+) -->$/u;
const coveragePattern = /^<!-- review-binary-coverage:sha256=([a-f0-9]{64});files=(\d+) -->$/u;

function uniqueMarker(body, prefix, pattern) {
  if (typeof body !== "string") return null;
  const lines = body.split("\n").filter(line => line.trimStart().startsWith(prefix));
  return lines.length === 1 ? lines[0].match(pattern) : null;
}

export function trustedReviewBlockingFindings(review) {
  const match = uniqueMarker(review?.body, "<!-- review-findings:", countsPattern);
  if (!match) return null;
  const total = match.slice(1).map(Number).reduce((a, b) => a + b);
  return Number.isSafeInteger(total) ? total : null;
}

export function trustedBinaryCoverage(review, manifest) {
  const match = uniqueMarker(review?.body, "<!-- review-binary-coverage:", coveragePattern);
  return match !== null && match[1] === manifest.binaryManifestSha256 &&
    match[2] === String(manifest.files.length);
}

// Only this reader knows the old wire formats. Never use a historical model
// label as the identity of a new reviewer or to choose which model to start.
function legacyProfile(lines, model, review, { repository, role, headSha, fallbackEnabled }) {
  const academy = repository === "Abrikosov-group/abrikosoff-academy";
  const noProfile = countsPattern.test(lines[1]) || coveragePattern.test(lines[1]);
  if (role === "deepseek") return noProfile && model === "deepseek-flash";
  if (role === "codex") {
    if (noProfile) return model === "gpt-6.3-astra" ||
      model === (academy ? "gpt-5.6-terra" : "gpt-5.3-codex-spark");
    return fallbackEnabled && ["gpt-6.2-sol", "gpt-5.6-sol"].includes(model) &&
      lines[1] === "<!-- codex-fallback-profile:sol-xhigh-standard-v1 -->";
  }
  if (model === "claude-sonnet-5") return noProfile;
  if (model === "claude-opus-5-6") return lines[1] === "<!-- claude-profile:opus-5-6-xhigh-standard-v1 -->";
  if (model !== "claude-opus-5-5") return false;
  if (lines[1] === "<!-- claude-profile:opus-5-5-xhigh-standard-v1 -->") return true;
  // b2b7c12 and aa7bc8a verified profile.json without a separate profile line.
  return (academy || repository === "Abrikosov-group/.github") && countsPattern.test(lines[1]) &&
    review.user.login === "github-actions[bot]" && review.user.id === 41898282 &&
    review.state === "COMMENTED" && coveragePattern.test(lines[2]) &&
    lines[3] === "### Ревью Claude" && lines[4] === "" &&
    lines[5] === "**Модель:** Claude Opus 5.5, усилие `xhigh`." && lines[6] === "" &&
    lines.at(-1) === `_Проверен commit \`${headSha}\`._`;
}

export function latestReview(reviews, context, latest = null) {
  const { baseSha, headSha, role, publisherLogin, fallbackEnabled } = context;
  const start = markerPrefix(baseSha, headSha, role);
  for (const review of reviews) {
    if (!publisherLogin || review.user?.login !== publisherLogin || review.commit_id !== headSha ||
        (review.state && review.state !== "COMMENTED") || !Number.isSafeInteger(review.id) ||
        review.id <= (latest?.id ?? 0) || typeof review.body !== "string" || !review.body.startsWith(start)) continue;
    const lines = review.body.split("\n");
    const model = modelId(lines[0].slice(start.length, -4));
    if (!model || !lines[0].endsWith(" -->") ||
        lines.slice(2).some(line => /^\s*<!-- (?:(?:claude|codex)-review|deepseek-review-max-v1|(?:claude|codex|deepseek)-profile|codex-fallback-profile):/u.test(line))) continue;
    const current = lines[1] === `<!-- ${markers.get(role)[1]} -->` ||
      (role === "codex" && fallbackEnabled && lines[1] === `<!-- ${fallbackMarker} -->`);
    if (!current && !legacyProfile(lines, model, review, context)) continue;
    // Standalone callers with no manifest cannot prove equivalence and must
    // still inspect the newest marker, even if its metrics are incomplete.
    if (context.binaryManifest && (trustedReviewBlockingFindings(review) === null ||
        !trustedBinaryCoverage(review, context.binaryManifest))) {
      context.onInvalid?.();
      continue;
    }
    latest = review;
  }
  return latest;
}

// The same selector is used before spending quota and again at publication.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const env = process.env;
  const manifest = { binaryManifestSha256: env.BINARY_MANIFEST_SHA256, files: { length: env.BINARY_FILES } };
  let rejected = false;
  const review = latestReview(JSON.parse(readFileSync(0, "utf8")).flat(), {
    baseSha: env.BASE_SHA, headSha: env.HEAD_SHA, role: process.argv[2],
    publisherLogin: env.REVIEW_PUBLISHER_LOGIN, repository: env.REPOSITORY,
    binaryManifest: manifest, onInvalid: () => { rejected = true; },
    fallbackEnabled: env.CODEX_FALLBACK_ENABLED === "true",
  });
  const count = trustedReviewBlockingFindings(review);
  if (count !== null) process.stdout.write(String(count));
  else if (rejected) console.error("Существующее ревью не содержит доверенных метрик или данных о снимке.");
}
